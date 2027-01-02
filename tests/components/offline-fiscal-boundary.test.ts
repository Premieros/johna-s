import {afterAll,beforeEach,describe,expect,it,vi} from 'vitest';
import type {OfflineSaleQueueItem} from '@/core/offline/offlineStorage';
import {summarizeFiscalLocalDrain} from '@/core/offline/fiscalOfflineDrainEvidence';
import {isFiscalOfflineDateRequired,FISCAL_OFFLINE_DATE_REQUIRED} from '@/core/offline/fiscalOfflineBoundary';
const m=vi.hoisted(()=>({rows:[] as Array<OfflineSaleQueueItem&{created_by_user_id:string}>,user:'cashier',process:vi.fn(),read:vi.fn(),remove:vi.fn(),block:vi.fn(),retry:vi.fn()}));
vi.mock('@/api',()=>({pos:{processOfflineSaleIdempotent:(p:{p_reconcile_only:boolean})=>p.p_reconcile_only?m.read(p):m.process(p),reconcileOfflineSale:vi.fn()},supabase:{auth:{getSession:async()=>({data:{session:{user:{id:m.user}}},error:null})}}}));
vi.mock('@/core/offline/offlineStorage',()=>({
 getAllOfflineSales:async()=>m.rows,getPendingSalesCount:async()=>m.rows.length,subscribeToQueueChanges:()=>()=>{},
 updateOfflineSaleStatus:async(id:string,status:OfflineSaleQueueItem['status'])=>{const x=m.rows.find(r=>r.id===id);if(x)x.status=status;},
 scheduleOfflineSaleRetry:m.retry,blockOfflineSale:async(id:string,error:string)=>{m.block(id,error);const x=m.rows.find(r=>r.id===id);if(x){x.status='blocked';x.error=error;}},
 removeOfflineSale:async(id:string)=>{m.remove(id);m.rows=m.rows.filter(x=>x.id!==id);}
}));
import {offlineSyncEngine} from '@/core/offline/syncEngine';
import {offlinePosManager} from '@/features/pos/services/offlinePos';
import type {ProcessSalePayload} from '@/features/pos/services/payment';
const payload={p_invoice_number:'INV-000123',p_branch_id:'branch',p_warehouse_id:'warehouse',p_paid_amount:40,p_payment_method:'cash',p_client_operation_key:'original-key'} as ProcessSalePayload;
beforeEach(()=>{m.rows=[{id:'local',client_id:'original-key',invoice_number:payload.p_invoice_number,created_at:'2026-12-31T21:00:00Z',payload:{...payload},created_by_user_id:'cashier',status:'pending',retry_count:0}];m.user='cashier';m.process.mockReset().mockResolvedValue({data:{success:false,error:FISCAL_OFFLINE_DATE_REQUIRED,detail:'date required'},error:null});m.read.mockReset().mockResolvedValue({data:{success:false,error:FISCAL_OFFLINE_DATE_REQUIRED},error:null});m.remove.mockClear();m.block.mockClear();m.retry.mockClear();localStorage.clear();});
afterAll(()=>offlineSyncEngine.destroy());
describe('offline fiscal boundary retains original sale and reconciles only',()=>{
 it('retains original payload, never resubmits on forced check, and clears only durable cashier-scoped reconciliation',async()=>{
  expect(await offlineSyncEngine.syncAll({force:true})).toEqual({successCount:0,failedCount:1});
  const original={...m.rows[0].payload};
  expect(m.rows[0]).toMatchObject({status:'blocked',error:FISCAL_OFFLINE_DATE_REQUIRED,retry_count:0});
  expect(m.retry).not.toHaveBeenCalled();expect(m.process).toHaveBeenCalledOnce();
  await offlineSyncEngine.syncAll();expect(m.process).toHaveBeenCalledOnce();expect(m.read).toHaveBeenCalledOnce();
  m.user='other';await offlineSyncEngine.syncAll({force:true});expect(m.rows[0].error).toBe(FISCAL_OFFLINE_DATE_REQUIRED);expect(m.read).toHaveBeenCalledOnce();
  m.user='cashier';await offlineSyncEngine.syncAll({force:true});expect(m.process).toHaveBeenCalledOnce();expect(m.rows[0].payload).toEqual(original);expect(m.remove).not.toHaveBeenCalled();
  m.read.mockResolvedValueOnce({data:{success:true},error:null});
  await offlineSyncEngine.syncAll({force:true});expect(m.remove).not.toHaveBeenCalled();
  m.read.mockResolvedValueOnce({data:{success:true,sale_id:'durable-original'},error:null});
  expect(await offlineSyncEngine.syncAll({force:true})).toEqual({successCount:1,failedCount:0});
  expect(m.remove).toHaveBeenCalledOnce();expect(m.process).toHaveBeenCalledOnce();
 });
 it('retains fiscal-refused legacy queue, uses existing read-only RPC and requires durable sale ID',async()=>{
  offlinePosManager.enqueueSale(payload);
  await offlinePosManager.syncAllPending();
  expect(offlinePosManager.getQueue()[0].syncError).toBe(FISCAL_OFFLINE_DATE_REQUIRED);
  await offlinePosManager.syncAllPending();expect(m.process).toHaveBeenCalledOnce();expect(offlinePosManager.getPendingCount()).toBe(1);
  m.read.mockResolvedValueOnce({data:{success:true},error:null});
  await offlinePosManager.syncAllPending();expect(offlinePosManager.getPendingCount()).toBe(1);
  m.read.mockResolvedValueOnce({data:{success:true,sale_id:'durable-original'},error:null});
  await offlinePosManager.syncAllPending();expect(offlinePosManager.getPendingCount()).toBe(0);expect(m.process).toHaveBeenCalledOnce();
 });
 it('legacy actual cleanup persists an empty outbox across independent storage reads, not period readiness',async()=>{
  const key='legacy:qa-cleanup-123456';
  const row=offlinePosManager.enqueueSale({...payload,p_client_operation_key:key});
  expect(offlinePosManager.getQueue()).toEqual([expect.objectContaining({localId:row.localId,payload:expect.objectContaining({p_client_operation_key:key}),synced:false})]);
  m.process.mockResolvedValueOnce({data:{success:true,sale_id:'synthetic-response-only'},error:null});
  expect(await offlinePosManager.syncAllPending()).toMatchObject({success:1,failed:0});
  expect(m.process).toHaveBeenCalledWith(expect.objectContaining({p_client_operation_key:key,p_reconcile_only:false}));
  expect(JSON.parse(localStorage.getItem('pos_offline_sales_queue_v1')!)).toEqual([]);
  expect(offlinePosManager.getQueue()).toEqual([]);
  expect(summarizeFiscalLocalDrain('branch','cashier',{sales:[],orders:[],legacy:JSON.parse(localStorage.getItem('pos_offline_sales_queue_v1')!)})).toMatchObject({receiptCandidateKeys:[],localCandidateClear:true,wholeBranchVerified:false});
 });
 it('does not classify ordinary network or unrelated string as a fiscal date hold',()=>{
  expect(isFiscalOfflineDateRequired('network failed')).toBe(false);
  expect(isFiscalOfflineDateRequired('OTHER_FISCAL_OFFLINE_ORIGINAL_DATE_REQUIRED')).toBe(false);
  expect(isFiscalOfflineDateRequired('P0001: FISCAL_OFFLINE_ORIGINAL_DATE_REQUIRED')).toBe(true);
 });
});
