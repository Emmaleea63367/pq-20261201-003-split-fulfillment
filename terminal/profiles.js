import { code, digest, ensure, integer, required, shape, uniqueCodes } from '../core/input.js';
import { canonical } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';

export function activeProfile(store,id,at) {
  return required(store.get(
    'SELECT * FROM profiles WHERE id=? AND retired_at IS NULL AND not_before<=?',
    code(id,'配置'),at,
  ),'适用配置');
}

export function profileRevision(store,id,revision) {
  return required(store.get('SELECT * FROM profiles WHERE id=? AND revision=?',id,revision),'配置版次');
}

export function installProfile(store,actor,at,input) {
  shape(input,['id','revision','zone','image','features','maxAge']);
  const id=code(input.id,'配置');
  const revision=integer(input.revision,'配置版次',1);
  const zone=code(input.zone,'库区');
  requireZone(actor,zone);
  const image=digest(input.image,'镜像摘要');
  const features=uniqueCodes(input.features,'安全开关').sort();
  const maxAge=integer(input.maxAge,'最大取证时效',1,86400);
  const previous=store.get('SELECT * FROM profiles WHERE id=? ORDER BY revision DESC LIMIT 1',id);
  ensure(revision===(previous?.revision??0)+1,'CONFLICT','配置更新须承接上一版');
  if (previous) {
    ensure(previous.zone===zone,'DENIED','配置不能跨区移用');
    store.change('UPDATE profiles SET retired_at=? WHERE id=? AND revision=?',at,id,previous.revision);
  }
  store.change('INSERT INTO profiles VALUES(?,?,?,?,?,?,?,NULL)',id,revision,zone,image,
    canonical(features),maxAge,at);
  event(store,actor,at,'install-profile',id,{zone,revision,previous:previous?.revision??null});
  return {id,zone,revision,image,features,maxAge};
}

export function getStation(store,id) {
  return required(store.get('SELECT * FROM stations WHERE id=?',code(id,'站点')),'站点');
}

export function latestObservation(store,station) {
  return store.get('SELECT * FROM observations WHERE station=? ORDER BY counter DESC LIMIT 1',station);
}

export function featureMatch(observed,profile) {
  const actual=new Set(JSON.parse(observed.features));
  return JSON.parse(profile.features).every(feature=>actual.has(feature));
}

export function stationTrust(store,station,at) {
  const profile=activeProfile(store,station.profile,at);
  const observation=latestObservation(store,station.id);
  const isolation=store.get('SELECT * FROM isolations WHERE station=? AND cleared_at IS NULL',station.id);
  const reasons=[];
  if (station.retired_at!==null) reasons.push('station-retired');
  if (isolation) reasons.push('station-isolated');
  if (!observation) reasons.push('no-signed-observation');
  if (observation && observation.sensed_at<profile.not_before) reasons.push('observation-before-profile');
  if (observation && observation.sensed_at>at) reasons.push('clock-behind-observation');
  if (observation && at-observation.sensed_at>=profile.max_age) reasons.push('observation-expired');
  if (observation && observation.image!==profile.image) reasons.push('image-mismatch');
  if (observation && !featureMatch(observation,profile)) reasons.push('feature-mismatch');
  return {trusted:reasons.length===0,reasons,profile,observation,isolation};
}

export function publicTrust(station,value) {
  const {trusted,reasons,profile,observation,isolation}=value;
  return {
    id:station.id,zone:station.zone,capacity:station.capacity,trusted,reasons,
    profile:profile.id,profileRevision:profile.revision,
    counter:observation?.counter??null,sensedAt:observation?.sensed_at??null,
    boot:observation?.boot??null,isolation:isolation?.id??null,
  };
}
