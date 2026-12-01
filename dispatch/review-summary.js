import { code, ensure, required, shape } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { checkPermit } from './permit.js';
import { verifyReceipt } from './receipts.js';
import { stationTrust } from '../terminal/profiles.js';

export function explainReconciliation(store,actor,at,input) {
  shape(input,['order']);
  const work=required(store.get('SELECT * FROM orders WHERE id=?',code(input.order,'工单')),'工单');
  requireZone(actor,work.zone);
  const attempts=store.all(`
    SELECT r.*,p.signed AS permit,p.digest AS permit_digest,p.revoked_at,p.revocation_reason,
      t.signed AS receipt,t.digest AS receipt_digest,t.received_at,t.reviewed_at,t.review_reason,
      t.reviewed_by,s.public AS station_public
    FROM reservations AS r JOIN stations AS s ON s.id=r.station
      LEFT JOIN permits AS p ON p.reservation=r.id
      LEFT JOIN receipts AS t ON t.reservation=r.id
    WHERE r.order_id=? ORDER BY r.reserved_at,r.id
  `,work.id);
  const outcomes=attempts.map(row=>{
    const permit=row.permit?checkPermit(store.identity.public,JSON.parse(row.permit)):null;
    const receipt=row.receipt?verifyReceipt(row.station_public,JSON.parse(row.receipt)):null;
    ensure(!receipt||(permit&&receipt.permit===row.permit_digest&&receipt.reservation===row.id),
      'INTEGRITY','历史回执与预约不符');
    let result='not-issued';
    if (permit) result=receipt?.outcome??'unknown';
    const held=row.state==='held'&&at<row.expires;
    const followUp=row.state==='review'||row.state==='observed'||(row.state==='dispatched'&&row.expires<=at);
    return {
      reservation:row.id,station:row.station,state:row.state,result,held,followUp,
      issuedAt:permit?.issued??null,expires:row.expires,revokedAt:row.revoked_at??null,
      occurredAt:receipt?.occurredAt??null,receivedAt:row.received_at??null,
      reviewedAt:row.reviewed_at??null,review:row.review_reason??null,reviewedBy:row.reviewed_by??null,
    };
  });
  const active=attempts.find(row=>row.state!=='released'&&!(row.state==='held'&&row.expires<=at));
  const counted=outcomes.filter(row=>row.state==='completed').length;
  const pending=active&&['dispatched','observed','review'].includes(active.state);
  const status=counted?'completed':pending?'in-progress':work.closed_at!==null?'closed':
    at>=work.due?'expired':active?'in-progress':work.confirmed_at===null?'unconfirmed':'unassigned';
  const mayReallocate=status==='unassigned';
  const unresolved=outcomes.filter(row=>row.followUp||row.result==='unknown'&&row.state==='dispatched');
  return {id:work.id,zone:work.zone,status,mayReallocate,unresolved:unresolved.length,outcomes};
}

export function zoneAssurance(store,actor,at,input) {
  shape(input,['zone']);
  const zone=code(input.zone);
  requireZone(actor,zone);
  const rows=store.all('SELECT * FROM stations WHERE zone=? ORDER BY id',zone);
  const available=[];
  const withheld=[];
  for (const station of rows) {
    const current=stationTrust(store,station,at);
    const pending=store.get(
      "SELECT COUNT(*) AS total FROM reservations WHERE station=? AND state IN ('dispatched','observed','review')",
      station.id,
    ).total;
    const summary={station:station.id,pending,reasons:current.reasons,profileRevision:current.profile.revision,
      lastEvidence:current.observation?.sensed_at??null};
    (current.trusted?available:withheld).push(summary);
  }
  return {zone,available,withheld};
}
