import { code, ensure, integer, required, shape } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { getStation, publicTrust, stationTrust } from '../terminal/profiles.js';
import { availableOrder } from './orders.js';

export const activeStates=['held','dispatched','observed','review','completed'];

export function reservation(store,id) {
  return required(store.get('SELECT * FROM reservations WHERE id=?',code(id,'预约')),'预约');
}

export function occupied(store,station,at) {
  const row=store.get(
    `SELECT COALESCE(SUM(units),0) AS total FROM reservations WHERE station=?
     AND ((state='held' AND expires>?) OR state IN ('dispatched','observed','review'))`,station,at,
  );
  return row.total;
}

export function transition(store,person,at,row,state,why) {
  const result=store.change(
    'UPDATE reservations SET state=?,reason=?,changed_at=? WHERE id=? AND state=?',
    state,why,at,row.id,row.state,
  );
  ensure(result.changes===1,'STATE','预约已被处理');
  event(store,person,at,'reservation-state',row.id,{from:row.state,state,reason:why});
}

export function expireHeld(store,person,at,filter,args) {
  const expired=store.all("SELECT * FROM reservations WHERE state='held' AND expires<=? AND ("+filter+")",at,...args);
  for (const row of expired) transition(store,person,at,row,'released','hold-expired');
}

export function allocationOptions(store,person,at,input) {
  shape(input,['order']);
  const work=availableOrder(store,input.order,at);
  requireZone(person,work.zone);
  const rows=store.all('SELECT * FROM stations WHERE zone=? ORDER BY id',work.zone);
  return rows.map(station=>{
    const trust=stationTrust(store,station,at);
    const remaining=station.capacity-occupied(store,station.id,at);
    return {...publicTrust(station,trust),remaining,eligible:trust.trusted&&remaining>=work.quantity};
  });
}

export function reserve(store,person,at,input) {
  shape(input,['id','order','station','expires']);
  const id=code(input.id,'预约');
  const work=availableOrder(store,input.order,at);
  const station=getStation(store,input.station);
  requireZone(person,work.zone);
  ensure(station.zone===work.zone,'DENIED','站点与工单不在同一区域');
  ensure(!store.get('SELECT 1 FROM reservations WHERE id=?',id),'CONFLICT','预约号已登记');
  expireHeld(store,person,at,'order_id=? OR station=?',[work.id,station.id]);
  ensure(!store.get("SELECT 1 FROM reservations WHERE order_id=? AND state NOT IN ('released')",work.id),
    'CONFLICT','工单已有有效或结果未确认的预约');
  const trust=stationTrust(store,station,at);
  ensure(trust.trusted,'TRUST','站点尚无可用合规证据');
  const expires=integer(input.expires,'预约到期',at+1,Math.min(work.due,trust.observation.sensed_at+trust.profile.max_age));
  ensure(station.capacity-occupied(store,station.id,at)>=work.quantity,'CAPACITY','站点名额不足');
  store.change(`INSERT INTO reservations(id,order_id,station,profile,profile_revision,counter,units,reserved_at,
    expires,state,changed_at) VALUES(?,?,?,?,?,?,?,?,?,'held',?)`,id,work.id,station.id,trust.profile.id,
    trust.profile.revision,trust.observation.counter,work.quantity,at,expires,at);
  event(store,person,at,'reserve',id,{order:work.id,station:station.id,units:work.quantity});
  return reservation(store,id);
}

export function cancelHeld(store,person,at,input) {
  shape(input,['reservation']);
  const row=reservation(store,input.reservation);
  requireZone(person,getStation(store,row.station).zone);
  ensure(row.state==='held','STATE','已下发或有未知执行的预约不能直接取消');
  transition(store,person,at,row,'released','operator-cancelled');
  return reservation(store,row.id);
}
