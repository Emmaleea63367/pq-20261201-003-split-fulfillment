import { canonical, code, ensure,shape } from '../core/input.js';
import { checksum } from '../core/proof.js';
import { Store } from '../core/store.js';
import { actor,addOperator,disableOperator } from '../core/roles.js';
import { audit,checkpoint } from '../assurance/journal.js';
import { installProfile } from '../terminal/profiles.js';
import { enrollStation,registerObservation } from '../terminal/evidence.js';
import { openOrder,confirmOrder } from '../dispatch/orders.js';
import { allocationOptions,reserve,cancelHeld } from '../dispatch/reservations.js';
import { issuePermit } from '../dispatch/permit.js';
import { recordReceipt,reconcileReceipt } from '../dispatch/receipts.js';
import { recordShareEntry,reconcileShareEntry } from '../dispatch/share-receipts.js';
import { orderAccount } from '../dispatch/shares.js';
import { closeOrder,runAtTerminal,sweep } from '../dispatch/lifecycle.js';
import { clearIsolation,isolate,refreshAfterObservation,refreshAfterProfile,retireStation } from '../assurance/isolation.js';
import { cases,inspect,stationReport,traceReservation } from '../assurance/inspection.js';

import { importInfo,importObservations,importPage } from '../terminal/imports.js';
import { stationAssignments,workQueue,zoneCapacity } from '../dispatch/queue.js';
import { observationHistory,compareObservation,profileHistory } from '../terminal/diagnostics.js';
import { explainReconciliation,zoneAssurance } from '../dispatch/review-summary.js';
import { exportCompletion,exportOrderCompletion } from '../assurance/transfer-proof.js';

import { exportSlice } from '../assurance/audit-slice.js';
import { exportValidDispatch,permitStatus } from '../dispatch/permit-status.js';

import { replaceReviewer,stopReviewerOrders } from '../assurance/reviewer-stop.js';

import { isolationPage,isolationReadiness } from '../assurance/isolation-report.js';

const mutate=(roles,run)=>({roles,run,write:true});
const inquire=(roles,run)=>({roles,run,write:false});
const regional=['dispatcher','inspector','security'];
const all=[...regional,'auditor'];
const cmds=Object.freeze(Object.assign(Object.create(null),{
  'add-operator':mutate(['security'],addOperator),
  'disable-operator':mutate(['security'],(db,person,at,input)=>{
    const result=disableOperator(db,person,at,input);
    const stopped=stopReviewerOrders(db,person,at,result);
    return {...result,...stopped};
  }),
  'replace-reviewer':mutate(['inspector'],replaceReviewer),
  'install-profile':mutate(['security'],(db,person,at,input)=>
    refreshAfterProfile(db,person,at,installProfile(db,person,at,input))),
  'enroll-station':mutate(['security'],enrollStation),
  'observe-station':mutate(['security','inspector'],(db,person,at,input)=>
    refreshAfterObservation(db,person,at,registerObservation(db,person,at,input))),
  'import-observations':mutate(['security','inspector'],importObservations),
  'observation-batch-info':inquire(all,importInfo),
  'observation-batches':inquire(all,importPage),
  'work-queue':inquire(all,workQueue),
  'order-account':inquire(all,orderAccount),
  'zone-capacity':inquire(all,zoneCapacity),
  'station-assignments':inquire(all,stationAssignments),
  'observation-history':inquire(all,observationHistory),
  'compare-observation':inquire(all,compareObservation),
  'profile-history':inquire(all,profileHistory),
  'explain-reconciliation':inquire(all,explainReconciliation),
  'zone-assurance':inquire(all,zoneAssurance),
  'export-completion':inquire(all,exportCompletion),
  'retire-station':mutate(['security'],retireStation),
  'isolate':mutate(['security'],isolate),
  'isolation-readiness':inquire(all,isolationReadiness),
  'isolation-page':inquire(all,isolationPage),
  'clear-isolation':mutate(['security'],clearIsolation),
  'open-order':mutate(['dispatcher'],openOrder),
  'confirm-order':mutate(['inspector'],confirmOrder),
  'close-order':mutate(['dispatcher'],closeOrder),
  'allocate':inquire(regional,allocationOptions),
  'permit-status':inquire(all,permitStatus),
  'export-permit':inquire(regional,exportValidDispatch),
  'export-audit-slice':inquire(['auditor'],exportSlice),
  'reserve':mutate(['dispatcher'],reserve),
  'cancel-held':mutate(['dispatcher'],cancelHeld),
  'issue-permit':mutate(['dispatcher'],issuePermit),
  'record-receipt':mutate(regional,recordReceipt),
  'reconcile-receipt':mutate(['inspector'],reconcileReceipt),
  'record-share-entry':mutate(regional,recordShareEntry),
  'reconcile-share-entry':mutate(['inspector'],reconcileShareEntry),
  'export-order-completion':inquire(all,exportOrderCompletion),
  'sweep':mutate(regional,sweep),
  'station-report':inquire(all,stationReport),
  'reservation-status':inquire(all,traceReservation),
  'review-cases':inquire(all,cases),
  'inspect':inquire(['security','auditor'],inspect),
  'audit':inquire(['auditor'],(db,person,_at,input)=>{
    ensure(person.zone===null,'DENIED','完整审计日志需要跨区域权限');
    shape(input,[],['after','limit','entity']);
    return audit(db,input);
  }),
  'audit-checkpoint':inquire(['auditor'],(db,person,at,input)=>{
    ensure(person.zone===null,'DENIED','签发全库检查点需要跨区域权限');
    shape(input,[]);
    return checkpoint(db,at);
  }),
}));

export const deskCommands=Object.keys(cmds).sort();

export class Desk {
  constructor(root,{clock}={}) {
    this.db=new Store(root,clock);
  }

  static create(root,input,{clock}={}) {
    shape(input,['name','admin']);
    const name=code(input.name,'调度台');
    shape(input.admin,['id','organization']);
    const admin={id:code(input.admin.id),organization:code(input.admin.organization),role:'security'};
    const db=Store.initialize(root,name,clock);
    try {
      db.transaction(false,()=>addOperator(db,{id:'local-bootstrap'},db.at(),admin));
      return db.identity;
    } finally {
      db.close();
    }
  }

  get identity() { return this.db.identity; }

  close() { this.db.close(); }

  execute(operator,verb,input={},options={}) {
    const entry=cmds[verb];
    ensure(entry,'INPUT','操作未注册');
    const operation=options.operation===undefined?null:code(options.operation,'幂等操作号');
    ensure(!operation||entry.write,'INPUT','查询不需要幂等操作号');
    return this.db.transaction(!entry.write,()=>{
      const person=actor(this.db,operator,entry.roles);
      const at=this.db.at();
      const bodyHash=operation?checksum(input):null;
      if (operation) {
        const prior=this.db.get('SELECT * FROM operation_results WHERE id=?',operation);
        if (prior) {
          ensure(prior.operator===operator&&prior.action===verb&&prior.body_hash===bodyHash,
            'CONFLICT','幂等操作号已绑定另一来件');
          return JSON.parse(prior.result);
        }
      }
      const result=entry.run(this.db,person,at,input);
      if (operation) this.db.change('INSERT INTO operation_results VALUES(?,?,?,?,?)',
        operation,operator,verb,bodyHash,canonical(result));
      return result;
    });
  }

  terminal(operator,terminal,input) {
    return this.db.transaction(false,()=>{
      const person=actor(this.db,operator,['dispatcher']);
      return runAtTerminal(this.db,person,this.db.at(),terminal,input);
    });
  }
}
