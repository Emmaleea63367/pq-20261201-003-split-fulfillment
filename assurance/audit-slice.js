import { array,code,digest,ensure,integer,shape } from '../core/input.js';
import { checkStamp,stamp } from '../core/proof.js';
import { audit,verifyJournal } from './journal.js';

const sliceDomain='reserve-desk/audit-slice/v1';
const startHash='0'.repeat(64);

export function exportSlice(store,person,at,input) {
  shape(input,[],['after','limit']);
  ensure(person.zone===null,'DENIED','分段审计需要跨区域许可');
  const from=integer(input.after??0,'审计游标');
  const limit=integer(input.limit??25,'查询数量',1,100);
  const chain=verifyJournal(store);
  ensure(chain.valid&&from<=chain.sequence,'INTEGRITY','不适用的审计起点或有缺证');
  const prior=from===0?startHash:store.get('SELECT hash FROM journal WHERE sequence=?',from).hash;
  const result=audit(store,{after:from,limit});
  const entries=result.entries;
  const through=entries.at(-1)?.sequence??from;
  const head=chain.sequence;
  return stamp(sliceDomain,{
    version:1,desk:store.identity.name,issued:at,from,through,head,prior,
    last:entries.at(-1)?.hash??prior,next:result.next,entries,
  },store.keys.signing);
}

export function verifySlice(input) {
  shape(input,['deskKey','desk','after','prior','signed']);
  code(input.desk);
  integer(input.after,'已收序号');
  digest(input.prior,'前缀摘要');
  shape(input.signed,['payload','signature']);
  const p=checkStamp(sliceDomain,input.signed,input.deskKey);
  shape(p,['version','desk','issued','from','through','head','prior','last','next','entries']);
  ensure(p.version===1,'FORMAT','审计片格式不支持');
  integer(p.issued,'出具时间');
  integer(p.from,'片起点');
  integer(p.through,'片终点',p.from);
  integer(p.head,'片头所见链高',p.through);
  digest(p.last,'链尾');
  ensure(p.desk===input.desk&&p.from===input.after&&p.prior===input.prior,
    'CONFLICT','审计片未接本地验收前缀');
  let previous=p.prior;
  let sequence=p.from;
  for (const entry of array(p.entries,'审计条目',0,100)) {
    shape(entry,['sequence','time','operator','action','entity','note','previous','hash']);
    ensure(entry.sequence===sequence+1&&entry.previous===previous,'INTEGRITY','审计片存在跳段');
    integer(entry.time,'审计时间');
    code(entry.operator,'经办人');
    code(entry.action,'操作');
    code(entry.entity,'对象');
    previous=digest(entry.hash,'链摘要');
    sequence=entry.sequence;
  }
  ensure(sequence===p.through&&previous===p.last&&(sequence<p.head?p.next===sequence:p.next===null),
    'INTEGRITY','审计片边界不符');
  return {desk:p.desk,through:sequence,prior:previous,head:p.head,next:p.next,entries:p.entries};
}
