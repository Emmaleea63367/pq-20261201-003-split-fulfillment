import { code,digest,ensure,integer,required,shape } from '../core/input.js';
import { checkStamp,checksum,stamp } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { getStation } from '../terminal/profiles.js';
import { reservation } from '../dispatch/reservations.js';
import { checkPermit, getPermit } from '../dispatch/permit.js';
import { verifyReceipt } from '../dispatch/receipts.js';

const proofDomain='reserve-desk/closed-assignment/v1';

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
