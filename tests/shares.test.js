import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checksum,keypair } from '../core/proof.js';
import {
  inspectShareResults,verifyShareArtifact,verifyShareDocument,
} from '../dispatch/terminal-document.js';
import { verifyOrderCompletion } from '../assurance/transfer-proof.js';
import { checkPermit,checkSharePermit } from '../dispatch/permit.js';
import { verifyShareReceipt } from '../dispatch/share-receipts.js';
import { setup } from './world.js';

// 两个可信站，单站容量都小于整单，但合计足够
function shareWorld(t,{quantity=10,capA=6,capB=6}={}) {
  const s=setup(t);
  s.profile();
  s.enroll('primary',{capacity:capA});
  s.enroll('backup',{capacity:capB});
  s.request('share-order',{quantity});
  // 测试世界取证 maxAge=30（观测起于 t=10），到期须落在窗口内
  const reserveShare=(id,station,slotStart,units,expires=35)=>
    s.dispatcher('reserve',{id,order:'share-order',station,kind:'share',slotStart,units,expires});
  const issue=id=>s.dispatcher('issue-permit',{reservation:id});
  const share=(station,reservation,entry,action='produce',units)=>
    s.runTerminal(station,{reservation,entry,action,...(units===undefined?{}:{units})});
  const record=result=>s.inspect('record-share-entry',result.receipt);
  const reconcile=(reservation,entry,decision)=>
    s.inspect('reconcile-share-entry',{reservation,entry,decision});
  return {s,reserveShare,issue,share,record,reconcile};
}

test('超出单站容量的工单可拆成互不重叠的份额，分别签发份额许可',t=>{
  const w=shareWorld(t);
  const {s}=w;
  const options=s.dispatcher('allocate',{order:'share-order'});
  assert.equal(options.every(station=>station.fitWhole===false),true);
  assert.equal(options.every(station=>station.fitShare===true),true);
  assert.deepEqual(options[0].shareRanges,[{slotStart:0,units:10}]);
  w.reserveShare('part-a','primary',0,6);
  // 区间重叠、越界、零额都被拒绝
  assert.throws(()=>w.reserveShare('overlap','backup',3,4),{code:'CONFLICT'});
  assert.throws(()=>w.reserveShare('beyond','backup',8,4),{code:'INPUT'});
  assert.throws(()=>w.reserveShare('too-big','primary',6,5),{code:'CAPACITY'});
  w.reserveShare('part-b','backup',6,4);
  const permitA=w.issue('part-a');
  const permitB=w.issue('part-b');
  assert.equal(permitA.payload.version,2);
  assert.deepEqual([permitA.payload.slotStart,permitA.payload.units],[0,6]);
  assert.deepEqual([permitB.payload.slotStart,permitB.payload.units],[6,4]);
  // v2 许可只能被份额校验器接受，v1 校验器拒绝
  assert.equal(checkSharePermit(s.deskIdentity.public,permitA).reservation,'part-a');
  assert.throws(()=>checkPermit(s.deskIdentity.public,permitA),{code:'SIGNATURE'});
});

test('一次领取当班分多笔办理，每笔凭单独立可核，确认一笔不作废其余',t=>{
  const w=shareWorld(t);
  const {s}=w;
  w.reserveShare('part-a','primary',0,6);
  const permit=w.issue('part-a');
  s.time(11);
  const first=w.share('primary','part-a','e1','produce',2);
  const second=w.share('primary','part-a','e2','produce',4);
  assert.equal(first.document.slotStart,0);
  assert.equal(second.document.slotStart,2);
  assert.equal(verifyShareDocument(second.document).units,4);
  // 独立验签单笔，并核对与许可事实一致
  const verified=verifyShareArtifact({deskKey:s.deskIdentity.public,
    stationKey:s.local('primary').identity.public,permit,result:first});
  assert.equal(verified.document,checksum(first.document));
  const forged=structuredClone(first);
  forged.receipt=JSON.parse(JSON.stringify(forged.receipt));
  forged.document.units=9;
  assert.throws(()=>verifyShareArtifact({deskKey:s.deskIdentity.public,
    stationKey:s.local('primary').identity.public,permit,result:forged}),{code:'INTEGRITY'});
  assert.throws(()=>verifyShareArtifact({deskKey:s.deskIdentity.public,
    stationKey:keypair().public,permit,result:first}),{code:'SIGNATURE'});
  // 只确认第一笔：预约保持 observed，剩余份额不作废
  w.record(first);
  w.reconcile('part-a','e1','recognize-produced');
  const account=s.dispatcher('order-account',{order:'share-order'});
  assert.equal(account.delivered,2);
  assert.equal(account.status,'in-progress');
  assert.equal(s.dispatcher('reservation-status',{reservation:'part-a'}).reservation.state,'observed');
  // 第二笔确认后预约才完成
  w.record(second);
  w.reconcile('part-a','e2','recognize-produced');
  assert.equal(s.dispatcher('reservation-status',{reservation:'part-a'}).reservation.state,'completed');
});

