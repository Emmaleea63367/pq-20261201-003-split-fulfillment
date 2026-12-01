import {
  createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync,
  randomBytes, sign, timingSafeEqual, verify,
} from 'node:crypto';
import { canonical, DomainError, ensure } from './input.js';

export function keypair() {
  const { privateKey,publicKey }=generateKeyPairSync('ed25519');
  return {
    secret:privateKey.export({type:'pkcs8',format:'pem'}),
    public:publicKey.export({type:'spki',format:'pem'}),
  };
}

export function publicKey(value) {
  ensure(typeof value==='string'&&value.length<=512,'KEY','签发公钥格式错误');
  let key;
  try {
    key=createPublicKey(value);
  } catch {
    throw new DomainError('KEY','签发公钥不可读');
  }
  ensure(key.asymmetricKeyType==='ed25519','KEY','签发公钥须为 Ed25519');
  return key.export({type:'spki',format:'pem'});
}

function privateKey(value) {
  try {
    const key=createPrivateKey(value);
    ensure(key.asymmetricKeyType==='ed25519','KEY','签发密钥须为 Ed25519');
    return key;
  } catch {
    throw new DomainError('KEY','签发密钥不可用');
  }
}

export function derivedPublic(secret) {
  return createPublicKey(privateKey(secret)).export({type:'spki',format:'pem'});
}

export function stamp(domain,payload,secret) {
  const bytes=Buffer.from(canonical([domain,payload]));
  return {payload,signature:sign(null,bytes,privateKey(secret)).toString('base64')};
}

export function checkStamp(domain,signed,key) {
  const signature=signed.signature;
  ensure(typeof signature==='string'&&signature.length===88,'SIGNATURE','签名编码错误');
  const raw=Buffer.from(signature,'base64');
  ensure(raw.length===64&&raw.toString('base64')===signature,'SIGNATURE','签名编码错误');
  ensure(verify(null,Buffer.from(canonical([domain,signed.payload])),publicKey(key),raw),'SIGNATURE','签名不符');
  return signed.payload;
}

export function checksum(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function secretBytes() {
  return randomBytes(32).toString('hex');
}

export function keyed(key,value) {
  return createHmac('sha256',Buffer.from(key,'hex')).update(canonical(value)).digest('hex');
}

export function same(left,right) {
  if (typeof left!=='string'||typeof right!=='string') return false;
  const a=Buffer.from(left);
  const b=Buffer.from(right);
  return a.length===b.length&&timingSafeEqual(a,b);
}
