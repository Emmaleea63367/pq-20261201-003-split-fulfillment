import { code,ensure,integer,shape } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { order } from './orders.js';

export function shareRow(store,reservation) {
  const row=store.get('SELECT * FROM reservations WHERE id=? AND kind=?',reservation,'share');
  ensure(row,'STATE','该预约不是份额预约');
  return row;
}

export function producedEntries(store,orderId) {
  return store.all(
    'SELECT * FROM share_entries WHERE reservation IN (SELECT id FROM reservations WHERE order_id=?) AND outcome=? ORDER BY slot_start,share_entries.entry',
    orderId,'produced',
  );
}

export function entriesOf(store,reservation) {
  return store.all('SELECT * FROM share_entries WHERE reservation=? ORDER BY slot_start,share_entries.entry',reservation);
}

export function overlaps(start,units,ranges) {
  const end=start+units;
  return ranges.some(range=>start<range.end&&end>range.start);
}

function mergeRanges(ranges) {
  const sorted=ranges.map(range=>({start:range.start,end:range.end})).sort((a,b)=>a.start-b.start);
  const merged=[];
  for (const range of sorted) {
    const last=merged.at(-1);
    if (last&&range.start<=last.end) last.end=Math.max(last.end,range.end);
    else merged.push({...range});
  }
  return merged;
}

function lengthOf(ranges) {
  return mergeRanges(ranges).reduce((sum,range)=>sum+range.end-range.start,0);
}

const toRange=entry=>({start:entry.slot_start,end:entry.slot_start+entry.units});

// 已实际产生凭单的绝对区间，即使预约释放也永久锁定，防止重领
export function producedRanges(store,orderId) {
  return producedEntries(store,orderId).map(toRange);
}

// 真正不可再分配的区间：
// 1) 所有已产生凭单的份额（永久锁定）
// 2) 回执尚未独立复核的份额（结果未查清，按可能已办保留）
// 3) 未结清预约中连回执都还没有的部分（仍在外面等结果）
// 4) v1 整单预约未释放时锁定整单
export function blockedRanges(store,orderId,quantity) {
  const entries=store.all(
    `SELECT e.* FROM share_entries AS e JOIN reservations AS r ON r.id=e.reservation
      WHERE r.order_id=?`,orderId,
  );
  const blocked=[];
  for (const entry of entries) {
    if (entry.outcome==='produced'||entry.reviewed_at===null) blocked.push(toRange(entry));
  }
  const reservations=store.all(
    "SELECT * FROM reservations WHERE order_id=? AND state<>'released'",orderId,
  );
  for (const row of reservations) {
    if (row.kind==='whole') {
      blocked.push({start:0,end:quantity});
      continue;
    }
    const covered=mergeRanges(entries.filter(entry=>entry.reservation===row.id).map(toRange));
    let cursor=row.slot_start;
    const end=row.slot_start+row.units;
    for (const range of covered) {
      const partStart=Math.max(range.start,cursor);
      if (partStart>cursor) blocked.push({start:cursor,end:partStart});
      cursor=Math.max(cursor,Math.min(end,range.end));
    }
    if (cursor<end) blocked.push({start:cursor,end});
  }
  return mergeRanges(blocked);
}

export function ensureRangeAvailable(store,work,start,units) {
  ensure(start>=0&&units>=1&&start+units<=work.quantity,'INPUT','份额区间超出已核准工单总量');
  ensure(!overlaps(start,units,blockedRanges(store,work.id,work.quantity)),'CONFLICT','该份额已办理、结果未查清或仍在预约中');
}

export function freeRanges(store,work) {
  const blocked=blockedRanges(store,work.id,work.quantity);
  const gaps=[];
  let cursor=0;
  for (const range of blocked) {
    if (range.start>cursor) gaps.push({start:cursor,end:range.start});
    cursor=Math.max(cursor,range.end);
  }
  if (cursor<work.quantity) gaps.push({start:cursor,end:work.quantity});
  return gaps.map(range=>({slotStart:range.start,units:range.end-range.start}));
}

export function accountFor(store,work,at) {
  const reservations=store.all(
    'SELECT * FROM reservations WHERE order_id=? ORDER BY reserved_at,id',work.id,
  );
  const entries=store.all(
    `SELECT e.* FROM share_entries AS e JOIN reservations AS r ON r.id=e.reservation
      WHERE r.order_id=? ORDER BY e.slot_start,e.entry`,work.id,
  );
  const v1Produced=reservations.some(row=>row.kind==='whole'&&row.state==='completed');
  const delivered=lengthOf([
    ...entries.filter(entry=>entry.outcome==='produced'&&entry.reviewed_at!==null).map(toRange),
    ...(v1Produced?[{start:0,end:work.quantity}]:[]),
  ]);
  const locked=lengthOf(producedRanges(store,work.id));
  const blocked=blockedRanges(store,work.id,work.quantity);
  const reallocatable=work.quantity-lengthOf(blocked);
  const awaitingReview=entries.filter(entry=>entry.reviewed_at===null).length;
  const outstandingUnits=lengthOf(blocked)-locked;
  const unresolved=awaitingReview+
    reservations.filter(row=>['dispatched','observed','review'].includes(row.state)).length;
  const complete=delivered===work.quantity;
  const allSettled=reservations.every(row=>['completed','released'].includes(row.state));
  let status='unconfirmed';
  const inFlight=!complete&&(outstandingUnits>0||entries.length>0||
    reservations.some(row=>!['completed','released'].includes(row.state)));
  if (work.confirmed_at===null) status='unconfirmed';
  else if (complete) status='completed';
  else if (inFlight) status='in-progress';
  else if (work.closed_at!==null) status='closed';
  else if (at>=work.due) status='expired';
  else status='unassigned';
  return {
    id:work.id,quantity:work.quantity,delivered,
    awaitingReview,outstandingUnits,lockedUnits:locked,reallocatable,
    unresolved,complete,allSettled,status,
    freeRanges:freeRanges(store,work),
  };
}

export function reservationReviewedWhole(store,row) {
  const entries=entriesOf(store,row.id);
  return entries.length>0&&entries.every(entry=>entry.reviewed_at!==null)&&
    lengthOf(entries.map(toRange))===row.units;
}

export function validateSlot(input) {
  return {
    slotStart:integer(input.slotStart??0,'份额起点',0,10_000),
    units:integer(input.units,'份额数量',1,10_000),
  };
}

// 经办人对同一张单查清：核准总量、已确认交付、在外面等结果的份额、真正可再分配的部分
export function orderAccount(store,person,at,input) {
  shape(input,['order']);
  const work=order(store,code(input.order,'工单'));
  requireZone(person,work.zone);
  const account=accountFor(store,work,at);
  const reservations=store.all('SELECT id,station,kind,slot_start AS slotStart,units,state,reason,expires FROM reservations WHERE order_id=? ORDER BY reserved_at,id',work.id);
  return {
    order:work.id,zone:work.zone,product:work.product,purpose:work.purpose,due:work.due,
    confirmedAt:work.confirmed_at,closedAt:work.closed_at,
    approved:work.quantity,
    delivered:account.delivered,
    outstandingUnits:account.outstandingUnits,
    lockedUnits:account.lockedUnits,
    awaitingReview:account.awaitingReview,
    reallocatable:account.reallocatable,
    freeRanges:account.freeRanges,
    status:account.status,unresolved:account.unresolved,
    reservations};
}