test('重启或重放不会把相同份额当成新活，终端历史可逐笔追溯',t=>{
  const w=shareWorld(t);
  const {s}=w;
  w.reserveShare('part-a','primary',0,6);
  w.issue('part-a');
  s.time(11);
  const first=w.share('primary','part-a','e1','produce',2);
  // 同一条目号重复办理只取回原结果
  assert.deepEqual(w.share('primary','part-a','e1','produce',2),first);
  s.reopenDesk();
  s.reopenTerminal('primary');
  assert.deepEqual(w.share('primary','part-a','e1','recover'),first);
  // 不同条目号领取超出剩余份额的数量被拒，不能覆盖已办区间
  assert.throws(()=>w.share('primary','part-a','e-again','produce',6),{code:'CAPACITY'});
  // 领取剩余未办区间成功，且起点自动接续
  const rest=w.share('primary','part-a','e2','produce',4);
  assert.equal(rest.document.slotStart,2);
  const history=s.local('primary').history();
  assert.equal(history.shareEntries.length,2);
  assert.equal(history.shareEntries[0].entry,'e1');
  assert.equal(history.shareEntries[0].digest,checksum(first.receipt));
});

test('回执重放是幂等的，迟到回执与查询引用同一组事实',t=>{
  const w=shareWorld(t);
  const {s}=w;
  w.reserveShare('part-a','primary',0,6);
  w.issue('part-a');
  s.time(11);
  const result=w.share('primary','part-a','e1','produce',6);
  s.time(12);
  const first=s.inspect('record-share-entry',result.receipt);
  assert.deepEqual(first,{id:'part-a',entry:'e1',state:'observed',replay:false});
  const again=s.inspect('record-share-entry',result.receipt);
  assert.deepEqual(again,{id:'part-a',entry:'e1',state:'observed',replay:true});
  // 同一条目换一份回执被拒绝
  const other=structuredClone(result.receipt);
  other.payload=structuredClone(other.payload);
  other.payload.units=3;
  assert.throws(()=>s.inspect('record-share-entry',other),{code:'SIGNATURE'});
  const trace=s.dispatcher('reservation-status',{reservation:'part-a'});
  assert.equal(trace.shareEntries[0].digest,checksum(result.receipt));
  assert.equal(trace.shareEntries[0].outcome,'produced');
});

test('份额许可到期经例行清理转待核，未用封存复核后区间可再授权',t=>{
  const w=shareWorld(t);
  const {s}=w;
  w.reserveShare('part-a','primary',0,6);
  w.issue('part-a');
  s.time(11);
  const first=w.share('primary','part-a','e1','produce',2);
  w.record(first);
  s.time(35);
  // 到期例行清理：已交回执的 observed 转 review，占用保留
  const swept=s.dispatcher('sweep',{zone:'north'});
  assert.ok(swept.some(item=>item.id==='part-a'&&item.state==='review'));
  assert.equal(s.dispatcher('order-account',{order:'share-order'}).reallocatable,4);
  w.reconcile('part-a','e1','recognize-produced');
  // 终端封存剩余 [2,6)
  const sealed=w.share('primary','part-a','e2','seal-unused');
  assert.deepEqual([sealed.receipt.payload.slotStart,sealed.receipt.payload.units],[2,4]);
  w.record(sealed);
  w.reconcile('part-a','e2','release-unused');
  assert.equal(s.dispatcher('reservation-status',{reservation:'part-a'}).reservation.state,'released');
  const account=s.dispatcher('order-account',{order:'share-order'});
  assert.deepEqual(account.freeRanges,[{slotStart:2,units:8}]);
  assert.equal(account.delivered,2);
});

