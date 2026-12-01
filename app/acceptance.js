import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Desk } from './desk.js';
import { Terminal } from '../terminal/simulator.js';
import { readInput } from './files.js';
import { checksum } from '../core/proof.js';
import { verifyCompletion,verifyOrderCompletion } from '../assurance/transfer-proof.js';
import { verifySlice } from '../assurance/audit-slice.js';
import { inspectShareResults,verifyShareArtifact } from '../dispatch/terminal-document.js';

const scenario=readInput(fileURLToPath(new URL('../fixtures/desk.json',import.meta.url)));
const root=mkdtempSync(join(tmpdir(),'reserve-demo-'));
const deskRoot=join(root,'desk');
let at=10;
let desk;
const terminals=new Map();
const clock=()=>at;
const image=checksum('approved simulated terminal image');
const run=(actor,op,input={},operation)=>desk.execute(actor,op,input,{operation});

function setup() {
  const identity=Desk.create(deskRoot,{name:scenario.name,admin:{id:'security',organization:'control-team'}},{clock});
  desk=new Desk(deskRoot,{clock});
  const operators=[
    {id:'dispatch',organization:'reserve-ops',role:'dispatcher',zone:scenario.zone},
    {id:'inspect',organization:'assurance',role:'inspector',zone:scenario.zone},
    {id:'audit',organization:'record-review',role:'auditor'},
  ];
  for (const operator of operators) run('security','add-operator',operator);
  run('security','install-profile',{
    id:scenario.profile,revision:1,zone:scenario.zone,image,features:scenario.features,maxAge:60,
  });
  const evidence=[];
  for (const station of scenario.stations) {
    const path=join(root,station);
    const init=Terminal.create(path,{station,desk:identity.name,public:identity.public});
    const terminal=new Terminal(path);
    terminals.set(station,terminal);
    run('security','enroll-station',{id:station,zone:scenario.zone,profile:scenario.profile,public:init.public,capacity:6});
    evidence.push(terminal.observe(at,{boot:'initial',image,features:scenario.features}));
  }
  const imported=run('inspect','import-observations',{
    id:'first-observations',zone:scenario.zone,items:evidence,manifest:evidence.map(checksum),
  });
  assert.equal(imported.accepted,2);
  return identity;
}

function request(id) {
  run('dispatch','open-order',{...scenario.order,id},'open-'+id);
  run('inspect','confirm-order',{order:id});
}

function reserve(id,order,station) {
  return run('dispatch','reserve',{id,order,station,expires:40});
}

function operate(station,id,action) {
  return desk.terminal('dispatch',terminals.get(station),{reservation:id,action});
}

function auditProof(identity) {
  let after=0;
  let prior='0'.repeat(64);
  let observed=0;
  do {
    const signed=run('audit','export-audit-slice',{after,limit:5});
    const segment=verifySlice({deskKey:identity.public,desk:identity.name,after,prior,signed});
    observed+=segment.entries.length;
    after=segment.through;
    prior=segment.prior;
    if (segment.next===null) break;
  } while (true);
  const inspect=run('audit','inspect');
  assert.equal(inspect.valid,true);
  assert.equal(observed,inspect.journal.sequence);
  return observed;
}

