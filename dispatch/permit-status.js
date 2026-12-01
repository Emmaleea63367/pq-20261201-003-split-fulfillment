import { code, ensure, required, shape, within } from '../core/input.js';
import { checksum } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { getStation,stationTrust } from '../terminal/profiles.js';
import { order } from './orders.js';
import { reservation } from './reservations.js';
import { checkPermit,checkSharePermit } from './permit.js';

export function permitStatus(store,person,at,input) {
  shape(input,['reservation']);
  const row=reservation(store,code(input.reservation));
  const station=getStation(store,row.station);
  requireZone(person,station.zone);
  const permit=store.get('SELECT * FROM permits WHERE reservation=?',row.id);
  const work=order(store,row.order_id);
  const trust=stationTrust(store,station,at);
  const reasons=[];
  if (!permit) reasons.push('not-issued');
  const payload=permit
    ? (row.kind==='share'
      ? checkSharePermit(store.identity.public,JSON.parse(permit.signed))
      : checkPermit(store.identity.public,JSON.parse(permit.signed)))
    : null;
  if (permit) {
    ensure(payload.reservation===row.id&&payload.station===station.id&&checksum(JSON.parse(permit.signed))===permit.digest,
      'INTEGRITY','许可签名或索引不一致');
    if (permit.revoked_at!==null) reasons.push(permit.revocation_reason);
    if (!within(at,payload.issued,payload.expires)) reasons.push('outside-permit-window');
    if (payload.revision!==trust.profile.revision) reasons.push('profile-changed');
    if (trust.observation?.boot!==payload.boot) reasons.push('boot-changed');
  }
  if (row.state!=='dispatched') reasons.push('not-dispatched');
  if (!trust.trusted) reasons.push(...trust.reasons);
  if (work.closed_at!==null) reasons.push('order-closed');
  if (at>=work.due) reasons.push('order-expired');
  if (work.confirmed_by) {
    const confirm=required(store.get('SELECT disabled_at FROM operators WHERE id=?',work.confirmed_by),'复核人');
    if (confirm.disabled_at!==null) reasons.push('reviewer-disabled');
  } else reasons.push('requires-inspection');
  const receipt=store.get('SELECT outcome,reviewed_at FROM receipts WHERE reservation=?',row.id);
  return {
    id:row.id,kind:row.kind,state:row.state,eligible:reasons.length===0,reasons:[...new Set(reasons)],
    permit:permit?{digest:permit.digest,issuedAt:permit.issued_at,expires:payload.expires,counter:payload.counter,
      slotStart:row.kind==='share'?row.slot_start:null,units:row.kind==='share'?row.units:null}:null,
    resolution:receipt?{outcome:receipt.outcome,reviewedAt:receipt.reviewed_at}:null,
  };
}

export function exportValidDispatch(store,person,at,input) {
  shape(input,['reservation']);
  const current=permitStatus(store,person,at,input);
  ensure(current.eligible,'DENIED','当前许可不可重复发放');
  const row=required(store.get('SELECT signed FROM permits WHERE reservation=?',current.id),'签发许可');
  return JSON.parse(row.signed);
}
