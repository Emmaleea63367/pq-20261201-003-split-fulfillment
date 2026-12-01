import { choice,code,ensure,integer,shape } from '../core/input.js';
import { checksum } from '../core/proof.js';
import { verifyReceipt } from '../dispatch/receipts.js';

export function journalPage(database,identity,input) {
  shape(input,[],['after','limit','outcome']);
  const after=input.after===undefined?'':code(input.after,'终端游标');
  const limit=integer(input.limit??25,'本地记录数量',1,100);
  const outcome=input.outcome===undefined?null:choice(input.outcome,['produced','unused'],'本地结果');
  const rows=database.prepare(`
    SELECT * FROM effects WHERE reservation>? AND (? IS NULL OR outcome=?) ORDER BY reservation LIMIT ?
  `).all(after,outcome,outcome,limit+1);
  const entries=rows.slice(0,limit).map(row=>{
    const stored=JSON.parse(row.result);
    const verified=verifyReceipt(identity.public,stored.receipt);
    ensure(verified.reservation===row.reservation&&verified.outcome===row.outcome&&
      verified.station===identity.station&&verified.document===(stored.document===null?null:checksum(stored.document)),
    'INTEGRITY','本地结果与终端回执不一致');
    return {
      reservation:row.reservation,work:row.work,station:identity.station,outcome:row.outcome,
      occurredAt:verified.occurredAt,digest:checksum(stored.receipt),document:verified.document,
    };
  });
  return {station:identity.station,entries,next:rows.length>limit?entries.at(-1).reservation:null};
}