try {
  const identity=setup();
  request('reserve-request');
  at=12;
  reserve('on-primary','reserve-request','primary');
  run('dispatch','issue-permit',{reservation:'on-primary'});
  at=13;
  run('security','isolate',{id:'primary-stop',station:'primary',reason:'unsafe-configuration'});
  assert.equal(run('dispatch','permit-status',{reservation:'on-primary'}).eligible,false);
  assert.throws(()=>reserve('too-soon','reserve-request','reserve'),{code:'CONFLICT'});
  at=14;
  const unused=operate('primary','on-primary','confirm-unused');
  assert.equal(unused.document,null);
  desk.close();
  desk=new Desk(deskRoot,{clock});
  assert.deepEqual(operate('primary','on-primary','recover'),unused);
  run('inspect','record-receipt',unused.receipt);
  run('inspect','reconcile-receipt',{reservation:'on-primary',decision:'release-unused'});
  reserve('on-reserve','reserve-request','reserve');
  run('dispatch','issue-permit',{reservation:'on-reserve'});
  at=15;
  const actual=operate('reserve','on-reserve','produce');
  assert.equal(actual.document.quantity,4);
  assert.equal(actual.receipt.payload.document,checksum(actual.document));
  run('inspect','record-receipt',actual.receipt);
  run('inspect','reconcile-receipt',{reservation:'on-reserve',decision:'recognize-produced'});
  const signed=run('audit','export-completion',{reservation:'on-reserve'});
  const proof=verifyCompletion({signed,deskKey:identity.public,stationKey:terminals.get('reserve').identity.public,
    desk:identity.name,station:'reserve'});
  assert.equal(proof.state,'completed');
  assert.equal(run('dispatch','explain-reconciliation',{order:'reserve-request'}).outcomes.length,2);

  // 份额演练：一张 9 单位的工单超过任一终端当班容量（各 6），拆给两处可信终端
  // primary 在前序演练中被隔离，先凭新观测解除；reserve 站保持可信
  at=16;
  const primaryFresh=terminals.get('primary').observe(at,{boot:'share-boot',image,features:scenario.features});
  run('inspect','import-observations',{
    id:'share-observations',zone:scenario.zone,items:[primaryFresh],manifest:[checksum(primaryFresh)],
  });
  run('security','clear-isolation',{id:'primary-stop',counter:primaryFresh.payload.counter});
  run('dispatch','open-order',{
    id:'share-request',zone:scenario.zone,product:'diesel-demo',quantity:9,purpose:'reserve',due:200,
  },'open-share');
  run('inspect','confirm-order',{order:'share-request'});
  const options=run('dispatch','allocate',{order:'share-request'});
  assert.equal(options.every(station=>station.fitWhole===false&&station.fitShare===true),true);
  run('dispatch','reserve',{id:'share-primary',order:'share-request',station:'primary',
    kind:'share',slotStart:0,units:5,expires:60});
  run('dispatch','reserve',{id:'share-backup',order:'share-request',station:'reserve',
    kind:'share',slotStart:5,units:4,expires:60});
  assert.throws(()=>run('dispatch','reserve',{id:'share-overlap',order:'share-request',station:'primary',
    kind:'share',slotStart:4,units:1,expires:60}),{code:'CONFLICT'});
  const permitPrimary=run('dispatch','issue-permit',{reservation:'share-primary'});
  const permitBackup=run('dispatch','issue-permit',{reservation:'share-backup'});
  at=16;
  // primary 当班分两笔：2 + 3，各自独立凭单
  const p1=desk.terminal('dispatch',terminals.get('primary'),
    {reservation:'share-primary',entry:'p1',action:'produce',units:2});
  const p1Replay=desk.terminal('dispatch',terminals.get('primary'),
    {reservation:'share-primary',entry:'p1',action:'produce',units:2});
  assert.deepEqual(p1Replay,p1);
  const p2=desk.terminal('dispatch',terminals.get('primary'),
    {reservation:'share-primary',entry:'p2',action:'produce',units:3});
  assert.deepEqual([p1.document.slotStart,p2.document.slotStart],[0,2]);
  verifyShareArtifact({deskKey:identity.public,stationKey:terminals.get('primary').identity.public,
    permit:permitPrimary,result:p2});
  // backup 先办理 3 单位后被隔离，回执暂不上交
  const b1=desk.terminal('dispatch',terminals.get('reserve'),
    {reservation:'share-backup',entry:'b1',action:'produce',units:3});
  at=17;
  run('security','isolate',{id:'backup-stop',station:'reserve',reason:'device-identity'});
  // 可能已办的 [5,9) 不能在别处重领，即使许可已撤销（取 1 单位以排除容量因素）
  assert.throws(()=>run('dispatch','reserve',{id:'share-grab',order:'share-request',station:'primary',
    kind:'share',slotStart:6,units:1,expires:55}),{code:'CONFLICT'});
  // 迟到回执仍引用同一组事实，可登记并独立复核
  at=18;
  const lateReceipt=run('inspect','record-share-entry',b1.receipt);
  assert.equal(lateReceipt.state,'review');
  assert.deepEqual(run('inspect','record-share-entry',b1.receipt),
    {id:'share-backup',entry:'b1',state:'review',replay:true});
  run('inspect','reconcile-share-entry',
    {reservation:'share-backup',entry:'b1',decision:'recognize-produced'});
  // 终端封存剩余 [8,9) 未用份额，独立复核后才可重新授权
  at=61;
  const sealed=desk.terminal('dispatch',terminals.get('reserve'),
    {reservation:'share-backup',entry:'b2',action:'seal-unused'});
  assert.deepEqual([sealed.receipt.payload.slotStart,sealed.receipt.payload.units],[8,1]);
  run('inspect','record-share-entry',sealed.receipt);
  run('inspect','reconcile-share-entry',
    {reservation:'share-backup',entry:'b2',decision:'release-unused'});
  // primary 的两笔确认后完成；账户显示仅剩 [8,9) 可再分配
  run('inspect','record-share-entry',p1.receipt);
  run('inspect','reconcile-share-entry',
    {reservation:'share-primary',entry:'p1',decision:'recognize-produced'});
  run('inspect','record-share-entry',p2.receipt);
  run('inspect','reconcile-share-entry',
    {reservation:'share-primary',entry:'p2',decision:'recognize-produced'});
  const account=run('dispatch','order-account',{order:'share-request'});
  assert.equal(account.delivered,8);
  assert.deepEqual(account.freeRanges,[{slotStart:8,units:1}]);
  // 重新授权最后一个份额给 primary 并完成整单
  run('dispatch','reserve',{id:'share-tail',order:'share-request',station:'primary',
    kind:'share',slotStart:8,units:1,expires:70});
  const permitTail=run('dispatch','issue-permit',{reservation:'share-tail'});
  const tail=desk.terminal('dispatch',terminals.get('primary'),
    {reservation:'share-tail',entry:'t1',action:'produce',units:1});
  run('inspect','record-share-entry',tail.receipt);
  run('inspect','reconcile-share-entry',
    {reservation:'share-tail',entry:'t1',decision:'recognize-produced'});
  const orderProofSigned=run('audit','export-order-completion',{order:'share-request'});
  const orderProof=verifyOrderCompletion({signed:orderProofSigned,deskKey:identity.public,
    desk:identity.name});
  assert.equal(orderProof.quantity,9);
  assert.deepEqual(orderProof.stations.sort(),['primary','reserve']);
  // 离线批次核验：两处终端的份额结果引用同一组签名事实
  inspectShareResults({deskKey:identity.public,stationKey:terminals.get('primary').identity.public,
    items:[{permit:permitPrimary,result:p1},{permit:permitPrimary,result:p2},
      {permit:permitTail,result:tail}]});
  assert.equal(run('dispatch','order-account',{order:'share-request'}).status,'completed');

  const observed=auditProof(identity);
  console.log(JSON.stringify({
    status:'验收通过',first:'unused-verified',backup:proof.station,document:proof.document,
    share:{delivered:orderProof.quantity,stations:orderProof.stations,proofs:orderProof.documents.length},
    auditEntries:observed,
  },null,2));
} finally {
  for (const terminal of terminals.values()) terminal.close();
  desk?.close();
  rmSync(root,{recursive:true,force:true});
}
