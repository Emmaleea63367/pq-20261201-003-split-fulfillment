import { canonical, code, digest, ensure, integer, shape, uniqueCodes } from '../core/input.js';
import { checkStamp, checksum, publicKey } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { getStation, latestObservation, activeProfile } from './profiles.js';

export const observationDomain='reserve-station/observation/v1';

export function enrollStation(store,actor,at,input) {
  shape(input,['id','zone','profile','public','capacity']);
  const id=code(input.id,'站点');
  const zone=code(input.zone,'库区');
  requireZone(actor,zone);
  const profile=activeProfile(store,input.profile,at);
  ensure(profile.zone===zone,'DENIED','配置与库区不匹配');
  const key=publicKey(input.public);
  const capacity=integer(input.capacity,'站点可办理量',1,10_000);
  ensure(!store.get('SELECT 1 FROM stations WHERE id=?',id),'CONFLICT','站点已登记');
  ensure(!store.get('SELECT 1 FROM stations WHERE public=?',key),'CONFLICT','站点须用独立签发公钥');
  store.change('INSERT INTO stations VALUES(?,?,?,?,?,?,NULL)',id,zone,profile.id,key,capacity,at);
  event(store,actor,at,'enroll-station',id,{zone,profile:profile.id,capacity});
  return {id,zone,profile:profile.id,capacity};
}

export function verifyObservation(key,signed) {
  shape(signed,['payload','signature']);
  const body=checkStamp(observationDomain,signed,key);
  shape(body,['station','counter','boot','image','features','sensedAt']);
  const features=uniqueCodes(body.features,'安全开关');
  return {
    station:code(body.station,'站点'),
    counter:integer(body.counter,'取证序号',1),
    boot:code(body.boot,'启动代'),
    image:digest(body.image,'镜像摘要'),
    features,
    sensedAt:integer(body.sensedAt,'观测时刻'),
  };
}

export function registerObservation(store,actor,at,signed) {
  shape(signed,['payload','signature']);
  shape(signed.payload,['station','counter','boot','image','features','sensedAt']);
  const station=getStation(store,signed.payload.station);
  requireZone(actor,station.zone);
  const body=verifyObservation(station.public,signed);
  const sha=checksum(signed);
  const duplicate=store.get('SELECT * FROM observations WHERE station=? AND counter=?',station.id,body.counter);
  if (duplicate) {
    ensure(duplicate.digest===sha,'CONFLICT','该序号已有另一份签名事实');
    return {id:station.id,counter:body.counter,replayed:true};
  }
  ensure(station.retired_at===null,'STATE','终端已经停用');
  ensure(body.sensedAt>=station.enrolled_at&&body.sensedAt<=at,'TIME','终端观测不在有效记录区间');
  const previous=latestObservation(store,station.id);
  ensure(!previous||(body.counter>previous.counter&&body.sensedAt>=previous.sensed_at),
    'STALE','终端证据不能回退');
  if (previous&&body.boot!==previous.boot) {
    ensure(!store.get('SELECT 1 FROM observations WHERE station=? AND boot=?',station.id,body.boot),
      'STALE','不可再次激活早先的启动代');
  }
  store.change('INSERT INTO observations VALUES(?,?,?,?,?,?,?,?,?)',station.id,body.counter,body.boot,
    body.image,canonical(body.features),body.sensedAt,at,sha,canonical(signed));
  event(store,actor,at,'observe-station',station.id,{counter:body.counter,boot:body.boot,digest:sha});
  return {id:station.id,counter:body.counter,replayed:false};
}
