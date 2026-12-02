import { createApp } from '../app.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { enqueueTask, startTask, claimTasks } from '../services/task-engine.js';

const SIPZY_DB_FILE = process.env.SIPZY_DB_FILE;

export async function runHttpChecks(){
  await initDb();
  const app = createApp();
  const s = http.createServer(app);
  await new Promise((resolve)=>s.listen({port:0,host:'127.0.0.1'}, resolve));
  const p = s.address().port;

  async function post(relPath, body){
    return new Promise((resolve,reject)=>{
      const data = JSON.stringify(body||{});
      const req = http.request({hostname:'127.0.0.1',port:p,path:'/api/v3/outbound'+relPath,method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}}, (res)=>{
        let body=''; res.on('data',c=>body+=c); res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:JSON.parse(body||'{}')}));
      });
      req.on('error',reject); req.write(data); req.end();
    });
  }

  function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }

  // 1) Pause
  const pauseRes = await post('/pause', { reason: 'operator_pause' });
  assert.equal(pauseRes.status, 200);
  assert.deepEqual(pauseRes.body, { paused: 0, reason: 'operator_pause', status: 'paused' });

  // 2) Resume
  const resumeRes = await post('/resume', {});
  assert.equal(resumeRes.status, 200);
  assert.deepEqual(resumeRes.body, { resumed: 0, status: 'resumed' });

  // 3) Emergency stop
  const estopRes = await post('/emergency-stop', { reason: 'operator_emergency_stop' });
  assert.equal(estopRes.status, 200);
  assert.deepEqual(estopRes.body, { stopped: 0, reason: 'operator_emergency_stop', status: 'emergency_stopped' });

  // 4) Create then pause a pending task; verify persisted hold via DB row
  const t = enqueueTask({idempotencyKey:'ctl-test-pause', agentType:'lead_discovery', taskSubtype:'discover', targetType:'lead', targetId:'x', payload:{}});
  assert.equal(t.status, 'pending');
  const afterPause = await post('/pause', { reason: 'operator_pause' });
  assert.equal(afterPause.body.paused, 1, 'pause should hold the pending task');
  await sleep(20);
  const rowAfterPause = getDb().prepare('SELECT status, hold_reason FROM agent_tasks WHERE id = ?').get(t.id);
  assert.equal(rowAfterPause.status, 'hold', 'task should be held in DB');
  assert.equal(rowAfterPause.hold_reason, 'operator_pause', 'hold_reason should be operator_pause');

  // 5) Resume that engine-paused task
  const resumed = await post('/resume', {});
  assert.equal(resumed.body.resumed, 1, 'resume should resume the engine-paused task');
  await sleep(20);
  const rowAfterResume = getDb().prepare('SELECT status, hold_reason FROM agent_tasks WHERE id = ?').get(t.id);
  assert.equal(rowAfterResume.status, 'pending', 'task should be pending after resume');
  assert.equal(rowAfterResume.hold_reason, null, 'hold_reason should be cleared');

  // 6) Emergency stop on a stale running task
  const r = enqueueTask({idempotencyKey:'ctl-test-estop', agentType:'lead_discovery', taskSubtype:'discover', targetType:'lead', targetId:'y', payload:{}});
  const claimed = claimTasks('worker-ctl', { limit:1, types:['lead_discovery'] });
  assert.equal(claimed.length, 1, 'should claim the task');
  startTask(r.id);
  await sleep(20);
  assert.equal(getDb().prepare('SELECT status FROM agent_tasks WHERE id = ?').get(r.id).status, 'running');
  getDb().prepare("UPDATE agent_tasks SET last_heartbeat_at = ? WHERE id = ?").run(new Date(Date.now()-5*60*1000).toISOString(), r.id);
  const estop = await post('/emergency-stop', { reason: 'operator_emergency_stop' });
  assert.equal(estop.body.stopped, 1, 'emergency-stop should stop the stale running task');
  await sleep(20);
  assert.equal(getDb().prepare('SELECT status, hold_reason FROM agent_tasks WHERE id = ?').get(r.id).status, 'hold');
  assert.equal(getDb().prepare('SELECT hold_reason FROM agent_tasks WHERE id = ?').get(r.id).hold_reason, 'operator_emergency_stop');

  // 7) Emergency stop does NOT hold a fresh-heartbeat running task
  const r2 = enqueueTask({idempotencyKey:'ctl-test-estop-fresh', agentType:'lead_discovery', taskSubtype:'discover', targetType:'lead', targetId:'z', payload:{}});
  const claimed2 = claimTasks('worker-ctl2', { limit:1, types:['lead_discovery'] });
  startTask(r2.id);
  await sleep(20);
  const beforeEstopFresh = getDb().prepare('SELECT status FROM agent_tasks WHERE id = ?').get(r2.id);
  assert.equal(beforeEstopFresh.status, 'running');
  const estopFresh = await post('/emergency-stop', { reason: 'operator_emergency_stop' });
  await sleep(20);
  const afterEstopFresh = getDb().prepare('SELECT status FROM agent_tasks WHERE id = ?').get(r2.id);
  assert.equal(afterEstopFresh.status, 'running', 'fresh heartbeat task should remain running after emergency-stop');

  await new Promise((resolve)=>s.close(resolve));
  await closeDb();
}

// One-shot self-test: when run directly via node --test, execute and finish.
// When imported by other tests, only export runHttpChecks.
if (process.argv[1] === new URL(import.meta.url).pathname && !process.env.SIPZY_SKIP_CONTROL_CENTRE_HTTP) {
  await runHttpChecks();
}
