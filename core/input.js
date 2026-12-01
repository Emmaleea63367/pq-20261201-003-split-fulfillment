export class DomainError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
  }
}

export function ensure(condition, code, message) {
  if (!condition) throw new DomainError(code,message);
}

export function shape(data, required, optional = []) {
  ensure(data && typeof data==='object' && !Array.isArray(data),'INPUT','输入须为对象');
  const permitted = new Set([...required,...optional]);
  ensure(required.every(name=>Object.hasOwn(data,name)) &&
    Object.keys(data).every(name=>permitted.has(name)),'INPUT','缺少必填项或含未知字段');
  return data;
}

export function code(value, label='编号') {
  ensure(typeof value==='string' && /^[a-z][a-z0-9-]{0,63}$/.test(value),'INPUT',label+'格式错误');
  return value;
}

export function integer(value,label,min=0,max=Number.MAX_SAFE_INTEGER) {
  ensure(Number.isSafeInteger(value) && value>=min && value<=max,'INPUT',label+'超出范围');
  return value;
}

export function ordered(from,until,label='时段') {
  integer(from,label+'开始');
  integer(until,label+'结束',from+1);
}

export function within(at,from,until) {
  return from<=at && at<until;
}

export function choice(value,allowed,label) {
  ensure(allowed.includes(value),'INPUT',label+'不受支持');
  return value;
}

export function boolean(value,label) {
  ensure(typeof value==='boolean','INPUT',label+'须为布尔值');
  return value;
}

export function array(value,label,min=0,max=100) {
  ensure(Array.isArray(value)&&value.length>=min&&value.length<=max,'INPUT',label+'数量错误');
  return value;
}

export function uniqueCodes(value,label,min=1,max=25) {
  const result = array(value,label,min,max).map(entry=>code(entry,label));
  ensure(new Set(result).size===result.length,'INPUT',label+'不可重复');
  return result;
}

export function digest(value,label='摘要') {
  ensure(typeof value==='string' && /^[a-f0-9]{64}$/.test(value),'INPUT',label+'格式错误');
  return value;
}

export function required(value,label) {
  ensure(value!==undefined && value!==null,'MISSING',label+'不存在');
  return value;
}

export function smallText(value,label,max=512) {
  ensure(typeof value==='string' && value.trim()===value && value.length>0 &&
    value.length<=max && !/[\u0000-\u001f\u007f]/u.test(value),'INPUT',label+'格式错误');
  return value;
}

export function parseJSON(text,max=512*1024) {
  ensure(typeof text==='string' && Buffer.byteLength(text)<=max,'INPUT','输入超过限制');
  try {
    return JSON.parse(text);
  } catch {
    throw new DomainError('INPUT','JSON 解析失败');
  }
}

export function canonical(value) {
  if (value===null || typeof value==='string' || typeof value==='boolean') return JSON.stringify(value);
  if (typeof value==='number') return String(integer(value,'数字',Number.MIN_SAFE_INTEGER));
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  ensure(value && typeof value==='object' && [Object.prototype,null].includes(Object.getPrototypeOf(value)),
    'INPUT','规范化只接受普通 JSON 对象');
  return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
}
