import { choice,code,ensure,integer,required,shape } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { event } from './journal.js';
import { activeProfile, featureMatch, getStation, latestObservation } from '../terminal/profiles.js';
import { revokeOne } from '../dispatch/lifecycle.js';

const incidentReasons=['device-identity','unsafe-configuration','missing-evidence','operator-hold'];

export function revokeDispatches(store,actor,at,station,reason) {
  const pending=store.all(
    "SELECT * FROM reservations WHERE station=? AND state IN ('held','dispatched','observed') ORDER BY id",
    station,
  );
  let cancelled=0;
  let waiting=0;
  for (const row of pending) {
    const result=revokeOne(store,actor,at,row,reason);
    if (result==='released') cancelled++;
    else waiting++;
  }
  return {cancelled,waiting};
}

export function isolate(store,actor,at,input) {
  shape(input,['id','station','reason']);
  const id=code(input.id,'隔离单');
  const station=getStation(store,input.station);
  requireZone(actor,station.zone);
  const reason=choice(input.reason,incidentReasons,'隔离原因');
  ensure(!store.get('SELECT 1 FROM isolations WHERE id=?',id),'CONFLICT','隔离单编号已经使用');
  ensure(station.retired_at===null,'STATE','站点已经退役');
  ensure(!store.get('SELECT 1 FROM isolations WHERE station=? AND cleared_at IS NULL',station.id),
    'STATE','站点已隔离');
  const marker=latestObservation(store,station.id)?.counter??0;
  store.change('INSERT INTO isolations(id,station,reason,marker,opened_at) VALUES(?,?,?,?,?)',
    id,station.id,reason,marker,at);
  const affected=revokeDispatches(store,actor,at,station.id,'station-isolated');
  event(store,actor,at,'isolate',id,{station:station.id,reason,marker,...affected});
  return {id,marker,...affected};
}

export function clearIsolation(store,actor,at,input) {
  shape(input,['id','counter']);
  const id=code(input.id,'隔离单');
  const counter=integer(input.counter,'释放核验序号',1);
  const incident=required(store.get('SELECT * FROM isolations WHERE id=?',id),'隔离单');
  const station=getStation(store,incident.station);
  requireZone(actor,station.zone);
  ensure(incident.cleared_at===null&&station.retired_at===null,'STATE','隔离已结或站点已退役');
  const latest=latestObservation(store,station.id);
  const profile=activeProfile(store,station.profile,at);
  ensure(latest?.counter===counter&&counter>incident.marker&&latest.sensed_at>=Math.max(incident.opened_at,profile.not_before)&&
    latest.sensed_at<=at&&at-latest.sensed_at<profile.max_age&&latest.image===profile.image&&
    featureMatch(latest,profile),'TRUST','解除隔离需要本次新的符合配置的证据');
  store.change('UPDATE isolations SET cleared_at=?,cleared_counter=?,reviewed_by=? WHERE id=?',
    at,counter,actor.id,id);
  event(store,actor,at,'clear-isolation',id,{station:station.id,counter});
  return {id,clearedAt:at,counter};
}

export function retireStation(store,actor,at,input) {
  shape(input,['station']);
  const station=getStation(store,input.station);
  requireZone(actor,station.zone);
  ensure(station.retired_at===null,'STATE','站点已退役');
  store.change('UPDATE stations SET retired_at=? WHERE id=?',at,station.id);
  const affected=revokeDispatches(store,actor,at,station.id,'station-retired');
  event(store,actor,at,'retire-station',station.id,affected);
  return {station:station.id,...affected};
}

export function refreshAfterProfile(store,actor,at,profile) {
  const stations=store.all('SELECT id FROM stations WHERE profile=? AND retired_at IS NULL ORDER BY id',profile.id);
  const summary={cancelled:0,waiting:0};
  for (const station of stations) {
    const affected=revokeDispatches(store,actor,at,station.id,'profile-changed');
    summary.cancelled+=affected.cancelled;
    summary.waiting+=affected.waiting;
  }
  return {...profile,...summary};
}

export function refreshAfterObservation(store,actor,at,observation) {
  if (observation.replayed) return observation;
  const latest=latestObservation(store,observation.id);
  const previous=store.get('SELECT * FROM observations WHERE station=? AND counter<? ORDER BY counter DESC LIMIT 1',
    observation.id,observation.counter);
  if (!previous) return observation;
  const changed=latest.boot!==previous.boot||latest.image!==previous.image||
    JSON.stringify(JSON.parse(latest.features).sort())!==JSON.stringify(JSON.parse(previous.features).sort());
  if (!changed) return observation;
  return {...observation,...revokeDispatches(store,actor,at,observation.id,'terminal-state-changed')};
}
