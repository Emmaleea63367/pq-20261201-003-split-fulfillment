import { boolean,code,integer,required,shape } from '../core/input.js';
import { requireZone } from '../core/roles.js';
import { activeProfile,featureMatch,getStation,latestObservation } from '../terminal/profiles.js';

export function isolationReadiness(store,actor,at,input) {
  shape(input,['id']);
  const report=required(store.get('SELECT * FROM isolations WHERE id=?',code(input.id)),'隔离事件');
  const station=getStation(store,report.station);
  requireZone(actor,station.zone);
  const upcoming=latestObservation(store,station.id);
  const profile=activeProfile(store,station.profile,at);
  const reasons=[];
  if (report.cleared_at!==null) reasons.push('resolved');
  if (station.retired_at!==null) reasons.push('retired');
  if (!upcoming||upcoming.counter<=report.marker||upcoming.sensed_at<report.opened_at) {
    reasons.push('requires-new-observation');
  }
  if (upcoming&&upcoming.sensed_at<profile.not_before) reasons.push('requires-current-profile');
  if (upcoming&&(upcoming.sensed_at>at||at-upcoming.sensed_at>=profile.max_age)) reasons.push('observation-expired');
  if (upcoming&&(upcoming.image!==profile.image||!featureMatch(upcoming,profile))) reasons.push('configuration-mismatch');
  const pending=store.get(
    "SELECT COUNT(*) AS total FROM reservations WHERE station=? AND state='review'",station.id,
  ).total;
  return {
    id:report.id,station:station.id,openedAt:report.opened_at,clearedAt:report.cleared_at,
    marker:report.marker,counter:upcoming?.counter??null,revision:profile.revision,pending,
    eligible:reasons.length===0,reasons,
  };
}

export function isolationPage(store,actor,at,input) {
  shape(input,['zone'],['after','limit','openOnly']);
  const zone=code(input.zone,'库区');
  requireZone(actor,zone);
  const after=input.after===undefined?'':code(input.after,'游标');
  const limit=integer(input.limit??20,'数量',1,100);
  const openOnly=boolean(input.openOnly??true,'仅显示待处理');
  const records=store.all(`
    SELECT i.id FROM isolations AS i JOIN stations AS s ON i.station=s.id
    WHERE s.zone=? AND i.id>? AND (?=0 OR i.cleared_at IS NULL) ORDER BY i.id LIMIT ?
  `,zone,after,openOnly?1:0,limit+1);
  const items=records.slice(0,limit).map(item=>isolationReadiness(store,actor,at,item));
  return {items,next:records.length>limit?items.at(-1).id:null};
}
