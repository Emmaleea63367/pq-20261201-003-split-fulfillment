import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checksum,keypair } from '../core/proof.js';
import { verifyTerminalArtifact,inspectTransferredResults } from '../dispatch/terminal-document.js';
import { verifyCompletion } from '../assurance/transfer-proof.js';
import { setup } from './world.js';

test('开单和独立复核是不同决定，未经复核没有名额',t=>{
  const s=setup(t);
  s.profile();
  s.enroll();
  s.request('work-a',{},false);
  assert.throws(()=>s.reserve('reserve-a','work-a'),{code:'STATE'});
  assert.throws(()=>s.execute('same','confirm-order',{order:'work-a'}),{code:'DENIED'});
  s.inspect('confirm-order',{order:'work-a'});
  assert.equal(s.reserve('reserve-a','work-a').state,'held');
  assert.throws(()=>s.inspect('confirm-order',{order:'work-a'}),{code:'STATE'});
  assert.throws(()=>s.reserve('reserve-again','work-a'),{code:'CONFLICT'});
  const queue=s.dispatcher('work-queue',{zone:'north',phase:'await-dispatch'});
  assert.deepEqual(queue.items.map(i=>i.id),['work-a']);
});

test('不同预约共享站点容量，合法取消释放但错区不改状态',t=>{
  const s=setup(t);
  s.profile();
  s.enroll('primary',{capacity:6});
  s.enroll('backup');
  s.request('work-a');
  s.request('work-b');
  s.reserve('claim-a','work-a');
  assert.throws(()=>s.reserve('claim-b','work-b'),{code:'CAPACITY'});
  assert.throws(()=>s.execute('southern','cancel-held',{reservation:'claim-a'}),{code:'DENIED'});
  const report=s.dispatcher('zone-capacity',{zone:'north'});
  assert.equal(report.occupied,4);
  assert.equal(report.eligibleCapacity,10);
  s.dispatcher('cancel-held',{reservation:'claim-a'});
  assert.equal(s.reserve('claim-b','work-b').state,'held');
  assert.equal(s.dispatcher('station-assignments',{station:'primary',limit:1}).next,'claim-a');
});

test('正式下发需要精确配置和有效期，许可对另一站无效',t=>{
  const s=setup(t);
  const initial=s.run();
  const other=s.enroll('backup');
  const active=s.dispatcher('export-permit',{reservation:'reservation-a'});
  assert.deepEqual(active,initial.permit);
  assert.throws(()=>s.operate('backup','reservation-a'),{code:'DENIED'});
  assert.notEqual(initial.enrolled.registered.public,other.registered.public);
  s.time(35);
  assert.throws(()=>s.operate('primary','reservation-a'),{code:'TIME'});
  assert.throws(()=>s.dispatcher('export-permit',{reservation:'reservation-a'}),{code:'DENIED'});
  const status=s.dispatcher('permit-status',{reservation:'reservation-a'});
  assert.ok(status.reasons.includes('outside-permit-window'));
  assert.equal(s.dispatcher('review-cases',{zone:'north'}).items[0].nextAction,'request-terminal-result');
});

test('真实凭单可独立验签和审定，留存后同一工单不能再发',t=>{
  const s=setup(t);
  const {enrolled,permit}=s.run();
  s.time(11);
  const result=s.operate('primary','reservation-a');
  assert.equal(result.document.quantity,4);
  assert.equal(result.document.product,'diesel-demo');
  const bundle={deskKey:s.deskIdentity.public,stationKey:enrolled.registered.public,permit,result};
  const verified=verifyTerminalArtifact(bundle);
  assert.equal(verified.document,checksum(result.document));
  const changed=structuredClone(bundle);
  changed.result.document.quantity++;
  assert.throws(()=>verifyTerminalArtifact(changed),{code:'INTEGRITY'});
  assert.throws(()=>verifyTerminalArtifact({...bundle,stationKey:keypair().public}),{code:'SIGNATURE'});
  assert.throws(()=>inspectTransferredResults({
    deskKey:bundle.deskKey,stationKey:bundle.stationKey,items:[{permit,result},{permit,result}],
  }),{code:'CONFLICT'});
  assert.equal(s.record(result).state,'observed');
  assert.throws(()=>s.reconcile('reservation-a','release-unused'),{code:'CONFLICT'});
  assert.equal(s.reconcile('reservation-a','recognize-produced').state,'completed');
  assert.throws(()=>s.reserve('later','initial'),{code:'CONFLICT'});
  const exported=s.audit('export-completion',{reservation:'reservation-a'});
  const final=verifyCompletion({signed:exported,deskKey:bundle.deskKey,stationKey:bundle.stationKey,station:'primary'});
  assert.equal(final.document,verified.document);
  assert.equal(final.state,'completed');
  assert.equal(s.local('primary').history({outcome:'produced'}).entries[0].document,verified.document);
  assert.equal(s.dispatcher('explain-reconciliation',{order:'initial'}).status,'completed');
});

