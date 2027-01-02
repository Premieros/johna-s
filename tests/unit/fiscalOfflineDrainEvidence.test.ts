import {beforeEach,describe,expect,it,vi} from 'vitest';
import {readFiscalLocalDrainEvidence,summarizeFiscalLocalDrain} from '../../src/core/offline/fiscalOfflineDrainEvidence';
import {openOfflineDb} from '../../src/core/offline/offlineStorage';
vi.mock('../../src/core/offline/offlineStorage',()=>({openOfflineDb:vi.fn()}));
const branch='branch-A',actor='cashier-A',key='sale:qa-original-123456';
const sale=(status:string,b=branch,a=actor,op=key)=>({id:'row',created_by_user_id:a,status,payload:{p_branch_id:b,p_client_operation_key:op}});
const legacy=(synced:boolean,b=branch)=>({localId:'legacy',synced,payload:{p_branch_id:b,p_client_operation_key:key}});
const order=(status:string,b=branch)=>({id:'hold',status,payload:{branch_id:b}});
describe('fiscal local outbox evidence never certifies every device',()=>{
 beforeEach(()=>vi.resetAllMocks());
 it('keeps all unresolved current and unknown-scope entries distinct, excludes explicit other branches',()=>{
  expect(summarizeFiscalLocalDrain(branch,actor,{sales:[sale('pending'),sale('syncing'),sale('failed'),sale('blocked'),sale('dead_letter'),sale('pending','branch-B'),sale('synced'),sale('synced',branch,'other-user'),{id:'unknown',status:'pending',payload:{}},{id:'bad',status:'unexpected',payload:{p_branch_id:branch}}],legacy:[legacy(false),legacy(false,'branch-B'),legacy(true)],orders:[order('pending'),order('synced'),order('pending','branch-B')]})).toEqual({available:true,branchId:branch,pendingSales:5,pendingLegacySales:1,unverifiedOrders:2,unknownScopeOrShape:2,unverifiedSyncedSales:2,receiptCandidateKeys:[key],localCandidateClear:false,localQueuesFrozen:false,wholeBranchVerified:false});
 });
 it('empty local stores and duplicate same-actor synced keys are only local candidates',()=>{
  expect(summarizeFiscalLocalDrain(branch,actor,{sales:[],legacy:[],orders:[]})).toMatchObject({localCandidateClear:true,localQueuesFrozen:false,wholeBranchVerified:false,receiptCandidateKeys:[]});
  expect(summarizeFiscalLocalDrain(branch,actor,{sales:[sale('synced'),sale('synced')],legacy:[],orders:[]})).toMatchObject({localCandidateClear:true,receiptCandidateKeys:[key],wholeBranchVerified:false});
  expect(summarizeFiscalLocalDrain(branch,actor,{sales:[{...sale('pending'),payload:{p_branch_id:branch,branch_id:'branch-B'}}],legacy:[],orders:[]})).toMatchObject({localCandidateClear:false,unknownScopeOrShape:1});
 });
 it('storage unavailable or malformed is not an empty queue',async()=>{
  vi.stubGlobal('localStorage',{getItem:()=>'{corrupt'});
  try{expect(await readFiscalLocalDrainEvidence(branch,actor)).toEqual({available:false,branchId:branch,reason:'LOCAL_OUTBOX_READ_FAILED',wholeBranchVerified:false});expect(openOfflineDb).not.toHaveBeenCalled();
   vi.stubGlobal('localStorage',{getItem:()=>null});vi.mocked(openOfflineDb).mockRejectedValue(new Error('blocked'));
   expect(await readFiscalLocalDrainEvidence(branch,actor)).toMatchObject({available:false,wholeBranchVerified:false});
  }finally{vi.unstubAllGlobals();}
 });
});
