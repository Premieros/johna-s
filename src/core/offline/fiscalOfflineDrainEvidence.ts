import {openOfflineDb} from './offlineStorage';

// This is evidence from the current browser only. It cannot certify that every
// branch device has synchronized or that an absent legacy queue never existed.
const legacyKey='pos_offline_sales_queue_v1';
const operationKeyPattern=/^[A-Za-z0-9:_-]{16,128}$/;
const pendingSales=new Set(['pending','syncing','failed','blocked','dead_letter']);
const pendingOrders=new Set(['pending','syncing','failed']);
type LocalDrainRows={sales:unknown[];orders:unknown[];legacy:unknown[]};
export type FiscalLocalDrainEvidence={available:true;branchId:string;pendingSales:number;pendingLegacySales:number;unverifiedOrders:number;unknownScopeOrShape:number;unverifiedSyncedSales:number;receiptCandidateKeys:string[];localCandidateClear:boolean;localQueuesFrozen:false;wholeBranchVerified:false}|{available:false;branchId:string;reason:'LOCAL_OUTBOX_READ_FAILED';wholeBranchVerified:false};
const record=(x:unknown):Record<string,unknown>|null=>x!==null&&typeof x==='object'&&!Array.isArray(x)?x as Record<string,unknown>:null;
function branchOf(payload:Record<string,unknown>):string|null{
 const a=payload.p_branch_id,b=payload.branch_id;
 if(typeof a==='string'&&a&&typeof b==='string'&&b&&a!==b)return null;
 return typeof a==='string'&&a?a:typeof b==='string'&&b?b:null;
}
export function summarizeFiscalLocalDrain(branchId:string,actorId:string,rows:LocalDrainRows):FiscalLocalDrainEvidence{
 let pending=0,legacyPending=0,orders=0,unknown=0,unverified=0;const keys=new Set<string>();
 if(!branchId||!actorId)return {available:false,branchId,reason:'LOCAL_OUTBOX_READ_FAILED',wholeBranchVerified:false};
 for(const [kind,entries] of [['sale',rows.sales],['order',rows.orders],['legacy',rows.legacy]] as const){
  for(const value of entries){
   const row=record(value),payload=record(row?.payload),branch=payload&&branchOf(payload);
   if(!row||!payload||!branch){unknown++;continue;}
   if(branch!==branchId)continue;
   if(kind==='order'){
    if(typeof row.id!=='string'||!row.id||!(row.status==='synced'||pendingOrders.has(String(row.status))))unknown++;else orders++;
    continue;
   }
   if(kind==='sale'){
    if(typeof row.id!=='string'||!row.id||!(row.status==='synced'||pendingSales.has(String(row.status)))){unknown++;continue;}
    if(row.status!=='synced'){pending++;continue;}
   }else{
    if(typeof row.localId!=='string'||!row.localId||typeof row.synced!=='boolean'){unknown++;continue;}
    if(!row.synced){legacyPending++;continue;}
   }
   // Treat an old 'synced' flag only as a request for a branch- and actor-bound
   // server receipt lookup. Old legacy rows without an original actor stay unknown.
   const op=payload.p_client_operation_key;
   if(row.created_by_user_id!==actorId||typeof op!=='string'||!operationKeyPattern.test(op)){unverified++;continue;}
   keys.add(op);
  }
 }
 const receiptCandidateKeys=[...keys].sort();
 return {available:true,branchId,pendingSales:pending,pendingLegacySales:legacyPending,unverifiedOrders:orders,unknownScopeOrShape:unknown,unverifiedSyncedSales:unverified,receiptCandidateKeys,localCandidateClear:pending+legacyPending+orders+unknown+unverified===0,localQueuesFrozen:false,wholeBranchVerified:false};
}
function readBothStores(db:IDBDatabase):Promise<{sales:unknown[];orders:unknown[]}>{
 return new Promise((resolve,reject)=>{
  let tx:IDBTransaction;try{tx=db.transaction(['sales_queue','orders_queue'],'readonly');}catch(e){reject(e);return;}
  let sales:unknown[]|null=null,orders:unknown[]|null=null;
  tx.onerror=()=>reject(tx.error??new Error('OUTBOX_TRANSACTION_FAILED'));
  tx.onabort=()=>reject(tx.error??new Error('OUTBOX_TRANSACTION_ABORTED'));
  tx.oncomplete=()=>{if(!sales||!orders){reject(new Error('OUTBOX_READ_INCOMPLETE'));return;}resolve({sales,orders});};
  const sr=tx.objectStore('sales_queue').getAll(),or=tx.objectStore('orders_queue').getAll();
  sr.onerror=()=>reject(sr.error??new Error('OUTBOX_SALES_FAILED'));or.onerror=()=>reject(or.error??new Error('OUTBOX_ORDERS_FAILED'));
  sr.onsuccess=()=>{if(!Array.isArray(sr.result)){reject(new Error('OUTBOX_SALES_INVALID'));return;}sales=sr.result;};
  or.onsuccess=()=>{if(!Array.isArray(or.result)){reject(new Error('OUTBOX_ORDERS_INVALID'));return;}orders=or.result;};
 });
}
export async function readFiscalLocalDrainEvidence(branchId:string,actorId:string):Promise<FiscalLocalDrainEvidence>{
 try{
  if(typeof localStorage==='undefined')throw new Error('OUTBOX_LEGACY_UNAVAILABLE');
  const raw=localStorage.getItem(legacyKey),legacy:unknown=raw===null?[]:JSON.parse(raw);
  if(!Array.isArray(legacy))throw new Error('OUTBOX_LEGACY_INVALID');
  const modern=await readBothStores(await openOfflineDb());
  return summarizeFiscalLocalDrain(branchId,actorId,{...modern,legacy});
 }catch{return {available:false,branchId,reason:'LOCAL_OUTBOX_READ_FAILED',wholeBranchVerified:false};}
}
