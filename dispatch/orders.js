import { choice, code, ensure, integer, required, shape } from '../core/input.js';
import { actor,requireZone } from '../core/roles.js';
import { event } from '../assurance/journal.js';

export function order(store,id) {
  return required(store.get('SELECT * FROM orders WHERE id=?',code(id,'工单')),'工单');
}

export function availableOrder(store,id,at) {
  const value=order(store,id);
  ensure(value.closed_at===null&&value.confirmed_at!==null&&at<value.due,'STATE','工单未确认、已关闭或已到期');
  const confirm=actor(store,value.confirmed_by,['inspector']);
  requireZone(confirm,value.zone);
  return value;
}

export function openOrder(store,person,at,input) {
  shape(input,['id','zone','product','quantity','purpose','due']);
  const id=code(input.id,'工单');
  const zone=code(input.zone,'库区');
  requireZone(person,zone);
  const product=choice(input.product,['diesel-demo','gasoline-demo','blend-demo'],'模拟品类');
  const purpose=choice(input.purpose,['regular','reserve','exercise'],'业务用途');
  const quantity=integer(input.quantity,'模拟数量',1,10_000);
  const due=integer(input.due,'截止时间',at+1);
  ensure(!store.get('SELECT 1 FROM orders WHERE id=?',id),'CONFLICT','工单号已登记');
  store.change(`INSERT INTO orders(id,zone,product,quantity,purpose,due,opened_at,opened_by)
                VALUES(?,?,?,?,?,?,?,?)`,id,zone,product,quantity,purpose,due,at,person.id);
  event(store,person,at,'open-order',id,{zone,product,quantity,purpose});
  return order(store,id);
}

export function confirmOrder(store,person,at,input) {
  shape(input,['order']);
  const work=order(store,input.order);
  requireZone(person,work.zone);
  const author=required(store.get('SELECT organization FROM operators WHERE id=?',work.opened_by),'开单人');
  ensure(author.organization!==person.organization,'DENIED','复核人须为独立组织');
  ensure(work.confirmed_at===null&&work.closed_at===null&&at<work.due,'STATE','工单当前不可确认');
  store.change('UPDATE orders SET confirmed_at=?,confirmed_by=? WHERE id=?',at,person.id,work.id);
  event(store,person,at,'confirm-order',work.id);
  return order(store,work.id);
}