test('未用封存后该许可不能再办理，封存区间是剩余未办部分',t=>{
  const w=shareWorld(t);
  const {s}=w;
  w.reserveShare('part-b','backup',6,4);
  w.issue('part-b');
  s.time(11);
  const produced=w.share('backup','part-b','b1','produce',1);
  assert.equal(produced.document.slotStart,6);
  // 许可有效时不能提前封存
  assert.throws(()=>w.share('backup','part-b','b2','seal-unused'),{code:'STATE'});
  s.time(36);
  const sealed=w.share('backup','part-b','b2','seal-unused');
  assert.deepEqual([sealed.receipt.payload.slotStart,sealed.receipt.payload.units],[7,3]);
  // 封存后任何新办理都被拒，重放旧条目仍取回原结果
  assert.throws(()=>w.share('backup','part-b','b3','produce',1),{code:'STATE'});
  assert.deepEqual(w.share('backup','part-b','b1','recover'),produced);
  assert.deepEqual(w.share('backup','part-b','b2','recover'),sealed);
});

test('隔离后可能已办的份额不能重领，迟到回执登记后仅未用部分可再授权',t=>{
  const w=shareWorld(t);
  const {s}=w;
  w.reserveShare('part-b','backup',6,4);
  const permit=w.issue('part-b');
  s.time(11);
  const produced=w.share('backup','part-b','b1','produce',3);
  s.time(12);
  s.admin('isolate',{id:'incident',station:'backup',reason:'device-identity'});
  // 许可已撤销、站点隔离，但回执未交：任何重叠份额都不能再发
  assert.throws(()=>w.reserveShare('grab','primary',7,2),{code:'CONFLICT'});
  assert.equal(s.dispatcher('order-account',{order:'share-order'}).reallocatable,6);
  // 迟到回执仍可登记并独立复核
  s.time(14);
  assert.equal(w.record(produced).state,'review');
  w.reconcile('part-b','b1','recognize-produced');
  // 已办 [6,9) 锁定，未办 [9,10) 仍因许可未结清而保留
  assert.throws(()=>w.reserveShare('still-held','primary',9,1),{code:'CONFLICT'});
  // 终端封存剩余未用份额并复核后，[9,10) 才释放（许可到期后才可封存）
  s.time(36);
  const unused=w.share('backup','part-b','b2','seal-unused');
  assert.deepEqual([unused.receipt.payload.slotStart,unused.receipt.payload.units],[9,1]);
  assert.equal(verifyShareReceipt(s.local('backup').identity.public,unused.receipt).document,null);
  w.record(unused);
  w.reconcile('part-b','b2','release-unused');
  assert.equal(s.dispatcher('reservation-status',{reservation:'part-b'}).reservation.state,'released');
  const account=s.dispatcher('order-account',{order:'share-order'});
  assert.deepEqual(account.freeRanges,[{slotStart:0,units:6},{slotStart:9,units:1}]);
  // 已办区间即使原预约释放也永久锁定
  assert.throws(()=>w.reserveShare('redo','primary',8,1),{code:'CONFLICT'});
  // 未用区间可在另一站重新授权（先刷新该站观测以保持可信）
  s.observe('primary');
  w.reserveShare('redo-free','primary',9,1,39);
  const newPermit=s.dispatcher('issue-permit',{reservation:'redo-free'});
  assert.equal(newPermit.payload.slotStart,9);
});

