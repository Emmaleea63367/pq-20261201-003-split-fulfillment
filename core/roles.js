import { choice, code, ensure, required, shape } from './input.js';
import { event } from '../assurance/journal.js';

export const roles=['security','dispatcher','inspector','auditor'];
const regional=['dispatcher','inspector'];

export function actor(store,id,allowed=roles) {
  const record=required(store.get('SELECT * FROM operators WHERE id=?',code(id,'经办人')),'经办人');
  ensure(record.disabled_at===null&&allowed.includes(record.role),'DENIED','经办人无权操作');
  return record;
}

export function requireZone(person,zone) {
  ensure(person.zone===null||person.zone===zone,'DENIED','经办范围不包含该库区');
}

export function addOperator(store,person,at,input) {
  shape(input,['id','organization','role'],['zone']);
  code(input.id);
  code(input.organization);
  const role=choice(input.role,roles,'经办角色');
  const zone=input.zone===undefined?null:code(input.zone,'库区');
  ensure(!regional.includes(role)||zone!==null,'INPUT','调度和检查人员必须指定库区');
  ensure(!store.get('SELECT 1 FROM operators WHERE id=?',input.id),'CONFLICT','经办账号已登记');
  store.change('INSERT INTO operators VALUES(?,?,?,?,NULL)',input.id,input.organization,role,zone);
  event(store,person,at,'add-operator',input.id,{role,zone,organization:input.organization});
  return {id:input.id,role,zone};
}

export function disableOperator(store,person,at,input) {
  shape(input,['id']);
  const other=actor(store,input.id);
  ensure(person.id!==other.id,'DENIED','不能自行停用');
  requireZone(person,other.zone);
  store.change('UPDATE operators SET disabled_at=? WHERE id=?',at,other.id);
  event(store,person,at,'disable-operator',other.id,{role:other.role});
  return {id:other.id,disabledAt:at};
}
