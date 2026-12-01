import { mkdtempSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Desk } from '../app/desk.js';
import { Terminal } from '../terminal/simulator.js';
import { checksum } from '../core/proof.js';

export function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'reserve-test-'));
  const deskPath=join(root,'desk');
  let at=10;
  const clock=()=>at;
  const deskIdentity=Desk.create(deskPath,{name:'test-desk',admin:{id:'admin',organization:'safety'}},{clock});
  let desk=new Desk(deskPath,{clock});
  const terminalSet=new Map();
  const image=checksum('synthetic image edition 1');
  const features=['encrypted-cache','secure-start'];
  t.after(()=>{
    desk.close();
    for (const local of terminalSet.values()) local.close();
    rmSync(root,{recursive:true,force:true});
  });
  const execute=(person,verb,body={},operation)=>desk.execute(person,verb,body,{operation});
  const admin=(verb,body)=>execute('admin',verb,body);
  const dispatcher=(verb,body)=>execute('dispatch',verb,body);
  const inspect=(verb,body)=>execute('check',verb,body);
  const audit=(verb,body)=>execute('audit',verb,body);
  const owners=[
    ['dispatch','operations','dispatcher','north'],
    ['check','oversight','inspector','north'],
    ['check-next','oversight-two','inspector','north'],
    ['same','operations','inspector','north'],
    ['southern','south-operator','dispatcher','south'],
    ['regional-audit','district','auditor','south'],
    ['audit','assurance','auditor'],
  ];
  for (const [id,organization,role,zone] of owners) {
    admin('add-operator',{id,organization,role,...(zone?{zone}:{})});
  }

  function profile(values={}) {
    return admin('install-profile',{
      id:'north-profile',zone:'north',revision:1,features,image,maxAge:30,...values,
    });
  }

  function terminal(id,values={}) {
    const path=join(root,id);
    const terminal=Terminal.create(path,{station:id,desk:deskIdentity.name,public:deskIdentity.public});
    terminalSet.set(id,new Terminal(path));
    admin('enroll-station',{id,zone:'north',profile:'north-profile',public:terminal.public,capacity:8,...values});
    return terminal;
  }

  function evidence(id,values={},receivedAt=at) {
    return terminalSet.get(id).observe(receivedAt,{boot:'boot-a',image,features,...values});
  }

  function observe(id,values={}) {
    const signed=evidence(id,values);
    inspect('observe-station',signed);
    return signed;
  }

  function request(id,values={},confirmed=true) {
    dispatcher('open-order',{id,zone:'north',product:'diesel-demo',quantity:4,purpose:'exercise',due:100,...values});
    if (confirmed) inspect('confirm-order',{order:id});
  }

  const reserve=(id,order,station='primary',expires=35)=>dispatcher('reserve',{id,order,station,expires});
  const issue=id=>dispatcher('issue-permit',{reservation:id});
  const operate=(station,id,action='produce')=>desk.terminal('dispatch',terminalSet.get(station),{reservation:id,action});
  const runTerminal=(station,input)=>desk.terminal('dispatch',terminalSet.get(station),input);
  const record=result=>inspect('record-receipt',result.receipt);
  const reconcile=(id,decision)=>inspect('reconcile-receipt',{reservation:id,decision});
  const enroll=(id='primary',values={})=>{
    const registered=terminal(id,values);
    return {registered,observed:observe(id)};
  };
  const run=(opts={})=>{
    profile();
    const enrolled=enroll('primary',opts.station);
    request('initial',opts.order);
    reserve('reservation-a','initial');
    const permit=issue('reservation-a');
    return {enrolled,permit};
  };
  return {
    root,deskPath,deskIdentity,image,features,profile,terminal,evidence,observe,request,reserve,
    issue,operate,runTerminal,record,reconcile,enroll,run,execute,admin,dispatcher,inspect,audit,
    local(id){ return terminalSet.get(id); },
    time(value){ at=value; },
    db(){ return desk.db; },
    reopenDesk(){
      desk.close();
      desk=new Desk(deskPath,{clock});
    },
    reopenTerminal(id){
      terminalSet.get(id).close();
      terminalSet.set(id,new Terminal(join(root,id)));
    },
  };
}