test('停用先限制新执行，未知结果继续占用直到独立未用证明',t=>{
  const s=setup(t);
  const {enrolled,permit}=s.run();
  s.enroll('backup');
  assert.throws(()=>s.operate('primary','reservation-a','confirm-unused'),{code:'STATE'});
  s.time(11);
  s.admin('isolate',{id:'case-a',station:'primary',reason:'operator-hold'});
  assert.throws(()=>s.operate('primary','reservation-a'),{code:'DENIED'});
  assert.throws(()=>s.reserve('reschedule','initial','backup'),{code:'CONFLICT'});
  assert.equal(s.dispatcher('station-report',{station:'primary'}).allocated,4);
  const result=s.operate('primary','reservation-a','confirm-unused');
  assert.equal(result.document,null);
  assert.equal(verifyTerminalArtifact({
    deskKey:s.deskIdentity.public,stationKey:enrolled.registered.public,permit,result,
  }).outcome,'unused');
  s.reopenTerminal('primary');
  s.reopenDesk();
  assert.deepEqual(s.operate('primary','reservation-a','recover'),result);
  assert.equal(s.record(result).state,'review');
  assert.deepEqual(s.record(result),{id:'reservation-a',state:'review',replay:true});
  assert.equal(s.reconcile('reservation-a','release-unused').state,'released');
  assert.equal(s.reserve('reschedule','initial','backup').state,'held');
  assert.equal(s.dispatcher('station-report',{station:'primary'}).allocated,0);
});

test('先出凭单后隔离并丢回执，从终端真恢复且保持唯一',t=>{
  const s=setup(t);
  s.run();
  s.enroll('backup');
  s.time(11);
  const initial=s.operate('primary','reservation-a');
  s.time(12);
  s.admin('isolate',{id:'case-a',station:'primary',reason:'device-identity'});
  s.reopenDesk();
  s.reopenTerminal('primary');
  const recovered=s.operate('primary','reservation-a','recover');
  assert.deepEqual(initial,recovered);
  assert.equal(s.record(recovered).state,'review');
  assert.throws(()=>s.reserve('new-res','initial','backup'),{code:'CONFLICT'});
  s.reconcile('reservation-a','recognize-produced');
  assert.equal(s.dispatcher('work-queue',{zone:'north',phase:'completed'}).items.length,1);
  assert.equal(s.audit('inspect').valid,true);
});

test('保留名额过期可接新单，下发但到期只进入复核',t=>{
  const s=setup(t);
  s.profile();
  s.enroll();
  s.request('held-order');
  s.request('sent-order');
  s.reserve('held-one','held-order','primary',14);
  s.reserve('sent-one','sent-order','primary',14);
  s.issue('sent-one');
  s.time(14);
  const affected=s.dispatcher('sweep',{zone:'north'});
  assert.deepEqual(affected,[{id:'held-one',state:'released'},{id:'sent-one',state:'review'}]);
  assert.equal(s.dispatcher('zone-capacity',{zone:'north'}).occupied,4);
  assert.equal(s.reserve('held-retry','held-order').state,'held');
  assert.throws(()=>s.reserve('sent-retry','sent-order'),{code:'CONFLICT'});
  const item=s.inspect('review-cases',{zone:'north'}).items[0];
  assert.equal(item.id,'sent-one');
  assert.equal(item.nextAction,'request-terminal-result');
});

test('复核人停用将下发作业转为待核，未用后才能由新组织接替',t=>{
  const s=setup(t);
  s.run();
  s.time(12);
  const disabled=s.admin('disable-operator',{id:'check'});
  assert.equal(disabled.awaiting,1);
  assert.throws(()=>s.execute('check-next','replace-reviewer',{
    order:'initial',prior:'check',reason:'offboarding',
  }),{code:'STATE'});
  const unused=s.operate('primary','reservation-a','confirm-unused');
  s.execute('check-next','record-receipt',unused.receipt);
  s.execute('check-next','reconcile-receipt',{reservation:'reservation-a',decision:'release-unused'});
  const ready=s.execute('check-next','replace-reviewer',{order:'initial',prior:'check',reason:'offboarding'});
  assert.equal(ready.confirmed_by,'check-next');
  assert.equal(s.reserve('restored','initial').state,'held');
  assert.throws(()=>s.inspect('record-receipt',unused.receipt),{code:'DENIED'});
});

test('自然到期后先取未用证明，晚到的例行清理不会改变证明适用时间',t=>{
  const s=setup(t);
  s.run({order:{due:45}});
  s.enroll('backup');
  s.time(35);
  const unused=s.operate('primary','reservation-a','confirm-unused');
  s.time(39);
  assert.deepEqual(s.dispatcher('sweep',{zone:'north'}),[{id:'reservation-a',state:'review'}]);
  assert.equal(s.dispatcher('zone-capacity',{zone:'north'}).occupied,4);
  assert.throws(()=>s.reserve('late-reserve','initial','backup',44),{code:'CONFLICT'});
  assert.equal(s.record(unused).state,'review');
  s.reconcile('reservation-a','release-unused');
  s.observe('backup');
  assert.equal(s.reserve('late-reserve','initial','backup',44).state,'held');
});

test('已完成和待核仍能查询，工单到期只改变尚可办理的事项',t=>{
  const s=setup(t);
  s.run({order:{due:36}});
  s.request('unhandled',{due:36});
  s.time(11);
  const result=s.operate('primary','reservation-a');
  s.record(result);
  s.time(36);
  const explain=order=>s.dispatcher('explain-reconciliation',{order});
  assert.equal(explain('initial').status,'in-progress');
  assert.equal(explain('initial').unresolved,1);
  assert.equal(explain('unhandled').status,'expired');
  s.reconcile('reservation-a','recognize-produced');
  assert.equal(explain('initial').status,'completed');
  assert.equal(explain('initial').mayReallocate,false);
  assert.equal(s.dispatcher('work-queue',{zone:'north',phase:'completed'}).items[0].id,'initial');
});
