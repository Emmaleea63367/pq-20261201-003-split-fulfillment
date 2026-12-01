import { choice,code,integer,shape } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { stationTrust } from '../terminal/profiles.js';
import { occupied } from './reservations.js';
import { accountFor } from './shares.js';

const phases=['closed','completed','await-inspection','needs-review','await-terminal','await-dispatch','expired','await-reservation'];

function rowsForZone(store,zone,at,after,limit,phase) {
  const orders=store.all(`
    WITH line AS (
      SELECT o.*,
        (SELECT COUNT(*) FROM reservations AS r
          WHERE r.order_id=o.id AND r.state IN ('observed','review')) AS review_count,
        (SELECT COUNT(*) FROM reservations AS r
          WHERE r.order_id=o.id AND r.state='dispatched' AND r.expires<=?) AS expired_dispatched,
        (SELECT COUNT(*) FROM reservations AS r
          WHERE r.order_id=o.id AND r.state='dispatched' AND r.expires>?) AS live_dispatched,
        (SELECT COUNT(*) FROM reservations AS r
          WHERE r.order_id=o.id AND r.state='held' AND r.expires>?) AS live_held,
        (SELECT COUNT(*) FROM reservations AS r
          WHERE r.order_id=o.id AND r.state<>'released') AS open_count,
        (SELECT COUNT(*) FROM reservations AS r WHERE r.order_id=o.id AND r.state='completed') AS completed_count,
        (SELECT COUNT(*) FROM reservations AS r WHERE r.order_id=o.id) AS reservation_count
      FROM orders AS o WHERE o.zone=? AND o.id>?
    )
    SELECT * FROM line ORDER BY id LIMIT ?
  `,at,at,at,zone,after,limit+1);
  const rows=[];
  for (const work of orders) {
    const account=accountFor(store,work,at);
    let derived;
    if (account.complete) derived='completed';
    else if (work.closed_at!==null) derived='closed';
    else if (work.due<=at) derived='expired';
    else if (work.confirmed_at===null) derived='await-inspection';
    else if (work.review_count>0||work.expired_dispatched>0) derived='needs-review';
    else if (work.live_dispatched>0) derived='await-terminal';
    else if (work.live_held>0) derived='await-dispatch';
    else derived='await-reservation';
    rows.push({id:work.id,zone:work.zone,product:work.product,quantity:work.quantity,purpose:work.purpose,
      due:work.due,confirmed_at:work.confirmed_at,closed_at:work.closed_at,phase:derived,
      reservations:work.reservation_count,openReservations:work.open_count,
      delivered:account.delivered,reallocatable:account.reallocatable});
  }
  return phase===null?rows:rows.filter(row=>row.phase===phase);
}

export function workQueue(store,actor,at,input) {
  shape(input,['zone'],['after','limit','phase']);
  const zone=code(input.zone,'库区');
  requireZone(actor,zone);
  const after=input.after===undefined?'':code(input.after,'游标');
  const limit=integer(input.limit??30,'待办数量',1,100);
  const phase=input.phase===undefined?null:choice(input.phase,phases,'待办阶段');
  // 先取游标之后该区允许的最大工单窗口，再按阶段过滤，避免过滤后分页漏项
  const rows=rowsForZone(store,zone,at,after,400,phase);
  const items=rows.slice(0,limit);
  return {items,next:rows.length>limit?items.at(-1).id:null};
}

function zoneStation(store,row,at) {
  const reservations=store.get(`
    SELECT COUNT(CASE WHEN state='held' AND expires>? THEN 1 END) AS held,
      COUNT(CASE WHEN state='dispatched' THEN 1 END) AS dispatched,
      COUNT(CASE WHEN state='review' OR (state='dispatched' AND expires<=?) THEN 1 END) AS review,
      COUNT(CASE WHEN state='observed' THEN 1 END) AS observed
    FROM reservations WHERE station=?`,at,at,row.id);
  const trust=stationTrust(store,row,at);
  const inUse=occupied(store,row.id,at);
  return {id:row.id,capacity:row.capacity,inUse,eligibleCapacity:trust.trusted?row.capacity-inUse:0,
    trusted:trust.trusted,reasons:trust.reasons,...reservations};
}

export function zoneCapacity(store,actor,at,input) {
  shape(input,['zone']);
  const zone=code(input.zone,'库区');
  requireZone(actor,zone);
  const stations=store.all('SELECT * FROM stations WHERE zone=? ORDER BY id',zone)
    .map(row=>zoneStation(store,row,at));
  return {
    zone,stations,
    total:stations.reduce((sum,row)=>sum+row.capacity,0),
    occupied:stations.reduce((sum,row)=>sum+row.inUse,0),
    eligibleCapacity:stations.reduce((sum,row)=>sum+row.eligibleCapacity,0),
  };
}

export function stationAssignments(store,actor,at,input) {
  shape(input,['station'],['after','limit']);
  const station=store.get('SELECT * FROM stations WHERE id=?',code(input.station));
  if (!station) return {items:[],next:null};
  requireZone(actor,station.zone);
  const after=input.after===undefined?'':code(input.after);
  const limit=integer(input.limit??30,'预约数量',1,100);
  const rows=store.all(
    `SELECT r.id,r.order_id,r.kind,r.slot_start AS slotStart,r.units,r.state,r.reason,r.expires,
      p.revoked_at,t.outcome,t.reviewed_at
      FROM reservations AS r LEFT JOIN permits AS p ON p.reservation=r.id
      LEFT JOIN receipts AS t ON t.reservation=r.id WHERE r.station=? AND r.id>? ORDER BY r.id LIMIT ?`,
    station.id,after,limit+1,
  );
  const items=rows.slice(0,limit).map(row=>({
    ...row,
    expired:row.expires<=at,
    occupiesCapacity:['review','dispatched','observed'].includes(row.state)||(row.state==='held'&&row.expires>at),
  }));
  return {items,next:rows.length>limit?items.at(-1).id:null};
}
