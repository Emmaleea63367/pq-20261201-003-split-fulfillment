import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { readFileSync,statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { verifySlice } from '../assurance/audit-slice.js';
import { checkStamp } from '../core/proof.js';
import { setup } from './world.js';

test('审计分页可按前缀独立复核，错站、跳段或改内容失败',t=>{
  const s=setup(t);
  s.run();
  const cert=s.audit('audit-checkpoint');
  const end=checkStamp('dispatch-checkpoint/v1',cert,s.deskIdentity.public);
  let cursor={deskKey:s.deskIdentity.public,desk:s.deskIdentity.name,after:0,prior:'0'.repeat(64)};
  let count=0;
  const first=s.audit('export-audit-slice',{limit:4});
  const altered=structuredClone(first);
  altered.payload.entries[0].action='different';
  assert.throws(()=>verifySlice({...cursor,signed:altered}),{code:'SIGNATURE'});
  assert.throws(()=>verifySlice({...cursor,desk:'other-desk',signed:first}),{code:'CONFLICT'});
  for (;;) {
    const signed=s.audit('export-audit-slice',{after:cursor.after,limit:4});
    const current=verifySlice({...cursor,signed});
    count+=current.entries.length;
    cursor={...cursor,after:current.through,prior:current.prior};
    if (current.next===null) break;
    assert.equal(current.next,current.through);
  }
  assert.equal(count,end.sequence);
  assert.equal(cursor.prior,end.hash);
  assert.throws(()=>s.execute('regional-audit','export-audit-slice',{}),{code:'DENIED'});
});

test('巡检对比签名与索引，单条异常能查哪件受到影响',t=>{
  const s=setup(t);
  s.run();
  s.time(11);
  s.record(s.operate('primary','reservation-a'));
  assert.equal(s.audit('inspect').valid,true);
  s.db().change('UPDATE observations SET boot=? WHERE station=?','fake-boot','primary');
  s.db().change('UPDATE receipts SET outcome=? WHERE reservation=?','unused','reservation-a');
  const checked=s.audit('inspect');
  assert.equal(checked.valid,false);
  assert.deepEqual(checked.issues.map(i=>[i.group,i.id]),[
    ['observations','primary/1'],['reservations','reservation-a'],
  ]);
  assert.equal(checked.journal.valid,true);
  s.db().change('UPDATE journal SET note=? WHERE sequence=2','{}');
  assert.equal(s.audit('inspect').journal.valid,false);
  assert.throws(()=>s.audit('audit-checkpoint'),{code:'INTEGRITY'});
});

test('关闭工单未下发可释放，已经下发保持可核事实',t=>{
  const s=setup(t);
  s.run();
  s.request('another');
  s.reserve('held-two','another');
  const closed=s.dispatcher('close-order',{order:'another'});
  assert.equal(closed.state,'released');
  assert.equal(s.dispatcher('close-order',{order:'initial'}).state,'review');
  assert.equal(s.dispatcher('zone-capacity',{zone:'north'}).occupied,4);
  assert.throws(()=>s.operate('primary','reservation-a'),{code:'DENIED'});
  const unused=s.operate('primary','reservation-a','confirm-unused');
  s.record(unused);
  s.reconcile('reservation-a','release-unused');
  assert.equal(s.dispatcher('zone-capacity',{zone:'north'}).occupied,0);
  assert.equal(s.dispatcher('work-queue',{zone:'north',phase:'closed'}).items.length,2);
});

test('按请求号保留真实结果，不能改参数或换经办重放',t=>{
  const s=setup(t);
  const data={id:'first',zone:'north',product:'blend-demo',quantity:3,purpose:'regular',due:50};
  const opened=s.execute('dispatch','open-order',data,'operation-a');
  s.reopenDesk();
  assert.deepEqual(s.execute('dispatch','open-order',data,'operation-a'),opened);
  assert.throws(()=>s.execute('dispatch','open-order',{...data,quantity:4},'operation-a'),{code:'CONFLICT'});
  assert.throws(()=>s.execute('southern','open-order',data,'operation-a'),{code:'CONFLICT'});
  assert.throws(()=>s.execute('dispatch','work-queue',{zone:'north'},'unused-query'),{code:'INPUT'});
  assert.equal(s.audit('audit',{entity:'first'}).entries.length,1);
});

function race(program,args) {
  return new Promise((resolve,reject)=>{
    const proc=spawn(process.execPath,['--input-type=module','-e',program,...args],{stdio:['ignore','pipe','pipe']});
    const stdout=[];
    const stderr=[];
    proc.stdout.on('data',data=>stdout.push(data));
    proc.stderr.on('data',data=>stderr.push(data));
    proc.on('error',reject);
    proc.on('close',status=>resolve({status,out:Buffer.concat(stdout).toString(),error:Buffer.concat(stderr).toString()}));
  });
}

test('两个进程争同一站点的独立预约只有一个取得名额',async t=>{
  const s=setup(t);
  s.profile();
  s.enroll('primary',{capacity:4});
  s.request('work-a');
  s.request('work-b');
  const module=new URL('../app/desk.js',import.meta.url).href;
  const program=`
    const {Desk}=await import(process.argv[1]);
    const desk=new Desk(process.argv[2],{clock:()=>12});
    const job=process.argv[3];
    try {
      const row=desk.execute('dispatch','reserve',{station:'primary',order:job,id:'slot-'+job,expires:35});
      console.log(JSON.stringify({state:row.state,job}));
    } catch(error) {
      console.log(JSON.stringify({error:error.code,job}));
    } finally {
      desk.close();
    }
  `;
  const results=await Promise.all(['work-a','work-b'].map(job=>race(program,[module,s.deskPath,job])));
  for (const result of results) assert.equal(result.status,0,result.error);
  const states=results.map(result=>JSON.parse(result.out));
  assert.equal(states.filter(entry=>entry.state==='held').length,1);
  assert.equal(states.filter(entry=>entry.error==='CAPACITY').length,1);
  assert.equal(s.dispatcher('zone-capacity',{zone:'north'}).occupied,4);
});

test('CLI 默认返回结构化导航，真实命令只写私有结果文件',t=>{
  const s=setup(t);
  s.run();
  const cli=fileURLToPath(new URL('../app/cli.js',import.meta.url));
  const launch=args=>spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',cli,...args],{encoding:'utf8'});
  const help=launch([]);
  assert.equal(help.status,0);
  assert.ok(JSON.parse(help.stdout).commands.includes('desk review-cases'));
  const file=join(s.root,'report.json');
  const args=['desk','inspect','--root',s.deskPath,'--actor','audit','--output',file];
  const result=launch(args);
  assert.equal(result.status,0,result.stderr);
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.equal(JSON.parse(readFileSync(file,'utf8')).valid,true);
  const repeat=launch(args);
  assert.equal(repeat.status,1);
  assert.equal(JSON.parse(repeat.stderr).error,'EXISTS');
});
