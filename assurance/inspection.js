import { canonical, code, ensure, integer, required, shape } from '../core/input.js';
import { checksum } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { getStation, latestObservation, publicTrust, stationTrust } from '../terminal/profiles.js';
import { verifyObservation } from '../terminal/evidence.js';
import { reservation, occupied } from '../dispatch/reservations.js';
import { checkPermit,checkSharePermit } from '../dispatch/permit.js';
import { verifyReceipt } from '../dispatch/receipts.js';
import { verifyShareReceipt } from '../dispatch/share-receipts.js';
import { entriesOf } from '../dispatch/shares.js';
import { verifyJournal } from './journal.js';

export function stationReport(store,person,at,input) {
  shape(input,['station']);
  const station=getStation(store,input.station);
  requireZone(person,station.zone);
  const trust=stationTrust(store,station,at);
  const used=occupied(store,station.id,at);
  const incidents=store.all(
    'SELECT id,reason,marker,opened_at,cleared_at,cleared_counter FROM isolations WHERE station=? ORDER BY opened_at DESC,id LIMIT 25',
    station.id,
  );
  return {...publicTrust(station,trust),allocated:used,remaining:station.capacity-used,incidents};
}

export function cases(store,person,at,input) {
  shape(input,['zone'],['after','limit']);
  const zone=code(input.zone,'库区');
  requireZone(person,zone);
  const after=input.after===undefined?'':code(input.after,'游标');
  const limit=integer(input.limit??25,'数量',1,100);
  const rows=store.all(
    `SELECT r.id,r.order_id,r.station,r.units,r.expires,r.state,r.reason,t.outcome,t.occurred_at,t.reviewed_at
      FROM reservations AS r JOIN orders AS o ON o.id=r.order_id
      LEFT JOIN receipts AS t ON t.reservation=r.id WHERE o.zone=? AND r.id>? AND
        (r.state IN ('review','observed') OR (r.state='dispatched' AND r.expires<=?))
      ORDER BY r.id LIMIT ?`,zone,after,at,limit+1,
  );
  const items=rows.slice(0,limit).map(row=>({
    ...row,
    nextAction:row.outcome===null?'request-terminal-result':row.outcome==='unused'?'review-unused':'review-produced',
  }));
  return {items,next:rows.length>limit?items.at(-1).id:null};
}

export function traceReservation(store,person,_at,input) {
  shape(input,['reservation']);
  const row=reservation(store,input.reservation);
  const station=getStation(store,row.station);
  requireZone(person,station.zone);
  const permit=store.get(
    'SELECT digest,issued_at,revoked_at,revocation_reason FROM permits WHERE reservation=?',row.id,
  );
  const receipt=store.get(
    'SELECT station_counter,outcome,digest,occurred_at,received_at,reviewed_at,review_reason FROM receipts WHERE reservation=?',
    row.id,
  );
  const current=latestObservation(store,station.id);
  const shareEntries=row.kind==='share'?entriesOf(store,row.id).map(entry=>({
    entry:entry.entry,outcome:entry.outcome,slotStart:entry.slot_start,units:entry.units,
    occurredAt:entry.occurred_at,receivedAt:entry.received_at,reviewedAt:entry.reviewed_at,
    review:entry.review_reason,digest:entry.digest,
  })):[];
  return {reservation:row,permit:permit??null,receipt:receipt??null,shareEntries,
    currentCounter:current?.counter??null};
}

function observationCheck(store,row) {
  const station=getStation(store,row.station);
  const signed=JSON.parse(row.signed);
  const evidence=verifyObservation(station.public,signed);
  ensure(evidence.station===station.id&&evidence.counter===row.counter&&evidence.boot===row.boot&&
    evidence.image===row.image&&evidence.sensedAt===row.sensed_at&&row.received_at>=row.sensed_at&&
    canonical(evidence.features)===row.features&&row.digest===checksum(signed),
  'INTEGRITY','观测索引与签名事实不符');
}

