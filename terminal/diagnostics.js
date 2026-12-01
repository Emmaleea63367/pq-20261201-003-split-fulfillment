import { code,digest,ensure,integer,required,shape } from '../core/input.js';
import { checksum } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { verifyObservation } from './evidence.js';
import { activeProfile,getStation,profileRevision,stationTrust } from './profiles.js';

function observed(store,station,counter) {
  const row=required(store.get('SELECT * FROM observations WHERE station=? AND counter=?',
    station.id,counter),'观测档案');
  const signed=JSON.parse(row.signed);
  const verified=verifyObservation(station.public,signed);
  ensure(verified.station===station.id&&verified.counter===counter&&checksum(signed)===row.digest,
    'INTEGRITY','观测档案与签名不符');
  return {verified,row};
}

export function observationHistory(store,actor,_at,input) {
  shape(input,['station'],['after','limit','boot']);
  const station=getStation(store,input.station);
  requireZone(actor,station.zone);
  const after=integer(input.after??0,'取证游标');
  const limit=integer(input.limit??25,'查询数量',1,100);
  const args=[station.id,after];
  const conditions=['station=?','counter>?'];
  if (input.boot!==undefined) {
    conditions.push('boot=?');
    args.push(code(input.boot,'启动代'));
  }
  const rows=store.all(`
    SELECT counter,boot,image,features,sensed_at,received_at,digest
    FROM observations WHERE ${conditions.join(' AND ')} ORDER BY counter LIMIT ?
  `,...args,limit+1);
  const items=rows.slice(0,limit).map(row=>({...row,features:JSON.parse(row.features)}));
  return {station:station.id,items,next:rows.length>limit?items.at(-1).counter:null};
}

export function compareObservation(store,actor,at,input) {
  shape(input,['station','counter'],['revision']);
  const station=getStation(store,input.station);
  requireZone(actor,station.zone);
  const counter=integer(input.counter,'取证序号',1);
  const {verified,row}=observed(store,station,counter);
  const profile=input.revision===undefined
    ? activeProfile(store,station.profile,at)
    : profileRevision(store,station.profile,integer(input.revision,'配置版次',1));
  const expected=JSON.parse(profile.features);
  const found=new Set(verified.features);
  const missing=expected.filter(feature=>!found.has(feature));
  const extra=verified.features.filter(feature=>!expected.includes(feature));
  const usableDuringProfile=verified.sensedAt>=profile.not_before&&
    (profile.retired_at===null||verified.sensedAt<profile.retired_at);
  const status=stationTrust(store,station,at);
  return {
    station:station.id,counter,boot:verified.boot,digest:digest(row.digest),
    receivedAt:row.received_at,profile:profile.id,revision:profile.revision,
    matchingImage:profile.image===verified.image,missing,extra,usableDuringProfile,
    currentlyTrusted:status.trusted&&status.observation?.counter===counter&&status.profile.revision===profile.revision,
  };
}

export function profileHistory(store,actor,at,input) {
  shape(input,['profile'],['after','limit']);
  const id=code(input.profile,'配置');
  const stationProfile=activeProfile(store,id,at);
  requireZone(actor,stationProfile.zone);
  const after=integer(input.after??0,'配置游标');
  const limit=integer(input.limit??25,'查询数量',1,100);
  const rows=store.all('SELECT * FROM profiles WHERE id=? AND revision>? ORDER BY revision LIMIT ?',id,after,limit+1);
  const items=rows.slice(0,limit).map(row=>({
    id:row.id,revision:row.revision,zone:row.zone,image:row.image,features:JSON.parse(row.features),
    maxAge:row.max_age,notBefore:row.not_before,retiredAt:row.retired_at,
  }));
  return {items,next:rows.length>limit?items.at(-1).revision:null};
}
