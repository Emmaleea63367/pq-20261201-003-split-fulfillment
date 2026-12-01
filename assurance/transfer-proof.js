import { array,code,digest,ensure,integer,required,shape } from '../core/input.js';
import { checkStamp,checksum,stamp } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { getStation } from '../terminal/profiles.js';
import { reservation } from '../dispatch/reservations.js';
import { checkPermit, checkSharePermit, getPermit } from '../dispatch/permit.js';
import { verifyReceipt } from '../dispatch/receipts.js';
import { verifyShareReceipt } from '../dispatch/share-receipts.js';
import { accountFor,entriesOf } from '../dispatch/shares.js';
import { order } from '../dispatch/orders.js';

const proofDomain='reserve-desk/closed-assignment/v1';
const orderProofDomain='reserve-desk/order-completion/v2';

export function exportCompletion(store,actor,at,input) {
  shape(input,['reservation']);
  const row=reservation(store,input.reservation);
  const station=getStation(store,row.station);
  requireZone(actor,station.zone);
  const handled=required(store.get('SELECT * FROM receipts WHERE reservation=?',row.id),'已复核回执');
  ensure(['completed','released'].includes(row.state)&&handled.reviewed_at!==null,'STATE','尚未完成独立复核');
  const permit=getPermit(store,row.id);
  const source=required(store.get('SELECT digest FROM observations WHERE station=? AND counter=?',
    station.id,row.counter),'许可来源观测');
  const payload={
    version:1,desk:store.identity.name,station:station.id,reservation:row.id,work:row.order_id,zone:station.zone,
    state:row.state,exportedAt:at,reviewedAt:handled.reviewed_at,review:handled.review_reason,
    evidence:source.digest,permit:JSON.parse(permit.signed),receipt:JSON.parse(handled.signed),
  };
  verifyCompletionContents(payload,store.identity.public,station.public);
  return stamp(proofDomain,payload,store.keys.signing);
}

function verifyCompletionContents(p,deskKey,stationKey) {
  shape(p,['version','desk','station','reservation','zone','work','state','exportedAt','reviewedAt','review',
    'evidence','permit','receipt']);
  ensure(p.version===1,'FORMAT','完结凭证版本不支持');
  for (const field of ['desk','station','reservation','zone','work']) code(p[field],field);
  integer(p.reviewedAt,'复核结束');
  integer(p.exportedAt,'导出时间',p.reviewedAt);
  digest(p.evidence,'原观测摘要');
  const permit=checkPermit(deskKey,p.permit);
  const receipt=verifyReceipt(stationKey,p.receipt);
  ensure(p.desk===permit.desk&&p.station===permit.station&&p.reservation===permit.reservation&&
    p.work===permit.work&&p.zone===permit.zone&&p.evidence===permit.observation,'INTEGRITY','完结凭证与调度许可不一致');
  ensure(receipt.station===p.station&&receipt.reservation===p.reservation&&receipt.permit===checksum(p.permit)&&
    receipt.occurredAt>=permit.issued&&receipt.occurredAt<=p.reviewedAt&&receipt.counter>=permit.counter,
  'INTEGRITY','已复核回执与真实许可不一致');
  if (receipt.outcome==='produced') {
    ensure(receipt.boot===permit.boot&&receipt.occurredAt<permit.expires&&p.state==='completed'&&p.review==='recognize-produced',
      'INTEGRITY','已产生凭单的完结状态不符');
  } else {
    ensure(p.state==='released'&&p.review==='release-unused','INTEGRITY','未用许可的完结状态不符');
  }
  return {
    reservation:p.reservation,work:p.work,station:p.station,zone:p.zone,state:p.state,
    occurredAt:receipt.occurredAt,reviewedAt:p.reviewedAt,document:receipt.document,
  };
}

export function verifyCompletion(input) {
  shape(input,['signed','deskKey','stationKey'],['desk','station']);
  shape(input.signed,['payload','signature']);
  const payload=checkStamp(proofDomain,input.signed,input.deskKey);
  if (input.desk!==undefined) ensure(payload.desk===code(input.desk),'DENIED','调度台与预期不符');
  if (input.station!==undefined) ensure(payload.station===code(input.station),'DENIED','站点与预期不符');
  return verifyCompletionContents(payload,input.deskKey,input.stationKey);
}