test('独立复核确认最后一份后才出具整单完成证据，且可离线核验',t=>{
  const w=shareWorld(t);
  const {s}=w;
  w.reserveShare('part-a','primary',0,6);
  w.reserveShare('part-b','backup',6,4);
  const permitA=w.issue('part-a');
  const permitB=w.issue('part-b');
  s.time(11);
  const a1=w.share('primary','part-a','a1','produce',6);
  const b1=w.share('backup','part-b','b1','produce',2);
  const b2=w.share('backup','part-b','b2','produce',2);
  w.record(a1);w.reconcile('part-a','a1','recognize-produced');
  w.record(b1);w.reconcile('part-b','b1','recognize-produced');
  // 最后一份未复核前不能出具整单证据
  assert.throws(()=>s.audit('export-order-completion',{order:'share-order'}),{code:'STATE'});
  w.record(b2);w.reconcile('part-b','b2','recognize-produced');
  const signed=s.audit('export-order-completion',{order:'share-order'});
  const proof=verifyOrderCompletion({signed,deskKey:s.deskIdentity.public,desk:s.deskIdentity.name});
  assert.equal(proof.quantity,10);
  assert.deepEqual(proof.stations.sort(),['backup','primary']);
  assert.equal(proof.documents.length,3);
  // 篡改证据签名失败
  const altered=structuredClone(signed);
  altered.payload.quantity=9;
  assert.throws(()=>verifyOrderCompletion({signed:altered,deskKey:s.deskIdentity.public}),{code:'SIGNATURE'});
  // 批次核验：同一工单的重叠份额凭单被拒
  assert.throws(()=>inspectShareResults({deskKey:s.deskIdentity.public,
    stationKey:s.local('backup').identity.public,
    items:[{permit:permitB,result:b1},{permit:permitB,result:b1}]}),{code:'CONFLICT'});
  const batch=inspectShareResults({deskKey:s.deskIdentity.public,
    stationKey:s.local('primary').identity.public,items:[{permit:permitA,result:a1}]});
  assert.equal(batch[0].units,6);
});

test('份额工单进入工作队列阶段，全部交付后显示完成',t=>{
  const w=shareWorld(t);
  const {s}=w;
  assert.equal(s.dispatcher('work-queue',{zone:'north'}).items.find(i=>i.id==='share-order').phase,'await-reservation');
  w.reserveShare('part-a','primary',0,6);
  assert.equal(s.dispatcher('work-queue',{zone:'north'}).items.find(i=>i.id==='share-order').phase,'await-dispatch');
  w.issue('part-a');
  assert.equal(s.dispatcher('work-queue',{zone:'north'}).items.find(i=>i.id==='share-order').phase,'await-terminal');
  s.time(11);
  const r=w.share('primary','part-a','e1','produce',6);
  w.record(r);
  assert.equal(s.dispatcher('work-queue',{zone:'north'}).items.find(i=>i.id==='share-order').phase,'needs-review');
  w.reconcile('part-a','e1','recognize-produced');
  const queue=s.dispatcher('work-queue',{zone:'north'}).items.find(i=>i.id==='share-order');
  assert.equal(queue.phase,'await-reservation');
  assert.equal(queue.delivered,6);
  // 仍有 4 单位可再分配
  assert.equal(s.dispatcher('order-account',{order:'share-order'}).reallocatable,4);
});

test('巡检覆盖份额事实链，重叠或越界条目能被发现',t=>{
  const w=shareWorld(t);
  const {s}=w;
  w.reserveShare('part-a','primary',0,6);
  w.issue('part-a');
  s.time(11);
  const r=w.share('primary','part-a','e1','produce',6);
  w.record(r);w.reconcile('part-a','e1','recognize-produced');
  assert.equal(s.audit('inspect').valid,true);
  // 人为篡改区间造成越界，巡检报告具体预约
  s.db().change('UPDATE share_entries SET slot_start=? WHERE reservation=?',5,'part-a');
  const checked=s.audit('inspect');
  assert.equal(checked.valid,false);
  assert.deepEqual(checked.issues.map(i=>[i.group,i.id]),[['reservations','part-a']]);
});
