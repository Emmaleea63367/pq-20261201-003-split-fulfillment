import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checksum,keypair,stamp } from '../core/proof.js';
import { observationDomain } from '../terminal/evidence.js';
import { setup } from './world.js';

test('签名取证及配置决定站点能否被选择', t=>{
  const s=setup(t);
  s.profile();
  s.terminal('primary');
  s.request('order-a');
  let options=s.dispatcher('allocate',{order:'order-a'});
  assert.equal(options[0].eligible,false);
  assert.deepEqual(options[0].reasons,['no-signed-observation']);
  const original=s.observe('primary');
  options=s.dispatcher('allocate',{order:'order-a'});
  assert.equal(options[0].eligible,true);
  assert.equal(options[0].counter,1);
  assert.deepEqual(s.inspect('observe-station',original),{id:'primary',counter:1,replayed:true});
  const signed=s.evidence('primary',{image:checksum('different simulated image')});
  s.inspect('observe-station',signed);
  const mismatch=s.dispatcher('station-report',{station:'primary'});
  assert.deepEqual(mismatch.reasons,['image-mismatch']);
  assert.equal(mismatch.allocated,0);
  assert.throws(()=>s.reserve('new-reservation','order-a'),{code:'TRUST'});
});

test('终端签名必须对应自身身份；错签、未来事实和不同序号内容不覆盖', t=>{
  const s=setup(t);
  s.profile();
  const {observed}=s.enroll();
  const forged=stamp(observationDomain,observed.payload,keypair().secret);
  assert.throws(()=>s.inspect('observe-station',forged),{code:'SIGNATURE'});
  const changed=structuredClone(observed);
  changed.payload.boot='wrong-boot';
  assert.throws(()=>s.inspect('observe-station',changed),{code:'SIGNATURE'});
  const later=s.evidence('primary',{},12);
  assert.throws(()=>s.inspect('observe-station',later),{code:'TIME'});
  s.time(12);
  s.inspect('observe-station',later);
  const result=s.inspect('observation-history',{station:'primary',limit:1});
  assert.equal(result.next,1);
  assert.equal(result.items[0].sensed_at,10);
  assert.equal(s.inspect('observation-history',{station:'primary',after:1}).items[0].counter,2);
});

test('同一启动代可刷新，切换后旧启动代不能再次激活', t=>{
  const s=setup(t);
  s.profile();
  const {observed}=s.enroll();
  s.time(11);
  s.observe('primary',{boot:'boot-b'});
  assert.throws(()=>s.evidence('primary',{boot:'boot-a'}),{code:'STALE'});
  assert.equal(s.inspect('observe-station',observed).replayed,true);
  const info=s.inspect('compare-observation',{station:'primary',counter:1});
  assert.equal(info.currentlyTrusted,false);
  assert.equal(info.matchingImage,true);
  assert.equal(s.dispatcher('station-report',{station:'primary'}).boot,'boot-b');
});

test('同一取证批次的最后一项错误会回滚先前停用及记录', t=>{
  const s=setup(t);
  s.run();
  s.enroll('backup');
  s.time(11);
  const reboot=s.evidence('primary',{boot:'boot-b'});
  const bad=s.evidence('backup');
  bad.payload.sensedAt=10;
  const items=[reboot,bad];
  assert.throws(()=>s.inspect('import-observations',{
    id:'batch-a',zone:'north',items,manifest:items.map(checksum),
  }),{code:'SIGNATURE'});
  assert.equal(s.dispatcher('permit-status',{reservation:'reservation-a'}).eligible,true);
  assert.equal(s.dispatcher('station-report',{station:'primary'}).counter,1);
  assert.deepEqual(s.inspect('observation-batches',{zone:'north'}).items,[]);
  const body={id:'batch-b',zone:'north',items:[reboot],manifest:[checksum(reboot)]};
  const imported=s.inspect('import-observations',body);
  assert.equal(imported.accepted,1);
  assert.equal(imported.outcomes[0].waiting,1);
  assert.equal(s.dispatcher('permit-status',{reservation:'reservation-a'}).eligible,false);
  s.reopenDesk();
  assert.equal(s.inspect('import-observations',body).batchReplay,true);
  const stored=s.inspect('observation-batch-info',{id:'batch-b'});
  assert.deepEqual(stored.result,imported);
});

test('配置新代需要新观测，隔离不能凭旧报告解除', t=>{
  const s=setup(t);
  s.run();
  s.time(11);
  const isolate=s.admin('isolate',{id:'incident-a',station:'primary',reason:'operator-hold'});
  assert.deepEqual(isolate,{id:'incident-a',marker:1,cancelled:0,waiting:1});
  assert.throws(()=>s.admin('clear-isolation',{id:'incident-a',counter:1}),{code:'TRUST'});
  const fresh=s.observe('primary');
  assert.equal(s.inspect('isolation-readiness',{id:'incident-a'}).eligible,true);
  assert.equal(s.admin('clear-isolation',{id:'incident-a',counter:fresh.payload.counter}).counter,2);
  assert.equal(s.inspect('isolation-page',{zone:'north'}).items.length,0);
  assert.equal(s.inspect('isolation-page',{zone:'north',openOnly:false}).items.length,1);
  s.time(12);
  s.profile({revision:2});
  assert.equal(s.dispatcher('station-report',{station:'primary'}).reasons.includes('observation-before-profile'),true);
  const page=s.inspect('profile-history',{profile:'north-profile',limit:1});
  assert.equal(page.next,1);
  assert.equal(page.items[0].retiredAt,12);
});

test('有效期结束的临界秒和外区访问都受到保护', t=>{
  const s=setup(t);
  s.profile({maxAge:5});
  s.enroll();
  s.request('a');
  s.time(14);
  assert.equal(s.dispatcher('allocate',{order:'a'})[0].eligible,true);
  s.time(15);
  assert.deepEqual(s.dispatcher('allocate',{order:'a'})[0].reasons,['observation-expired']);
  assert.throws(()=>s.execute('southern','station-report',{station:'primary'}),{code:'DENIED'});
  assert.throws(()=>s.execute('regional-audit','inspect'),{code:'DENIED'});
});