// 份额工单的整单完成证据：独立复核确认最后一份后才能出具
export function exportOrderCompletion(store,actor,at,input) {
  shape(input,['order']);
  const work=order(store,input.order);
  requireZone(actor,work.zone);
  const account=accountFor(store,work,at);
  ensure(account.complete,'STATE','工单尚未全部确认交付');
  ensure(account.allSettled,'STATE','仍有预约未结清，不能出具整单完成证据');
  const rows=store.all("SELECT * FROM reservations WHERE order_id=? ORDER BY id",work.id);
  const stations=[];
  const items=[];
  let lastReviewed=0;
  for (const row of rows) {
    const station=getStation(store,row.station);
    if (!stations.some(entry=>entry.id===station.id)) {
      stations.push({id:station.id,zone:station.zone,key:station.public});
    }
    const permit=getPermit(store,row.id);
    const source=required(store.get('SELECT digest FROM observations WHERE station=? AND counter=?',
      station.id,row.counter),'许可来源观测');
    if (row.kind==='whole') {
      const handled=required(store.get('SELECT * FROM receipts WHERE reservation=?',row.id),'已复核回执');
      lastReviewed=Math.max(lastReviewed,handled.reviewed_at);
      items.push({kind:'whole',reservation:row.id,station:station.id,evidence:source.digest,
        permit:JSON.parse(permit.signed),receipt:JSON.parse(handled.signed)});
    } else {
      for (const entry of entriesOf(store,row.id)) {
        ensure(entry.reviewed_at!==null,'STATE','存在未独立复核的份额');
        lastReviewed=Math.max(lastReviewed,entry.reviewed_at);
        items.push({kind:'share',reservation:row.id,station:station.id,entry:entry.entry,
          evidence:source.digest,permit:JSON.parse(permit.signed),receipt:JSON.parse(entry.signed)});
      }
    }
  }
  const payload={
    version:2,desk:store.identity.name,work:work.id,zone:work.zone,quantity:work.quantity,
    exportedAt:at,reviewedAt:lastReviewed,stations,items,
  };
  verifyOrderCompletionContents(payload,store.identity.public);
  return stamp(orderProofDomain,payload,store.keys.signing);
}

function verifyOrderCompletionContents(p,deskKey) {
  shape(p,['version','desk','work','zone','quantity','exportedAt','reviewedAt','stations','items']);
  ensure(p.version===2,'FORMAT','整单完成凭证版本不支持');
  code(p.desk,'调度台');code(p.work,'工单');code(p.zone,'库区');
  integer(p.quantity,'工单总量',1);
  integer(p.reviewedAt,'最后复核时刻');
  integer(p.exportedAt,'导出时间',p.reviewedAt);
  const stationKeys=new Map();
  for (const station of array(p.stations,'站点清单',1,16)) {
    shape(station,['id','zone','key']);
    code(station.id,'站点');
    ensure(!stationKeys.has(station.id),'CONFLICT','站点清单重复');
    stationKeys.set(station.id,station.key);
  }
  const produced=[];
  const entryKeys=new Set();
  for (const item of array(p.items,'完成条目',1,256)) {
    shape(item,['kind','reservation','station','evidence','permit','receipt'],['entry']);
    const key=stationKeys.get(item.station);
    required(key,'站点公钥');
    digest(item.evidence,'原观测摘要');
    if (item.kind==='whole') {
      const permit=checkPermit(deskKey,item.permit);
      const receipt=verifyReceipt(key,item.receipt);
      ensure(permit.desk===p.desk&&permit.work===p.work&&permit.station===item.station&&
        permit.observation===item.evidence&&receipt.reservation===item.reservation&&
        receipt.permit===checksum(item.permit)&&receipt.outcome==='produced','INTEGRITY','整单条目事实不一致');
      produced.push({start:0,end:p.quantity,reservation:item.reservation});
    } else {
      code(item.entry,'办理条目');
      const permit=checkSharePermit(deskKey,item.permit);
      const receipt=verifyShareReceipt(key,item.receipt);
      ensure(permit.desk===p.desk&&permit.work===p.work&&permit.station===item.station&&
        permit.observation===item.evidence&&receipt.reservation===item.reservation&&
        receipt.entry===item.entry&&receipt.permit===checksum(item.permit),
      'INTEGRITY','份额条目事实不一致');
      if (receipt.outcome==='produced') {
        digest(receipt.document,'份额凭单摘要');
        produced.push({start:receipt.slotStart,end:receipt.slotStart+receipt.units,
          reservation:item.reservation,entry:item.entry,document:receipt.document});
      }
    }
    const unique=item.reservation+'/'+(item.entry??'whole');
    ensure(!entryKeys.has(unique),'CONFLICT','完成证据含重复条目');
    entryKeys.add(unique);
  }
  // 已交付区间必须恰好覆盖整单 [0,quantity)，互不重叠、无缺口
  const ranges=produced.map(range=>({start:range.start,end:range.end})).sort((a,b)=>a.start-b.start);
  let cursor=0;
  for (const range of ranges) {
    ensure(range.start===cursor,'INTEGRITY','交付份额存在缺口或重叠');
    cursor=range.end;
  }
  ensure(cursor===p.quantity,'INTEGRITY','交付总量不等于已核准工单总量');
  return {work:p.work,zone:p.zone,quantity:p.quantity,reviewedAt:p.reviewedAt,
    documents:produced.map(range=>range.document??null),stations:[...stationKeys.keys()]};
}

export function verifyOrderCompletion(input) {
  shape(input,['signed','deskKey'],['desk']);
  shape(input.signed,['payload','signature']);
  const payload=checkStamp(orderProofDomain,input.signed,input.deskKey);
  if (input.desk!==undefined) ensure(payload.desk===code(input.desk),'DENIED','调度台与预期不符');
  return verifyOrderCompletionContents(payload,input.deskKey);
}
