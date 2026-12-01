import { canonical,choice,code,digest,ensure,integer,required,shape } from '../core/input.js';
import { checkStamp,checksum } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { getStation } from '../terminal/profiles.js';
import { reservation,transition } from './reservations.js';
import { checkPermit,getPermit } from './permit.js';
import { order } from './orders.js';

export const receiptDomain='reserve-station/receipt/v1';

export function verifyReceipt(key,signed) {
  shape(signed,['payload','signature']);
  const value=checkStamp(receiptDomain,signed,key);
  shape(value,['station','reservation','permit','boot','counter','occurredAt','outcome','document']);
  code(value.station,'站点');
  code(value.reservation,'预约');
  digest(value.permit,'许可摘要');
  code(value.boot,'启动代');
  integer(value.counter,'取证序号',1);
  integer(value.occurredAt,'执行时间');
  choice(value.outcome,['produced','unused'],'终端结果');
  if (value.outcome==='produced') digest(value.document,'合成凭单摘要');
  else ensure(value.document===null,'INPUT','未用回执不能指向凭单');
  return value;
}

export function recordReceipt(store,actor,at,signed) {
  shape(signed,['payload','signature']);
  const row=reservation(store,signed.payload?.reservation);
  const station=getStation(store,row.station);
  requireZone(actor,station.zone);
  const actual=verifyReceipt(station.public,signed);
  const stored=getPermit(store,row.id);
  const permit=checkPermit(store.identity.public,JSON.parse(stored.signed));
  ensure(actual.station===row.station&&actual.permit===stored.digest,'DENIED','回执和签发许可不匹配');
  const prior=store.get('SELECT * FROM receipts WHERE reservation=?',row.id);
  const digest=checksum(signed);
  if (prior) {
    ensure(prior.digest===digest,'CONFLICT','该预约已登记另一实际结果');
    return {id:row.id,state:row.state,replay:true};
  }
  ensure(['dispatched','review'].includes(row.state),'STATE','预约当前不接受新回执');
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
      'STATE','仍可能执行的许可不能据未用回执释放');
    const invalidFrom=Math.min(permit.expires,stored.revoked_at??permit.expires);
    ensure(actual.occurredAt>=invalidFrom,
      'TIME','未用证明早于许可失效');
  }
  const late=stored.revoked_at!==null||at>=permit.expires;
  store.change(`INSERT INTO receipts(reservation,station,station_counter,outcome,digest,signed,occurred_at,received_at)
    VALUES (?,?,?,?,?,?,?,?)`,row.id,row.station,actual.counter,actual.outcome,digest,canonical(signed),actual.occurredAt,at);
  transition(store,actor,at,row,late||actual.outcome==='unused'?'review':'observed',
    late?'late-terminal-result':'terminal-result');
  event(store,actor,at,'record-receipt',row.id,{outcome:actual.outcome,digest,occurredAt:actual.occurredAt});
  return {id:row.id,state:reservation(store,row.id).state,replay:false};
}

export function reconcileReceipt(store,person,at,input) {
  shape(input,['reservation','decision']);
  const row=reservation(store,input.reservation);
  requireZone(person,getStation(store,row.station).zone);
  ensure(['observed','review'].includes(row.state),'STATE','预约不在复核阶段');
  const receipt=required(store.get('SELECT * FROM receipts WHERE reservation=?',row.id),'实际回执');
  ensure(receipt.reviewed_at===null,'STATE','回执已复核');
  const work=order(store,row.order_id);
  const requester=required(store.get('SELECT organization FROM operators WHERE id=?',work.opened_by),'开单人');
  ensure(requester.organization!==person.organization,'DENIED','结果须由独立组织复核');
  const wanted=receipt.outcome==='unused'?'release-unused':'recognize-produced';
  ensure(choice(input.decision,['release-unused','recognize-produced'],'复核决定')===wanted,
    'CONFLICT','复核决定与终端实际结果不符');
  const permit=getPermit(store,row.id);
  if (receipt.outcome==='produced'&&permit.revoked_at!==null) {
    ensure(receipt.occurred_at<=permit.revoked_at,'CONFLICT','失效后生成的结果不能追认');
  }
  store.change('UPDATE receipts SET reviewed_by=?,review_reason=?,reviewed_at=? WHERE reservation=?',
    person.id,wanted,at,row.id);
  transition(store,person,at,row,wanted==='release-unused'?'released':'completed',wanted);
  return {id:row.id,state:reservation(store,row.id).state,decision:wanted};
}
