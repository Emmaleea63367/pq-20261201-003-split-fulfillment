import { DatabaseSync } from 'node:sqlite';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical, ensure, integer, parseJSON } from './input.js';
import { derivedPublic, keypair, keyed, same, secretBytes } from './proof.js';
import { sourceFormat,tables } from './schema.js';

const DB='desk.sqlite';
const KEYS='desk-private.json';

function secureFile(path) {
  const info=lstatSync(path);
  ensure(info.isFile()&&(info.mode&0o077)===0,'STORAGE','私有文件的类型或权限错误');
}

function checkRoot(root) {
  const info=lstatSync(root);
  ensure(info.isDirectory()&&(info.mode&0o077)===0,'STORAGE','工作目录须为私有普通目录');
}

export class Store {
  #database;
  #clock;
  #openTransaction=false;

  static initialize(root,name,clock) {
    mkdirSync(root,{mode:0o700});
    const keys=keypair();
    const secrets={signing:keys.secret,audit:secretBytes()};
    writeFileSync(join(root,KEYS),canonical(secrets),{flag:'wx',mode:0o600});
    writeFileSync(join(root,DB),'',{flag:'wx',mode:0o600});
    const db=new DatabaseSync(join(root,DB));
    try {
      db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
      db.exec(tables);
      const proof=keyed(secrets.audit,[sourceFormat,name,keys.public]);
      db.prepare('INSERT INTO installation VALUES(1,?,?,?,?)').run(sourceFormat,name,keys.public,proof);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    return new Store(root,clock);
  }

  constructor(root,clock=()=>Math.floor(Date.now()/1000)) {
    checkRoot(root);
    secureFile(join(root,KEYS));
    secureFile(join(root,DB));
    this.keys=parseJSON(readFileSync(join(root,KEYS),'utf8'),2048);
    ensure(typeof this.keys.audit==='string'&&/^[0-9a-f]{64}$/.test(this.keys.audit),'KEY','审计密钥不合法');
    this.#database=new DatabaseSync(join(root,DB));
    this.#clock=clock;
    try {
      this.#database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=6000; PRAGMA journal_mode=WAL');
      const value=this.get('SELECT format,name,public,proof FROM installation WHERE singleton=1');
      ensure(value?.format===sourceFormat,'FORMAT','调度库格式不受支持');
      ensure(same(value.proof,keyed(this.keys.audit,[value.format,value.name,value.public])) &&
        value.public===derivedPublic(this.keys.signing),'KEY','调度库与本地密钥不匹配');
      this.identity={name:value.name,public:value.public};
    } catch(error) {
      this.#database.close();
      throw error;
    }
  }

  close() {
    this.#database.close();
  }

  at() {
    return integer(this.#clock(),'当前时间');
  }

  get(sql,...values) {
    const result=this.#database.prepare(sql).get(...values);
    return result&&{...result};
  }

  all(sql,...values) {
    return this.#database.prepare(sql).all(...values).map(row=>({...row}));
  }

  change(sql,...values) {
    return this.#database.prepare(sql).run(...values);
  }

  transaction(readOnly,action) {
    ensure(!this.#openTransaction,'STATE','事务不能嵌套');
    this.#database.exec(readOnly?'BEGIN':'BEGIN IMMEDIATE');
    this.#openTransaction=true;
    try {
      const result=action();
      ensure(!result||typeof result.then!=='function','STATE','事务处理须同步完成');
      this.#database.exec('COMMIT');
      return result;
    } catch(error) {
      this.#database.exec('ROLLBACK');
      throw error;
    } finally {
      this.#openTransaction=false;
    }
  }

  check() {
    const integrity=this.get('PRAGMA quick_check');
    return {
      quick:integrity.quick_check,
      brokenLinks:this.all('PRAGMA foreign_key_check').length,
    };
  }
}
