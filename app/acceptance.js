import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Desk } from './desk.js';
import { Terminal } from '../terminal/simulator.js';
import { readInput } from './files.js';
import { checksum } from '../core/proof.js';
import { verifyCompletion } from '../assurance/transfer-proof.js';
import { verifySlice } from '../assurance/audit-slice.js';

const scenario=readInput(fileURLToPath(new URL('../fixtures/desk.json',import.meta.url)));
const root=mkdtempSync(join(tmpdir(),'reserve-demo-'));
const deskRoot=join(root,'desk');
let at=10;
let desk;
const terminals=new Map();
const clock=()=>at;
const image=checksum('approved simulated terminal image');
const run=(actor,op,input={},operation)=>desk.execute(actor,op,input,{operation});

function setup() {
  const identity=Desk.create(deskRoot,{name:scenario.name,admin:{id:'security',organization:'control-team'}},{clock});
  desk=new Desk(deskRoot,{clock});
  const operators=[
    {id:'dispatch',organization:'reserve-ops',role:'dispatcher',zone:scenario.zone},
    {id:'inspect',organization:'assurance',role:'inspector',zone:scenario.zone},
    {id:'audit',organization:'record-review',role:'auditor'},
  ];
  for (const operator of operators) run('security','add-operator',operator);
  run('security','install-profile',{
    id:scenario.profile,revision:1,zone:scenario.zone,image,features:scenario.features,maxAge:60,
  });
  const evidence=[];
  for (const station of scenario.stations) {
    const path=join(root,station);
    const init=Terminal.create(path,{station,desk:identity.name,public:identity.public});
    const terminal=new Terminal(path);
    terminals.set(station,terminal);
    run('security','enroll-station',{id:station,zone:scenario.zone,profile:scenario.profile,public:init.public,capacity:6});
    evidence.push(terminal.observe(at,{boot:'initial',image,features:scenario.features}));
  }
  const imported=run('inspect','import-observations',{
    id:'first-observations',zone:scenario.zone,items:evidence,manifest:evidence.map(checksum),
  });
  assert.equal(imported.accepted,2);
  return identity;
}

function request(id) {
  run('dispatch','open-order',{...scenario.order,id},'open-'+id);
  run('inspect','confirm-order',{order:id});
}

function reserve(id,order,station) {
  return run('dispatch','reserve',{id,order,station,expires:40});
}

function operate(station,id,action) {
  return desk.terminal('dispatch',terminals.get(station),{reservation:id,action});
}

function auditProof(identity) {
  let after=0;
  let prior='0'.repeat(64);
  let observed=0;
  do {
    const signed=run('audit','export-audit-slice',{after,limit:5});
    const segment=verifySlice({deskKey:identity.public,desk:identity.name,after,prior,signed});
    observed+=segment.entries.length;
    after=segment.through;
    prior=segment.prior;
    if (segment.next===null) break;
  } while (true);
  const inspect=run('audit','inspect');
  assert.equal(inspect.valid,true);
  assert.equal(observed,inspect.journal.sequence);
  return observed;
}

try {
  const identity=setup();
  request('reserve-request');
  at=12;
  reserve('on-primary','reserve-request','primary');
  run('dispatch','issue-permit',{reservation:'on-primary'});
  at=13;
  run('security','isolate',{id:'primary-stop',station:'primary',reason:'unsafe-configuration'});
  assert.equal(run('dispatch','permit-status',{reservation:'on-primary'}).eligible,false);
  assert.throws(()=>reserve('too-soon','reserve-request','reserve'),{code:'CONFLICT'});
  at=14;
  const unused=operate('primary','on-primary','confirm-unused');
  assert.equal(unused.document,null);
  desk.close();
  desk=new Desk(deskRoot,{clock});
  assert.deepEqual(operate('primary','on-primary','recover'),unused);
  run('inspect','record-receipt',unused.receipt);
  run('inspect','reconcile-receipt',{reservation:'on-primary',decision:'release-unused'});
  reserve('on-reserve','reserve-request','reserve');
  run('dispatch','issue-permit',{reservation:'on-reserve'});
  at=15;
  const actual=operate('reserve','on-reserve','produce');
  assert.equal(actual.document.quantity,4);
  assert.equal(actual.receipt.payload.document,checksum(actual.document));
  run('inspect','record-receipt',actual.receipt);
  run('inspect','reconcile-receipt',{reservation:'on-reserve',decision:'recognize-produced'});
  const signed=run('audit','export-completion',{reservation:'on-reserve'});
  const proof=verifyCompletion({signed,deskKey:identity.public,stationKey:terminals.get('reserve').identity.public,
    desk:identity.name,station:'reserve'});
  assert.equal(proof.state,'completed');
  assert.equal(run('dispatch','explain-reconciliation',{order:'reserve-request'}).outcomes.length,2);
  const observed=auditProof(identity);
  console.log(JSON.stringify({
    status:'验收通过',first:'unused-verified',backup:proof.station,document:proof.document,auditEntries:observed,
  },null,2));
} finally {
  for (const terminal of terminals.values()) terminal.close();
  desk?.close();
  rmSync(root,{recursive:true,force:true});
}
