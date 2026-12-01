import { canonical, code, ensure, integer } from '../core/input.js';
import { keyed, same, stamp } from '../core/proof.js';

const genesis='0'.repeat(64);

function entry(row) {
  return {
    sequence:row.sequence,
    time:row.time,
    operator:row.operator,
    action:row.action,
    entity:row.entity,
    note:JSON.parse(row.note),
    previous:row.previous,
  };
}

export function event(store,person,at,action,entity,note={}) {
  const latest=store.get('SELECT sequence,hash FROM journal ORDER BY sequence DESC LIMIT 1');
  const payload={
    sequence:(latest?.sequence??0)+1,time:at,operator:person.id,action,entity,note,
    previous:latest?.hash??genesis,
  };
  const hash=keyed(store.keys.audit,['dispatch-journal/v1',payload]);
  store.change('INSERT INTO journal VALUES(?,?,?,?,?,?,?,?)',payload.sequence,at,
    person.id,action,entity,canonical(note),payload.previous,hash);
}

export function audit(store,input) {
  const after=integer(input.after??0,'审计游标');
  const limit=integer(input.limit??40,'审计数量',1,100);
  const query=input.entity===undefined
    ? ['SELECT * FROM journal WHERE sequence>? ORDER BY sequence LIMIT ?',after,limit+1]
    : ['SELECT * FROM journal WHERE sequence>? AND entity=? ORDER BY sequence LIMIT ?',
      after,code(input.entity),limit+1];
  const rows=store.all(...query);
  const entries=rows.slice(0,limit).map(row=>({...entry(row),hash:row.hash}));
  return {entries,next:rows.length>limit?entries.at(-1).sequence:null};
}

export function verifyJournal(store) {
  let sequence=0;
  let hash=genesis;
  for (;;) {
    const rows=store.all('SELECT * FROM journal WHERE sequence>? ORDER BY sequence LIMIT 200',sequence);
    if (!rows.length) return {valid:true,sequence,hash};
    for (const row of rows) {
      try {
        const calculated=keyed(store.keys.audit,['dispatch-journal/v1',entry(row)]);
        if (row.sequence!==sequence+1||row.previous!==hash||!same(row.hash,calculated)) {
          return {valid:false,sequence:row.sequence,reason:'chain-gap'};
        }
      } catch {
        return {valid:false,sequence:row.sequence,reason:'malformed-entry'};
      }
      sequence=row.sequence;
      hash=row.hash;
    }
  }
}

export function checkpoint(store,at) {
  const chain=verifyJournal(store);
  ensure(chain.valid,'INTEGRITY','不能签发不完整的审计链');
  return stamp('dispatch-checkpoint/v1',{desk:store.identity.name,at,sequence:chain.sequence,hash:chain.hash},
    store.keys.signing);
}
