import { canonical,choice,code,digest,ensure,integer,required,shape } from '../core/input.js';
import { checkStamp,checksum } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { getStation } from '../terminal/profiles.js';
import { order } from './orders.js';
import { reservation,transition } from './reservations.js';
import { checkSharePermit,getPermit } from './permit.js';
import { entriesOf,reservationReviewedWhole,shareRow } from './shares.js';

export const shareReceiptDomain='reserve-station/share-receipt/v1';

export function verifyShareReceipt(key,signed) {
  shape(signed,['payload','signature']);
  const value=checkStamp(shareReceiptDomain,signed,key);
  shape(value,['version','station','reservation','entry','permit','boot','counter','slotStart','units',
    'occurredAt','outcome','document']);
  ensure(value.version===2,'FORMAT','份额回执版本不支持');
  code(value.station,'站点');
  code(value.reservation,'预约');
  code(value.entry,'办理条目');
  digest(value.permit,'许可摘要');
  code(value.boot,'启动代');
  integer(value.counter,'取证序号',1);
  integer(value.slotStart,'份额起点',0);
  integer(value.units,'份额数量',1);
  integer(value.occurredAt,'执行时间');
  choice(value.outcome,['produced','unused'],'终端结果');
  if (value.outcome==='produced') digest(value.document,'合成凭单摘要');
  else ensure(value.document===null,'INPUT','未用回执不能指向凭单');
  return value;
}

function loadedPermit(store,row) {
  const stored=getPermit(store,row.id);
  return {stored,permit:checkSharePermit(store.identity.public,JSON.parse(stored.signed))};
}

export function recordShareEntry(store,actor,at,signed) {
  shape(signed,['payload','signature']);
  const row=shareRow(store,signed.payload?.reservation);
  const station=getStation(store,row.station);
  requireZone(actor,station.zone);
  const actual=verifyShareReceipt(station.public,signed);
  const {stored,permit}=loadedPermit(store,row);
  ensure(actual.station===row.station&&actual.permit===stored.digest,'DENIED','回执和签发许可不匹配');
  ensure(actual.reservation===row.id&&actual.entry===code(actual.entry,'办理条目'),'INTEGRITY','回执条目不符');
  ensure(actual.slotStart>=row.slot_start&&actual.slotStart+actual.units<=row.slot_start+row.units,
    'INTEGRITY','办理份额超出许可区间');
  const prior=store.get('SELECT * FROM share_entries WHERE reservation=? AND share_entries.entry=?',row.id,actual.entry);
  const hash=checksum(signed);
  if (prior) {
    ensure(prior.digest===hash,'CONFLICT','该办理条目已登记另一实际结果');
    return {id:row.id,entry:actual.entry,state:row.state,replay:true};
  }
  ensure(['dispatched','review','observed'].includes(row.state),'STATE','预约当前不接受新回执');
  ensure(actual.occurredAt>=permit.issued&&actual.occurredAt<=at,'TIME','回执时间不适用');
  ensure(actual.counter>=permit.counter,'STALE','回执取证序号早于许可');
  const observed=required(store.get('SELECT * FROM observations WHERE station=? AND counter=?',
    row.station,actual.counter),'回执关联的终端证据');
  ensure(observed.boot===actual.boot&&observed.sensed_at<=actual.occurredAt,'INTEGRITY','回执启动来源不符');
  if (actual.outcome==='produced') {
    ensure(actual.occurredAt<permit.expires&&actual.boot===permit.boot,
      'STALE','凭单不是许可启动代在有效期内产生的结果');
  } else {
    ensure(stored.revoked_at!==null||at>=permit.expires,
      'STATE','仍可能执行的许可不能据未用回执封存');
    const invalidFrom=Math.min(permit.expires,stored.revoked_at??permit.expires);
    ensure(actual.occurredAt>=invalidFrom,'TIME','未用封存早于许可失效');
  }
  // 同预约内区间互不重叠；已登记的任何条目都不能被再次领取
  for (const entry of entriesOf(store,row.id)) {
    const clash=actual.slotStart<entry.slot_start+entry.units&&entry.slot_start<actual.slotStart+actual.units;
    ensure(!clash,'CONFLICT','该份额已有另一笔办理，不能重复生成凭单');
  }
  const late=stored.revoked_at!==null||at>=permit.expires;
  store.change(`INSERT INTO share_entries(reservation,entry,station,station_counter,slot_start,units,outcome,
    digest,signed,occurred_at,received_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    row.id,actual.entry,row.station,actual.counter,actual.slotStart,actual.units,actual.outcome,
    hash,canonical(signed),actual.occurredAt,at);
  // 确认一笔不代表剩余份额作废：未覆盖前预约始终保持可继续办理/待核
  const next=actual.outcome==='produced'&&!late?'observed':'review';
  transition(store,actor,at,row,next,late?'late-terminal-result':'terminal-result');
  event(store,actor,at,'record-share-entry',row.id,{entry:actual.entry,outcome:actual.outcome,
    slotStart:actual.slotStart,units:actual.units,receiptDigest:hash});
  return {id:row.id,entry:actual.entry,state:reservation(store,row.id).state,replay:false};
}

export function reconcileShareEntry(store,person,at,input) {
  shape(input,['reservation','entry','decision']);
  const row=shareRow(store,input.reservation);
  requireZone(person,getStation(store,row.station).zone);
  const entry=required(store.get('SELECT * FROM share_entries WHERE reservation=? AND share_entries.entry=?',
    row.id,code(input.entry,'办理条目')),'办理回执');
  ensure(entry.reviewed_at===null,'STATE','该笔回执已复核');
  const work=order(store,row.order_id);
  const requester=required(store.get('SELECT organization FROM operators WHERE id=?',work.opened_by),'开单人');
  ensure(requester.organization!==person.organization,'DENIED','结果须由独立组织复核');
  const wanted=entry.outcome==='unused'?'release-unused':'recognize-produced';
  ensure(choice(input.decision,['release-unused','recognize-produced'],'复核决定')===wanted,
    'CONFLICT','复核决定与终端实际结果不符');
  const permit=getPermit(store,row.id);
  if (entry.outcome==='produced'&&permit.revoked_at!==null) {
    ensure(entry.occurred_at<=permit.revoked_at,'CONFLICT','失效后生成的结果不能追认');
  }
  store.change('UPDATE share_entries SET reviewed_by=?,review_reason=?,reviewed_at=? WHERE reservation=? AND share_entries.entry=?',
    person.id,wanted,at,row.id,entry.entry);
  const fresh=reservation(store,row.id);
  let state=fresh.state;
  if (reservationReviewedWhole(store,fresh)) {
    const allProduced=entriesOf(store,fresh.id).every(item=>item.outcome==='produced');
    state=allProduced?'completed':'released';
    if (state!==fresh.state) transition(store,person,at,fresh,state,wanted);
    else event(store,person,at,'reconcile-share-entry',fresh.id,{entry:entry.entry,decision:wanted});
  } else {
    event(store,person,at,'reconcile-share-entry',fresh.id,{entry:entry.entry,decision:wanted});
  }
  return {id:fresh.id,entry:entry.entry,state,decision:wanted};
}
