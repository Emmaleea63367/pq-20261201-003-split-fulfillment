import { DatabaseSync } from 'node:sqlite';
import { lstatSync,mkdirSync,readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical,code,digest,ensure,integer,parseJSON,required,shape,uniqueCodes,within } from '../core/input.js';
import { derivedPublic,checksum,keypair,publicKey,stamp } from '../core/proof.js';
import { observationDomain } from './evidence.js';
import { checkPermit,checkSharePermit } from '../dispatch/permit.js';
import { journalPage } from './activity.js';
import { documentFor,shareDocumentFor } from '../dispatch/terminal-document.js';
import { receiptDomain } from '../dispatch/receipts.js';
import { shareReceiptDomain } from '../dispatch/share-receipts.js';

function privatePath(path,type) {
  const info=lstatSync(path);
  const good=type==='directory'?info.isDirectory():info.isFile();
  ensure(good&&(info.mode&0o077)===0,'STORAGE','模拟站文件缺失、权限或类型不合法');
}

const stateFile='terminal.sqlite';
const identityFile='terminal-private.json';
const schema=`
CREATE TABLE observations (
  counter INTEGER PRIMARY KEY,
  boot TEXT NOT NULL,
  sensed_at INTEGER NOT NULL,
  signed TEXT NOT NULL
) STRICT;
CREATE TABLE effects (
  reservation TEXT PRIMARY KEY,
  work TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('produced','unused')),
  result TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX work_once ON effects(work) WHERE outcome='produced';
CREATE TABLE share_effects (
  reservation TEXT NOT NULL,
  entry TEXT NOT NULL,
  work TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('produced','unused')),
  result TEXT NOT NULL,
  PRIMARY KEY(reservation,entry)
) STRICT;
CREATE INDEX share_effects_work ON share_effects(work);
`;

export class Terminal {
  #db;

  static create(root,input) {
    shape(input,['station','desk','public']);
    const station=code(input.station,'站点');
    const desk=code(input.desk,'调度台');
    const trusted=publicKey(input.public);
    const kp=keypair();
    mkdirSync(root,{mode:0o700});
    writeFileSync(join(root,identityFile),canonical({station,desk,trusted,key:kp.secret,public:kp.public}),
      {flag:'wx',mode:0o600});
    const dbPath=join(root,stateFile);
    writeFileSync(dbPath,'',{flag:'wx',mode:0o600});
    const db=new DatabaseSync(dbPath);
    try {
      db.exec(schema);
    } finally {
      db.close();
    }
    return {station,public:kp.public,desk};
  }

  constructor(root) {
    privatePath(root,'directory');
    privatePath(join(root,identityFile),'file');
    privatePath(join(root,stateFile),'file');
    this.identity=parseJSON(readFileSync(join(root,identityFile),'utf8'),4096);
    const {station,desk,key,public: own,trusted}=this.identity;
    code(station);
    code(desk);
    publicKey(trusted);
    ensure(own===derivedPublic(key),'KEY','终端密钥与身份不一致');
    this.#db=new DatabaseSync(join(root,stateFile));
    this.#db.exec('PRAGMA busy_timeout=6000; PRAGMA journal_mode=WAL');
  }

