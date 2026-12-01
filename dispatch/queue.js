import { choice,code,integer,shape } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { stationTrust } from '../terminal/profiles.js';
import { occupied } from './reservations.js';

const phases=['closed','completed','await-inspection','needs-review','await-terminal','await-dispatch','expired','await-reservation'];

function rowsForZone(store,zone,at,after,limit,phase) {
  return store.all(`
    WITH line AS (
      SELECT o.id,o.zone,o.product,o.quantity,o.purpose,o.due,o.confirmed_at,o.closed_at,
        r.id AS reservation,r.station,r.expires,r.reason,
        CASE
          WHEN r.state='completed' THEN 'completed'
          WHEN r.state='observed' THEN 'needs-review'
          WHEN r.state='review' THEN 'needs-review'
          WHEN r.state='dispatched' AND r.expires<=? THEN 'needs-review'
          WHEN r.state='dispatched' THEN 'await-terminal'
          WHEN o.closed_at IS NOT NULL THEN 'closed'
          WHEN o.due<=? THEN 'expired'
          WHEN o.confirmed_at IS NULL THEN 'await-inspection'
          WHEN r.state='held' AND r.expires>? THEN 'await-dispatch'
          ELSE 'await-reservation'
        END AS phase
      FROM orders AS o LEFT JOIN reservations AS r ON r.order_id=o.id AND r.state<>'released'
      WHERE o.zone=? AND o.id>?
    )
    SELECT * FROM line WHERE (? IS NULL OR phase=?) ORDER BY id LIMIT ?
  `,at,at,at,zone,after,phase,phase,limit+1);
}

export function workQueue(store,actor,at,input) {
  shape(input,['zone'],['after','limit','phase']);
  const zone=code(input.zone,'库区');
  requireZone(actor,zone);
  const after=input.after===undefined?'':code(input.after,'游标');
  const limit=integer(input.limit??30,'待办数量',1,100);
  const phase=input.phase===undefined?null:choice(input.phase,phases,'待办阶段');
  const rows=rowsForZone(store,zone,at,after,limit,phase);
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
    `SELECT r.id,r.order_id,r.units,r.state,r.reason,r.expires,p.revoked_at,t.outcome,t.reviewed_at
      FROM reservations AS r LEFT JOIN permits AS p ON r.id=p.reservation
      LEFT JOIN receipts AS t ON r.id=t.reservation WHERE r.station=? AND r.id>? ORDER BY r.id LIMIT ?`,
    station.id,after,limit+1,
  );
  const items=rows.slice(0,limit).map(row=>({
    ...row,
    expired:row.expires<=at,
    occupiesCapacity:['review','dispatched','observed'].includes(row.state)||(row.state==='held'&&row.expires>at),
  }));
  return {items,next:rows.length>limit?items.at(-1).id:null};
}
