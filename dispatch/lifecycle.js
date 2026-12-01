import { code, ensure, shape } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { getStation } from '../terminal/profiles.js';
import { order } from './orders.js';
import { reservation, transition } from './reservations.js';
import { currentPermit, getPermit } from './permit.js';

export function revokeOne(store,person,at,row,why) {
  if (row.state==='held') {
    transition(store,person,at,row,'released',why);
    return 'released';
  }
  if (row.state==='dispatched'||row.state==='observed') {
    store.change('UPDATE permits SET revoked_at=?,revocation_reason=? WHERE reservation=? AND revoked_at IS NULL',
      at,why,row.id);
    transition(store,person,at,row,'review',why);
    return 'review';
  }
  return row.state;
}

export function closeOrder(store,person,at,input) {
  shape(input,['order']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  ensure(work.closed_at===null,'STATE','工单已经关闭');
  const active=store.get("SELECT * FROM reservations WHERE order_id=? AND state<>'released'",work.id);
  const result=active?revokeOne(store,person,at,active,'order-closed'):null;
  store.change('UPDATE orders SET closed_at=? WHERE id=?',at,work.id);
  event(store,person,at,'close-order',work.id,{reservation:active?.id??null,state:result});
  return {id:work.id,closedAt:at,reservation:active?.id??null,state:result};
}

export function sweep(store,person,at,input) {
  shape(input,['zone']);
  code(input.zone,'库区');
  requireZone(person,input.zone);
  const rows=store.all(
    `SELECT r.* FROM reservations AS r JOIN orders AS o ON r.order_id=o.id
      WHERE o.zone=? AND r.expires<=? AND r.state IN ('held','dispatched','observed') ORDER BY r.id`,
    input.zone,at,
  );
  const affected=[];
  for (const row of rows) {
    if (row.state==='observed') {
      transition(store,person,at,row,'review','approval-window-ended');
      affected.push({id:row.id,state:'review'});
    } else {
      affected.push({id:row.id,state:revokeOne(store,person,at,row,'appointment-expired')});
    }
  }
  event(store,person,at,'sweep',input.zone,{count:rows.length});
  return affected;
}

export function runAtTerminal(store,person,at,terminal,input) {
  shape(input,['reservation','action']);
  ensure(['produce','confirm-unused','recover'].includes(input.action),'INPUT','模拟终端动作不支持');
  const row=reservation(store,input.reservation);
  const station=getStation(store,row.station);
  requireZone(person,station.zone);
  ensure(terminal.identity.station===station.id&&terminal.identity.public===station.public,
    'DENIED','模拟终端与登记身份不同');
  const earlier=terminal.result(row.id);
  if (input.action==='recover') {
    ensure(earlier,'MISSING','终端尚无可恢复回执');
    return earlier;
  }
  if (earlier) return earlier;
  if (input.action==='confirm-unused') {
    const permit=getPermit(store,row.id);
    const signed=JSON.parse(permit.signed);
    ensure(permit.revoked_at!==null||at>=signed.payload.expires,'STATE','有效许可不能提前声明未用');
    return terminal.process(signed,at,{unused:true});
  }
  const {signed}=currentPermit(store,row.id,at);
  return terminal.process(signed,at);
}