  close() {
    this.#db.close();
  }

  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result=fn();
      this.#db.exec('COMMIT');
      return result;
    } catch(error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #latest() {
    return this.#db.prepare('SELECT * FROM observations ORDER BY counter DESC LIMIT 1').get();
  }

  observe(at,input) {
    integer(at,'观测时刻');
    shape(input,['boot','image','features']);
    const boot=code(input.boot,'启动代');
    const image=digest(input.image,'镜像摘要');
    const features=uniqueCodes(input.features,'安全开关').sort();
    return this.#transaction(()=>{
      const previous=this.#latest();
      ensure(!previous||at>=previous.sensed_at,'TIME','模拟终端时间不可回退');
      if (previous&&previous.boot!==boot) {
        const old=this.#db.prepare('SELECT counter FROM observations WHERE boot=?').get(boot);
        ensure(!old,'STALE','模拟终端不能复用旧启动代');
      }
      const counter=(previous?.counter??0)+1;
      const body={station:this.identity.station,counter,boot,image,features,sensedAt:at};
      const signed=stamp(observationDomain,body,this.identity.key);
      this.#db.prepare('INSERT INTO observations VALUES(?,?,?,?)').run(counter,boot,at,canonical(signed));
      return signed;
    });
  }

  history(input={}) {
    return journalPage(this.#db,this.identity,input);
  }

  result(id) {
    const row=this.#db.prepare('SELECT result FROM effects WHERE reservation=?').get(code(id,'预约'));
    return row?JSON.parse(row.result):null;
  }

  shareResult(id,entry) {
    const row=this.#db.prepare('SELECT result FROM share_effects WHERE reservation=? AND entry=?')
      .get(code(id,'预约'),code(entry,'办理条目'));
    return row?JSON.parse(row.result):null;
  }

  shareEntries(id) {
    return this.#db.prepare('SELECT result FROM share_effects WHERE reservation=? ORDER BY entry').all(code(id,'预约'))
      .map(row=>JSON.parse(row.result));
  }

  process(signed,at,{unused=false}={}) {
    const permit=checkPermit(this.identity.trusted,signed);
    ensure(permit.desk===this.identity.desk&&permit.station===this.identity.station,'DENIED','许可属于另一调度台或终端');
    integer(at,'终端时间');
    return this.#transaction(()=>{
      const previous=this.result(permit.reservation);
      if (previous) {
        ensure(previous.receipt.payload.permit===checksum(signed),'CONFLICT','原办理使用另一许可');
        return previous;
      }
      const last=required(this.#latest(),'终端观测');
      if (!unused) {
        ensure(within(at,permit.issued,permit.expires),'TIME','许可不可执行');
        const old=this.#db.prepare('SELECT signed FROM observations WHERE counter=?').get(permit.counter);
        const observation=old?JSON.parse(old.signed):null;
        const recent=JSON.parse(last.signed).payload;
        ensure(observation&&checksum(observation)===permit.observation&&recent.boot===permit.boot&&
          recent.image===observation.payload.image&&canonical(recent.features)===canonical(observation.payload.features),
          'TRUST','终端当前环境与许可不一致');
        ensure(!this.#db.prepare("SELECT 1 FROM effects WHERE work=? AND outcome='produced'").get(permit.work),
          'CONFLICT','工单已在本终端生成凭单');
      }
      ensure(at>=last.sensed_at&&at>=permit.issued,'TIME','执行时点早于当前事实');
      const document=unused?null:documentFor(permit,at);
      const body={
        station:permit.station,reservation:permit.reservation,permit:checksum(signed),
        boot:last.boot,counter:last.counter,occurredAt:at,
        outcome:unused?'unused':'produced',document:document?checksum(document):null,
      };
      const result={receipt:stamp(receiptDomain,body,this.identity.key),document};
      this.#db.prepare('INSERT INTO effects VALUES(?,?,?,?)').run(permit.reservation,permit.work,
        body.outcome,canonical(result));
      return result;
    });
  }

  #trustMatches(permit,last) {
    const old=this.#db.prepare('SELECT signed FROM observations WHERE counter=?').get(permit.counter);
    const observation=old?JSON.parse(old.signed):null;
    const recent=JSON.parse(last.signed).payload;
    return observation&&checksum(observation)===permit.observation&&recent.boot===permit.boot&&
      recent.image===observation.payload.image&&
      canonical(recent.features)===canonical(observation.payload.features);
  }

  #merge(list) {
    const ranges=list.map(range=>({start:range.start,end:range.end})).sort((a,b)=>a.start-b.start);
    const merged=[];
    for (const range of ranges) {
      const tail=merged.at(-1);
      if (tail&&range.start<=tail.end) tail.end=Math.max(tail.end,range.end);
      else merged.push({...range});
    }
    return merged;
  }

  // 同一许可当班分多笔办理：每笔有独立条目号、凭单和回执；重放同一条目只取回原结果
  processShare(signed,at,input) {
    shape(input,['entry','action'],['units']);
    const entry=code(input.entry,'办理条目');
    const action=input.action;
    ensure(['produce','seal-unused','recover'].includes(action),'INPUT','份额终端动作不支持');
    const permit=checkSharePermit(this.identity.trusted,signed);
    ensure(permit.desk===this.identity.desk&&permit.station===this.identity.station,
      'DENIED','许可属于另一调度台或终端');
    integer(at,'终端时间');
    return this.#transaction(()=>{
      const previous=this.shareResult(permit.reservation,entry);
      if (previous) {
        ensure(previous.receipt.payload.permit===checksum(signed),'CONFLICT','原办理使用另一许可');
        return previous;
      }
      ensure(action!=='recover','MISSING','终端尚无该办理条目的可恢复回执');
      const last=required(this.#latest(),'终端观测');
      ensure(at>=last.sensed_at&&at>=permit.issued,'TIME','执行时点早于当前事实');
      const mine=this.#db.prepare('SELECT result FROM share_effects WHERE reservation=?')
        .all(permit.reservation).map(row=>JSON.parse(row.result).receipt.payload);
      const produced=this.#merge(mine.filter(item=>item.outcome==='produced')
        .map(item=>({start:item.slotStart,end:item.slotStart+item.units})));
      const covered=this.#merge(mine.map(item=>({start:item.slotStart,end:item.slotStart+item.units})));
      let slotStart;
      let units;
      let document=null;
      let outcome;
      if (action==='produce') {
        ensure(!mine.some(item=>item.outcome==='unused'),'STATE','该许可剩余份额已封存，不能再办理');
        ensure(within(at,permit.issued,permit.expires),'TIME','许可不可执行');
        ensure(this.#trustMatches(permit,last),'TRUST','终端当前环境与许可不一致');
        units=integer(input.units??1,'本笔办理数量',1,permit.units);
        // 接续点只承接已实际产生凭单的连续区间，未用封存不消耗办理额度
        slotStart=permit.slotStart+produced.reduce((sum,range)=>sum+range.end-range.start,0);
        ensure(slotStart+units<=permit.slotStart+permit.units,'CAPACITY','本笔办理超出剩余许可份额');
        for (const range of covered) {
          ensure(!(slotStart<range.end&&range.start<slotStart+units),'CONFLICT','相同份额不能重复生成凭单');
        }
        document=shareDocumentFor(permit,slotStart,units,at);
        outcome='produced';
      } else {
        // 终端封存剩余份额，给出可核的未用证明；封存后该许可不再接受新办理
        ensure(at>=permit.expires,'STATE','有效许可不能提前封存未用份额');
        const used=produced;
        const gaps=[];
        let cursor=permit.slotStart;
        for (const range of used) {
          const part=Math.max(range.start,cursor);
          if (part>cursor) gaps.push({start:cursor,end:part});
          cursor=Math.max(cursor,Math.min(permit.slotStart+permit.units,range.end));
        }
        if (cursor<permit.slotStart+permit.units) gaps.push({start:cursor,end:permit.slotStart+permit.units});
        ensure(gaps.length===1,'STATE','未用份额不连续，不能合成一笔封存证明');
        slotStart=gaps[0].start;
        units=gaps[0].end-gaps[0].start;
        ensure(units>=1,'STATE','许可份额已全部办理，没有可封存的未用部分');
        outcome='unused';
      }
      const body={
        version:2,station:permit.station,reservation:permit.reservation,entry,permit:checksum(signed),
        boot:last.boot,counter:last.counter,slotStart,units,occurredAt:at,outcome,
        document:document?checksum(document):null,
      };
      const result={receipt:stamp(shareReceiptDomain,body,this.identity.key),document};
      this.#db.prepare('INSERT INTO share_effects VALUES(?,?,?,?,?)').run(permit.reservation,entry,
        permit.work,outcome,canonical(result));
      return result;
    });
  }
}