function shareCheck(store,row) {
  const permit=store.get('SELECT * FROM permits WHERE reservation=?',row.id);
  required(permit,'份额许可');
  const signed=JSON.parse(permit.signed);
  const p=checkSharePermit(store.identity.public,signed);
  const source=required(store.get('SELECT * FROM observations WHERE station=? AND counter=?',row.station,row.counter),'原始证据');
  const work=required(store.get('SELECT * FROM orders WHERE id=?',row.order_id),'工单');
  ensure(permit.digest===checksum(signed)&&p.issued===permit.issued_at&&p.reservation===row.id&&
    p.work===row.order_id&&p.station===row.station&&p.counter===row.counter&&p.profile===row.profile&&
    p.revision===row.profile_revision&&p.observation===source.digest&&p.slotStart===row.slot_start&&
    p.units===row.units&&p.product===work.product&&p.zone===work.zone&&p.purpose===work.purpose,
  'INTEGRITY','份额许可未对应原始工单和站点证据');
  const station=getStation(store,row.station);
  const entries=entriesOf(store,row.id);
  const seen=new Set();
  let cursor=row.slot_start;
  for (const entry of entries) {
    const r=verifyShareReceipt(station.public,JSON.parse(entry.signed));
    ensure(!seen.has(entry.entry),'INTEGRITY','份额条目重复');
    seen.add(entry.entry);
    ensure(entry.digest===checksum(JSON.parse(entry.signed))&&r.permit===permit.digest&&
      r.reservation===row.id&&r.station===row.station&&r.entry===entry.entry&&
      r.occurredAt===entry.occurred_at&&r.counter===entry.station_counter&&
      r.outcome===entry.outcome&&r.slotStart===entry.slot_start&&r.units===entry.units&&
      entry.received_at>=entry.occurred_at,'INTEGRITY','份额回执未对应实际签发');
    ensure(r.slotStart>=row.slot_start&&r.slotStart+r.units<=row.slot_start+row.units,
      'INTEGRITY','份额条目超出许可区间');
    if (r.outcome==='produced') ensure(r.occurredAt<p.expires&&r.boot===p.boot,'INTEGRITY','份额凭单失效后产生');
    if (entry.reviewed_at!==null) {
      const wanted=r.outcome==='produced'?'recognize-produced':'release-unused';
      ensure(entry.review_reason===wanted&&entry.reviewed_at>=entry.received_at,'INTEGRITY','份额复核决定与结果不符');
    }
    cursor=Math.max(cursor,r.slotStart+r.units);
  }
  // 同预约内份额互不重叠
  const ranges=entries.map(entry=>({start:entry.slot_start,end:entry.slot_start+entry.units}))
    .sort((a,b)=>a.start-b.start);
  for (let i=1;i<ranges.length;i++) ensure(ranges[i].start>=ranges[i-1].end,'INTEGRITY','份额条目区间重叠');
  if (row.state==='completed'||row.state==='released') {
    ensure(cursor===row.slot_start+row.units&&entries.length>0&&entries.every(entry=>entry.reviewed_at!==null),
      'INTEGRITY','终局预约未覆盖或未复核全部份额');
    if (row.state==='completed') ensure(entries.every(entry=>entry.outcome==='produced'),'INTEGRITY','完成预约含未用份额');
  } else {
    ensure(['held','dispatched','observed','review'].includes(row.state),'INTEGRITY','未知预约状态');
  }
}

function reservationCheck(store,row) {
  if (row.kind==='share') return shareCheck(store,row);
  const permit=store.get('SELECT * FROM permits WHERE reservation=?',row.id);
  const receipt=store.get('SELECT * FROM receipts WHERE reservation=?',row.id);
  if (!permit) {
    ensure(!receipt&&['held','released'].includes(row.state),'INTEGRITY','状态缺少许可或后置回执');
    return;
  }
  const signed=JSON.parse(permit.signed);
  const p=checkPermit(store.identity.public,signed);
  const source=required(store.get('SELECT * FROM observations WHERE station=? AND counter=?',row.station,row.counter),'原始证据');
  const work=required(store.get('SELECT * FROM orders WHERE id=?',row.order_id),'工单');
  ensure(permit.digest===checksum(signed)&&p.issued===permit.issued_at&&p.reservation===row.id&&
    p.work===row.order_id&&p.station===row.station&&p.counter===row.counter&&p.profile===row.profile&&
    p.revision===row.profile_revision&&p.observation===source.digest&&p.quantity===work.quantity&&p.quantity===row.units&&
    p.product===work.product&&p.zone===work.zone&&p.purpose===work.purpose,
  'INTEGRITY','许可未对应原始工单和站点证据');
  if (!receipt) {
    ensure(['dispatched','review'].includes(row.state),'INTEGRITY','结果状态缺少独立回执');
    return;
  }
  const station=getStation(store,row.station);
  const proof=JSON.parse(receipt.signed);
  const r=verifyReceipt(station.public,proof);
  ensure(receipt.digest===checksum(proof)&&r.permit===permit.digest&&r.reservation===row.id&&
    r.station===row.station&&r.occurredAt===receipt.occurred_at&&r.counter===receipt.station_counter&&
    r.outcome===receipt.outcome&&receipt.received_at>=receipt.occurred_at,
  'INTEGRITY','回执未对应实际签发');
  if (receipt.reviewed_at!==null) {
    const produced=r.outcome==='produced';
    ensure(receipt.reviewed_at>=receipt.received_at&&row.state===(produced?'completed':'released')&&
      receipt.review_reason===(produced?'recognize-produced':'release-unused'),
    'INTEGRITY','复核决定与实际出件不符');
  } else {
    ensure(['observed','review'].includes(row.state),'INTEGRITY','未复核结果状态不符');
  }
}

export function inspect(store,person,at,input) {
  shape(input,[],['limit']);
  ensure(person.zone===null,'DENIED','全库巡检需要跨区域审计资格');
  const limit=integer(input.limit??1000,'巡检上限',1,10000);
  const audits=[
    {name:'observations',rows:store.all('SELECT * FROM observations ORDER BY station,counter LIMIT ?',limit+1),
      check:observationCheck,id:row=>row.station+'/'+row.counter},
    {name:'reservations',rows:store.all('SELECT * FROM reservations ORDER BY id LIMIT ?',limit+1),
      check:reservationCheck,id:row=>row.id},
  ];
  const issues=[];
  const checked={};
  for (const {name,rows,check,id} of audits) {
    const entries=rows.slice(0,limit);
    checked[name]=entries.length;
    for (const entry of entries) {
      try {
        check(store,entry);
      } catch(error) {
        if (issues.length<100) issues.push({group:name,id:id(entry),code:error.code??'INTEGRITY'});
      }
    }
  }
  for (const station of store.all('SELECT id,capacity FROM stations ORDER BY id')) {
    if (occupied(store,station.id,at)>station.capacity&&issues.length<100) {
      issues.push({group:'stations',id:station.id,code:'CAPACITY'});
    }
  }
  const journal=verifyJournal(store);
  const database=store.check();
  const complete=audits.every(group=>group.rows.length<=limit);
  return {complete,journal,database,checked,issues,
    valid:complete&&journal.valid&&database.quick==='ok'&&!database.brokenLinks&&!issues.length};
}
