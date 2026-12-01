import { choice,code,ensure,shape } from '../core/input.js';
import { actor,requireZone } from '../core/roles.js';
import { revokeOne } from '../dispatch/lifecycle.js';
import { order } from '../dispatch/orders.js';
import { event } from './journal.js';

export function stopReviewerOrders(store,person,at,reviewer) {
  const orders=store.all(
    'SELECT id FROM orders WHERE confirmed_by=? AND closed_at IS NULL ORDER BY id',
    reviewer.id,
  );
  const affectedOrders=[];
  let awaiting=0;
  let cancelled=0;
  let alreadyDone=0;
  for (const item of orders) {
    const results=store.all(
      "SELECT * FROM reservations WHERE order_id=? AND state<>'released' ORDER BY id",
      item.id,
    );
    if (!results.length) continue;
    affectedOrders.push(item.id);
    for (const result of results) {
      if (result.state==='completed') {
        alreadyDone++;
        continue;
      }
      const state=revokeOne(store,person,at,result,'reviewer-disabled');
      if (state==='released') cancelled++;
      if (state==='review') awaiting++;
    }
  }
  return {affectedOrders:affectedOrders.length,awaiting,cancelled,alreadyDone};
}

export function replaceReviewer(store,person,at,input) {
  shape(input,['order','prior','reason']);
  const id=code(input.order,'工单');
  const work=order(store,id);
  requireZone(person,work.zone);
  const prior=actorRecord(store,input.prior);
  const reason=choice(input.reason,['offboarding','independent-review'],'重新复核原因');
  ensure(prior.id===work.confirmed_by&&prior.disabled_at!==null,'STATE','原复核人仍有效或并非此工单复核人');
  ensure(work.closed_at===null&&at<work.due,'STATE','工单已关闭或已到期');
  ensure(!store.get(
    "SELECT 1 FROM reservations WHERE order_id=? AND state NOT IN ('released','completed') LIMIT 1",work.id,
  ),'STATE','原办理尚未确认终局，不可重新办理');
  const requestor=actor(store,work.opened_by,['dispatcher']);
  ensure(requestor.organization!==person.organization,'DENIED','须由独立组织复核');
  store.change('UPDATE orders SET confirmed_by=?, confirmed_at=? WHERE id=?',person.id,at,work.id);
  event(store,person,at,'replace-reviewer',work.id,{previous:prior.id,reason});
  return order(store,work.id);
}

function actorRecord(store,id) {
  const row=store.get('SELECT * FROM operators WHERE id=?',code(id,'复核人'));
  ensure(row?.role==='inspector','MISSING','原复核人不存在');
  return row;
}
