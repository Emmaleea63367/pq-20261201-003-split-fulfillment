import { canonical,choice,code,digest,ensure,integer,ordered,required,shape,within } from '../core/input.js';
import { checkStamp,checksum,stamp } from '../core/proof.js';
import { requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';
import { getStation,profileRevision,stationTrust } from '../terminal/profiles.js';
import { availableOrder } from './orders.js';
import { reservation,transition } from './reservations.js';

export const permitDomain='reserve-desk/permit/v1';
export const sharePermitDomain='reserve-desk/permit-share/v1';

export function checkPermit(publicKey,signed) {
  shape(signed,['payload','signature']);
  const p=checkStamp(permitDomain,signed,publicKey);
  shape(p,['desk','reservation','work','station','zone','boot','counter','profile','revision','observation',
    'product','quantity','purpose','issued','expires']);
  for (const key of ['desk','reservation','work','station','zone','boot','profile']) code(p[key],key);
  integer(p.counter,'取证序号',1);
  integer(p.revision,'配置版次',1);
  digest(p.observation,'终端证据');
  choice(p.product,['diesel-demo','gasoline-demo','blend-demo'],'模拟品类');
  choice(p.purpose,['regular','reserve','exercise'],'演练用途');
  integer(p.quantity,'数量',1,10_000);
  ordered(p.issued,p.expires,'许可');
  return p;
}

export function checkSharePermit(publicKey,signed) {
  shape(signed,['payload','signature']);
  const p=checkStamp(sharePermitDomain,signed,publicKey);
  shape(p,['version','desk','reservation','work','station','zone','boot','counter','profile','revision',
    'observation','product','purpose','slotStart','units','issued','expires']);
  ensure(p.version===2,'FORMAT','份额许可版本不支持');
  for (const key of ['desk','reservation','work','station','zone','boot','profile']) code(p[key],key);
  integer(p.counter,'取证序号',1);
  integer(p.revision,'配置版次',1);
  integer(p.slotStart,'份额起点',0);
  integer(p.units,'份额数量',1,10_000);
  digest(p.observation,'终端证据');
  choice(p.product,['diesel-demo','gasoline-demo','blend-demo'],'模拟品类');
  choice(p.purpose,['regular','reserve','exercise'],'演练用途');
  ordered(p.issued,p.expires,'许可');
  return p;
}

export function getPermit(store,id) {
  return required(store.get('SELECT * FROM permits WHERE reservation=?',id),'签发许可');
}

function matchingTrust(store,row,station,at) {
  const trust=stationTrust(store,station,at);
  ensure(trust.trusted&&trust.profile.id===row.profile&&trust.profile.revision===row.profile_revision,
    'TRUST','当前生效配置或站点证据改变');
  const saved=required(store.get('SELECT * FROM observations WHERE station=? AND counter=?',
    station.id,row.counter),'已分配的终端证据');
  ensure(trust.observation.boot===saved.boot&&trust.observation.image===saved.image,
    'TRUST','已分配终端证据与当前状态不相容');
  return saved;
}

export function issuePermit(store,actor,at,input) {
  shape(input,['reservation']);
  const row=reservation(store,input.reservation);
  const station=getStation(store,row.station);
  requireZone(actor,station.zone);
  const work=availableOrder(store,row.order_id,at);
  ensure(row.state==='held'&&at<row.expires,'STATE','预约已下发或超时');
  const observation=matchingTrust(store,row,station,at);
  const profile=profileRevision(store,row.profile,row.profile_revision);
  const until=Math.min(row.expires,work.due,observation.sensed_at+profile.max_age);
  ensure(until>at,'TIME','许可没有可用期间');
  const base={
    desk:store.identity.name,
    reservation:row.id,work:work.id,station:station.id,zone:station.zone,
    boot:observation.boot,counter:row.counter,profile:row.profile,revision:row.profile_revision,
    observation:observation.digest,product:work.product,purpose:work.purpose,
    issued:at,expires:until,
  };
  const permit=row.kind==='share'
    ? stamp(sharePermitDomain,{...base,version:2,slotStart:row.slot_start,units:row.units},store.keys.signing)
    : stamp(permitDomain,{...base,quantity:work.quantity},store.keys.signing);
  store.change('INSERT INTO permits(reservation,digest,signed,issued_at) VALUES(?,?,?,?)',
    row.id,checksum(permit),canonical(permit),at);
  transition(store,actor,at,row,'dispatched','permit-issued');
  event(store,actor,at,'issue-permit',row.id,{station:station.id,kind:row.kind,digest:checksum(permit),until});
  return permit;
}

export function currentPermit(store,id,at) {
  const row=reservation(store,id);
  const station=getStation(store,row.station);
  const savedPermit=getPermit(store,id);
  ensure(row.state==='dispatched'&&savedPermit.revoked_at===null,'DENIED','许可不可执行');
  const signed=JSON.parse(savedPermit.signed);
  const data=checkPermit(store.identity.public,signed);
  ensure(data.reservation===id&&data.station===station.id&&savedPermit.digest===checksum(signed),
    'INTEGRITY','许可索引与正文不符');
  ensure(within(at,data.issued,data.expires),'TIME','许可不在可执行时段');
  availableOrder(store,row.order_id,at);
  matchingTrust(store,row,station,at);
  return {signed,data,station};
}
