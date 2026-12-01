import { choice,code,digest,ensure,integer,shape } from '../core/input.js';
import { checksum } from '../core/proof.js';
import { checkPermit } from './permit.js';
import { verifyReceipt } from './receipts.js';

export function documentFor(permit,at) {
  return {
    version:1,
    kind:'simulated-reserve-dispatch',
    work:permit.work,
    station:permit.station,
    product:permit.product,
    quantity:permit.quantity,
    createdAt:at,
  };
}

export function verifyDocument(document) {
  shape(document,['version','kind','work','station','product','quantity','createdAt']);
  ensure(document.version===1&&document.kind==='simulated-reserve-dispatch','FORMAT','凭单格式不正确');
  code(document.work,'工单');
  code(document.station,'站点');
  choice(document.product,['diesel-demo','gasoline-demo','blend-demo'],'模拟品类');
  integer(document.quantity,'模拟数量',1,10_000);
  integer(document.createdAt,'产生时刻');
  return document;
}

export function verifyTerminalArtifact(input) {
  shape(input,['deskKey','stationKey','permit','result'],['expectedDocument']);
  const permit=checkPermit(input.deskKey,input.permit);
  shape(input.result,['receipt','document']);
  const receipt=verifyReceipt(input.stationKey,input.result.receipt);
  ensure(receipt.station===permit.station&&receipt.reservation===permit.reservation&&
    receipt.permit===checksum(input.permit)&&receipt.counter>=permit.counter&&receipt.occurredAt>=permit.issued,
  'INTEGRITY','终端结果与实际许可不一致');
  if (receipt.outcome==='unused') {
    ensure(input.result.document===null&&input.expectedDocument===undefined,'INTEGRITY','未用证明不能包含凭单');
    return {reservation:permit.reservation,outcome:'unused',document:null};
  }
  const document=verifyDocument(input.result.document);
  const hash=checksum(document);
  ensure(receipt.document===hash&&receipt.occurredAt===document.createdAt&&
    receipt.occurredAt<permit.expires&&receipt.boot===permit.boot&&document.work===permit.work&&
    document.station===permit.station&&document.product===permit.product&&document.quantity===permit.quantity,
  'INTEGRITY','合成凭单与本次办理依据不符');
  if (input.expectedDocument!==undefined) {
    ensure(hash===digest(input.expectedDocument,'预期凭单摘要'),'INTEGRITY','凭单不是已登记结果');
  }
  return {reservation:permit.reservation,outcome:'produced',document:hash};
}

export function inspectTransferredResults(input) {
  shape(input,['deskKey','stationKey','items']);
  ensure(Array.isArray(input.items)&&input.items.length>=1&&input.items.length<=32,
    'INPUT','终端结果批次数量不合法');
  const reservations=new Set();
  const actualOrders=new Set();
  return input.items.map(item=>{
    shape(item,['permit','result']);
    const row=verifyTerminalArtifact({deskKey:input.deskKey,stationKey:input.stationKey,...item});
    const work=item.permit.payload.work;
    ensure(!reservations.has(row.reservation),'CONFLICT','结果批次含重复预约');
    ensure(row.outcome!=='produced'||!actualOrders.has(work),'CONFLICT','同工单存在多份真实凭单');
    reservations.add(row.reservation);
    if (row.outcome==='produced') actualOrders.add(work);
    return {...row,work};
  });
}
