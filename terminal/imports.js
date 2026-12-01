import { array,canonical,code,digest,ensure,integer,required,shape } from '../core/input.js';
import { checksum } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { refreshAfterObservation } from '../assurance/isolation.js';
import { registerObservation } from './evidence.js';
import { getStation } from './profiles.js';

function validateManifest(input) {
  shape(input,['id','zone','items','manifest']);
  code(input.id,'受理批次');
  code(input.zone,'库区');
  const items=array(input.items,'观测来件',1,32);
  const manifest=array(input.manifest,'来件摘要',items.length,items.length);
  const identities=new Set();
  for (const [index,item] of items.entries()) {
    shape(item,['payload','signature']);
    const payload=item.payload;
    shape(payload,['station','counter','boot','image','features','sensedAt']);
    const station=code(payload.station,'站点');
    const counter=integer(payload.counter,'取证序号',1);
    const identity=station+'/'+counter;
    ensure(!identities.has(identity),'CONFLICT','批次内包含重复站点序号');
    identities.add(identity);
    ensure(digest(manifest[index])===checksum(item),'INTEGRITY','来件与清单不符');
  }
  return checksum({zone:input.zone,manifest});
}

export function importObservations(store,actor,at,input) {
  const hash=validateManifest(input);
  requireZone(actor,input.zone);
  const previous=store.get('SELECT * FROM observation_batches WHERE id=?',input.id);
  if (previous) {
    ensure(previous.digest===hash&&previous.operator===actor.id,'CONFLICT','批次号已绑定别的来件');
    return {...JSON.parse(previous.result),batchReplay:true};
  }
  const stationMap=new Map();
  for (const item of input.items) {
    const id=item.payload.station;
    if (!stationMap.has(id)) stationMap.set(id,getStation(store,id));
    ensure(stationMap.get(id).zone===input.zone,'DENIED','观测批次不能跨库区');
  }
  const outcomes=[];
  for (const item of input.items) {
    const entry=registerObservation(store,actor,at,item);
    outcomes.push(refreshAfterObservation(store,actor,at,entry));
  }
  const accepted=outcomes.filter(entry=>!entry.replayed).length;
  const result={id:input.id,zone:input.zone,accepted,outcomes,batchReplay:false};
  store.change('INSERT INTO observation_batches VALUES(?,?,?,?,?,?)',
    input.id,input.zone,actor.id,hash,at,canonical(result));
  event(store,actor,at,'import-observations',input.id,{zone:input.zone,accepted,size:outcomes.length});
  return result;
}

export function importInfo(store,actor,_at,input) {
  shape(input,['id']);
  const row=required(store.get('SELECT * FROM observation_batches WHERE id=?',code(input.id)),'观测批次');
  requireZone(actor,row.zone);
  return {id:row.id,zone:row.zone,at:row.at,digest:row.digest,result:JSON.parse(row.result)};
}

export function importPage(store,actor,_at,input) {
  shape(input,['zone'],['after','limit']);
  const zone=code(input.zone);
  requireZone(actor,zone);
  const after=input.after===undefined?'':code(input.after);
  const limit=integer(input.limit??25,'数量',1,100);
  const rows=store.all(
    'SELECT id,digest,at FROM observation_batches WHERE zone=? AND id>? ORDER BY id LIMIT ?',
    zone,after,limit+1,
  );
  const items=rows.slice(0,limit);
  return {items,next:rows.length>limit?items.at(-1).id:null};
}
