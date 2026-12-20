import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { WindowsLease } from '../lib/windows-lease.mjs';
import { sealedDaemonEnv } from './_sealed-daemon-env.mjs';

const entry = new URL('../bin/aify-env.mjs', import.meta.url);
const host = 'host-heavy';
// Every host-heavy job here declares all the host's cores, as production counts them
// (every logical processor, not this process's affinity), so two can never share it.
const whole = JSON.stringify({ class: 'heavy', cores: process.platform === 'win32' ? new WindowsLease().capacity().cores : 1, memory: 1 });

test('simultaneous invocations serialize, including a nested gate that already owns the job', {skip: process.platform !== 'win32' && 'Windows only', timeout: 30000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-race-'));
  const work = `import { HeavyLease } from '${moduleUrl}';
    import { writeFileSync, unlinkSync } from 'node:fs';
    const root=process.argv[1];
    const marker=root+'/running';
    writeFileSync(marker,'active',{flag:'wx'});
    const code=await new HeavyLease(root).run('host-heavy',[process.execPath,'-e','process.exit(13)'],()=>{throw Error('nested gate blocked')},${whole});
    unlinkSync(marker);process.exitCode=code;`;
  const jobs = Array.from({length: 2}, () => launch(dir, host, '--input-type=module', '-e', work, dir));
  const outputs = jobs.map(job => job.output());
  assert.deepEqual(await Promise.all(jobs.map(job => job.end)), [13,13]);
  assert.ok((await Promise.all(outputs)).includes('waiting'), 'both gates ran without a wait');
});

test('failed executable lookup frees the resource', {skip: process.platform !== 'win32' && 'Windows only'}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-failed-'));
  const {HeavyLease} = await import(moduleUrl);
  const leases = new HeavyLease(dir);
  assert.equal(await leases.run(host, [join(dir,'not-an-executable.exe')], assert.fail, JSON.parse(whole)), 1);
  assert.equal(leases.status(host).state, 'free');
});
const windows = { skip: process.platform !== 'win32' && 'Windows Job Objects only', timeout: 30000 };
const moduleUrl = new URL('../lib/heavy-lease.mjs', import.meta.url).href;
const run = `import { HeavyLease } from '${moduleUrl}'; const [dir,resource,...cmd]=process.argv.slice(1);
  process.exitCode = await new HeavyLease(dir).run(resource,cmd,()=>console.log('waiting'),resource==='gpu'?null:${whole});`;
function launch(dir,resource,...args) {
  const child = spawn(process.execPath,['--input-type=module','-e',run,dir,resource,process.execPath,...args],
    {env:sealedDaemonEnv(),stdio:['ignore','pipe','inherit']});
  const end=once(child,'exit').then(([code])=>code);
  return { child, end, output: () => Promise.race([once(child.stdout,'data').then(([b])=>String(b).trim()),end.then(code=>`exit:${code}`)]) };
}

test('lease is a subcommand, not a daemon flag, and requires a complete command',()=>{
  const result=spawnSync(process.execPath,[entry.pathname.replace(/^\/(\w:)/,'$1'),'lease','run','gpu','--'],{encoding:'utf8',env:sealedDaemonEnv()});
  assert.equal(result.status,64);
  assert.match(result.stderr,/usage: aify-env lease/i);
  const unnamed=spawnSync(process.execPath,[entry.pathname.replace(/^\/(\w:)/,'$1'),'lease','release','gpu','--orphaned','--claim'],{encoding:'utf8',env:sealedDaemonEnv()});
  assert.equal(unnamed.status,64,'a --claim without an id must not reach the lease store');
  assert.match(unnamed.stderr,/--claim <id>/);
});

test('a detached grandchild still excludes a gate after the command exits, until the tree drains',windows,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'lease-tree-'));
  const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const connection=once(server,'connection');
  const grandchild=`const s=require('net').connect(${server.address().port},'127.0.0.1'); s.on('data',()=>s.write(String(process.pid)));s.write(String(process.pid))`;
  const script=`require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'ignore',detached:true}).unref();`;
  const first=launch(dir,'host-heavy','-e',script);
  const socket=await Promise.race([connection.then(([s])=>s),first.end.then(()=>null)]);
  assert.ok(socket,'lease holder exited before a grandchild connected');t.after(()=>socket.destroy());
  const pid=Number((await once(socket,'data'))[0]);assert.ok(pid>0);
  const {HeavyLease}=await import(moduleUrl);const leases=new HeavyLease(dir);
  assert.ok(leases.status('host-heavy').members.some(m=>m.pid===pid && m.started));
  assert.throws(()=>leases.release('host-heavy',()=>assert.fail('warned for a live job')),/not orphaned/);
  const second=launch(dir,'host-heavy','-e','process.exit(17)');
  assert.equal(await second.output(),'waiting');
  assert.equal(await launch(dir,'gpu','-e','process.exit(12)').end,12);
  socket.write('alive');assert.equal(Number((await once(socket,'data'))[0]),pid);
  socket.end();assert.deepEqual(await Promise.all([first.end,second.end]),[0,17]);
  assert.equal(leases.status('host-heavy').state,'free');
});
