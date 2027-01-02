import type { ApiResult } from '../types';
import type { RpcResult, LowStockAlertRow, StockValuationRow, StockValuationSummaryRow, ExpiringBatchRow, RawStockSummaryRow } from '@/lib/types';
import { rpc } from '../rpc';

type FiscalWasteAction='create'|'approve'|'reject';
type FiscalWasteOrigin='direct'|'approval_queue';
type FiscalWasteState=RpcResult & {mode?:'legacy'|'fiscal';ready?:boolean;business_date?:string;source_digest?:string|null};
type FiscalWasteResult=RpcResult & {waste_id?:string;replay?:boolean;recorded_value?:number|null;gl_posted?:boolean};
type WasteIntent={operation_id:string;business_date:string;source_digest:string|null};
function getFiscalProductWasteState(p:{p_action:FiscalWasteAction;p_branch_id:string|null;p_waste_id:string|null}):ApiResult<FiscalWasteState>{return rpc('get_fiscal_product_waste_state',p);}
function processFiscalProductWasteAction(p:{p_operation_id:string;p_action:FiscalWasteAction;p_origin:FiscalWasteOrigin;p_branch_id:string|null;p_waste_id:string|null;p_business_date:string;p_expected_digest:string|null;p_payload:Record<string,unknown>}):ApiResult<FiscalWasteResult>{return rpc('process_fiscal_product_waste_action',p);}
async function routeFiscalWasteAction(action:FiscalWasteAction,origin:FiscalWasteOrigin,branch:string|null,waste:string|null,payload:Record<string,unknown>):Promise<{handled:boolean;result?:FiscalWasteResult}>{
 const state=await getFiscalProductWasteState({p_action:action,p_branch_id:branch,p_waste_id:waste});
 if(state.error)throw new Error(state.error.message);
 if(state.data?.success!==true)return {handled:true,result:{success:false,error:state.data?.error||'FISCAL_PRODUCT_WASTE_NOT_READY'}};
 if(state.data.mode==='legacy')return {handled:false};
 if(state.data.mode!=='fiscal')return {handled:true,result:{success:false,error:'FISCAL_PRODUCT_WASTE_NOT_READY'}};
 let key:string,pending:WasteIntent|null=null;
 try{
  const h=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([action,origin,branch,waste,payload])));
  key='jonas-fiscal-waste:'+Array.from(new Uint8Array(h),x=>x.toString(16).padStart(2,'0')).join('');
  const raw=sessionStorage.getItem(key);
  if(raw){pending=JSON.parse(raw) as WasteIntent;if(typeof pending.operation_id!=='string'||typeof pending.business_date!=='string'||!(pending.source_digest===null||typeof pending.source_digest==='string'))throw Error('Invalid retry');}
  else{
   if(state.data.ready!==true||!state.data.business_date)return {handled:true,result:{success:false,error:state.data.error||'FISCAL_PRODUCT_WASTE_NOT_READY'}};
   pending={operation_id:crypto.randomUUID(),business_date:state.data.business_date,source_digest:state.data.source_digest??null};sessionStorage.setItem(key,JSON.stringify(pending));
  }
 }catch{return {handled:true,result:{success:false,error:'FISCAL_PRODUCT_WASTE_OPERATION_ID_REQUIRED'}};}
 if(!pending)return {handled:true,result:{success:false,error:'FISCAL_PRODUCT_WASTE_OPERATION_ID_REQUIRED'}};
 const result=await processFiscalProductWasteAction({p_operation_id:pending.operation_id,p_action:action,p_origin:origin,p_branch_id:branch,p_waste_id:waste,p_business_date:pending.business_date,p_expected_digest:pending.source_digest,p_payload:payload});
 if(result.error)throw new Error(result.error.message);
 if(result.data)try{sessionStorage.removeItem(key);}catch{/* server receipt still guards exact retry */}
 return {handled:true,result:result.data||{success:false,error:'FISCAL_PRODUCT_WASTE_FAILED'}};
}
export type FiscalRawDirectAdjustmentState={success:boolean;mode?:'legacy'|'fiscal';ready?:boolean;error?:string;business_date?:string;branch_id?:string;warehouse_id?:string;raw_material_id?:string;unit_id?:string;unit_name?:string;recorded_quantity?:number;approved_unit_cost?:number;price_source?:string;price_at?:string;price_source_digest?:string;stock_digest?:string;decrease_supported?:boolean};
type TransferRequestInput = { p_from_warehouse_id: string; p_to_warehouse_id: string; p_branch_id: string; p_items: { item_type: 'raw_material'; item_id: string; destination_item_id: string; quantity: number; unit_cost: number }[]; p_reason: string | null; p_notes: string | null };
type TransferRequestState={success:boolean;mode?:'legacy'|'fiscal';ready?:boolean;business_date?:string;error?:string};
function getFiscalTransferRequestState(p:{p_branch_id:string;p_from_warehouse_id:string;p_to_warehouse_id:string;p_items:TransferRequestInput['p_items']}):ApiResult<TransferRequestState>{return rpc('get_fiscal_transfer_request_state',p);}
function processFiscalTransferRequest(p:{p_operation_id:string;p_business_date:string;p_branch_id:string;p_from_warehouse_id:string;p_to_warehouse_id:string;p_items:TransferRequestInput['p_items'];p_reason:string|null;p_notes:string|null}):ApiResult<RpcResult>{return rpc('process_fiscal_transfer_request',p);}
async function createDatedTransferRequest(p:TransferRequestInput):ApiResult<RpcResult>{
  const state=await getFiscalTransferRequestState({p_branch_id:p.p_branch_id,p_from_warehouse_id:p.p_from_warehouse_id,p_to_warehouse_id:p.p_to_warehouse_id,p_items:p.p_items});
  if(state.error||state.data?.success!==true)return {data:{success:false,error:state.data?.error||'FISCAL_TRANSFER_PREFLIGHT_UNAVAILABLE'},error:null};
  if(state.data.mode==='legacy')return rpc('create_warehouse_transfer',p);
  if(state.data.mode!=='fiscal'||state.data.ready!==true||!state.data.business_date)return {data:{success:false,error:state.data.error||'FISCAL_TRANSFER_REQUEST_NOT_READY'},error:null};
  let storageKey:string,operation:{id:string;date:string};
  try{
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(p)));
    storageKey='fiscal.transfer.request.'+Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
    const prior=sessionStorage.getItem(storageKey);
    operation=prior?JSON.parse(prior) as {id:string;date:string}:{id:crypto.randomUUID(),date:state.data.business_date};
    if(!operation.id||!operation.date)throw new Error('invalid stored operation');
    sessionStorage.setItem(storageKey,JSON.stringify(operation));
  }catch{return {data:{success:false,error:'FISCAL_TRANSFER_INTENT_STORAGE_REQUIRED'},error:null};}
  const result=await processFiscalTransferRequest({p_operation_id:operation.id,p_business_date:operation.date,...p});
  if(!result.error&&result.data?.success===true){try{sessionStorage.removeItem(storageKey);}catch{/* confirmed by server */}}
  return result;
}
type PendingTransferLine={id:string;quantity:number};
type ReviseTransferInput={p_transfer_id:string;p_original_items:PendingTransferLine[];p_items:PendingTransferLine[]};
type RejectTransferInput={p_transfer_id:string;p_reason:string|null};
function legacyReviseTransfer(p:ReviseTransferInput):ApiResult<RpcResult>{return rpc('revise_pending_warehouse_transfer',p);}
function legacyRejectTransfer(p:RejectTransferInput):ApiResult<RpcResult>{return rpc('reject_warehouse_transfer',p);}
function getFiscalTransferPendingState(p:{p_transfer_id:string;p_action:'revise'|'reject'}):ApiResult<TransferRequestState>{return rpc('get_fiscal_transfer_pending_state',p);}
function processFiscalTransferPendingAction(p:{p_operation_id:string;p_business_date:string;p_transfer_id:string;p_action:'revise'|'reject';p_original_items:PendingTransferLine[]|null;p_items:PendingTransferLine[]|null;p_reason:string|null}):ApiResult<RpcResult>{return rpc('process_fiscal_transfer_pending_action',p);}
async function routeFiscalPendingAction(action:'revise'|'reject',transferId:string,original:PendingTransferLine[]|null,items:PendingTransferLine[]|null,reason:string|null,legacy:()=>ApiResult<RpcResult>):ApiResult<RpcResult>{
  const state=await getFiscalTransferPendingState({p_transfer_id:transferId,p_action:action});
  if(state.error||state.data?.success!==true)return {data:{success:false,error:state.data?.error||'FISCAL_TRANSFER_PREFLIGHT_UNAVAILABLE'},error:null};
  if(state.data.mode==='legacy')return legacy();
  if(state.data.mode!=='fiscal'||state.data.ready!==true||!state.data.business_date)return {data:{success:false,error:state.data.error||'FISCAL_TRANSFER_REQUEST_NOT_READY'},error:null};
  const payload={p_transfer_id:transferId,p_action:action,p_original_items:original,p_items:items,p_reason:reason};
  let storageKey:string,operation:{id:string;date:string};
  try{
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(payload)));
    storageKey='fiscal.transfer.pending.'+Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
    const prior=sessionStorage.getItem(storageKey);
    operation=prior?JSON.parse(prior) as {id:string;date:string}:{id:crypto.randomUUID(),date:state.data.business_date};
    if(!operation.id||!operation.date)throw new Error('invalid stored operation');
    sessionStorage.setItem(storageKey,JSON.stringify(operation));
  }catch{return {data:{success:false,error:'FISCAL_TRANSFER_INTENT_STORAGE_REQUIRED'},error:null};}
  const result=await processFiscalTransferPendingAction({p_operation_id:operation.id,p_business_date:operation.date,...payload});
  if(!result.error&&result.data?.success===true){try{sessionStorage.removeItem(storageKey);}catch{/* confirmed by server */}}
  return result;
}
type StockCountInputItem = {
  product_id?: string | null;
  raw_material_id?: string | null;
  counted_quantity: number | null;
  reason: string | null;
  unit_cost?: number;
};

type CountDocumentResult=RpcResult & {stock_count_id?:string;count_number?:string;items_added?:number};
type CountDocumentAction='create'|'submit'|'approve'|'reject';
type CountDocumentState={success:boolean;mode?:'legacy'|'fiscal';ready?:boolean;business_date?:string;error?:string};
type CountDocumentInput={p_action:CountDocumentAction;p_branch_id:string|null;p_warehouse_id:string|null;p_count_id:string|null;p_count_type:string|null;p_items:StockCountInputItem[]|null;p_notes:string|null;p_reason:string|null};
type CountCreateInput={p_branch_id:string;p_warehouse_id:string;p_count_type:string;p_notes:string|null;p_items:StockCountInputItem[]|null};
function legacyCountCreate(p:CountCreateInput):ApiResult<CountDocumentResult>{return rpc('create_stock_count',p);}
function legacyCountSubmit(p:{p_stock_count_id:string}):ApiResult<RpcResult>{return rpc('submit_stock_count',p);}
function legacyCountApprove(p:{p_stock_count_id:string}):ApiResult<RpcResult>{return rpc('approve_stock_count',p);}
function legacyCountReject(p:{p_stock_count_id:string;p_reason:string|null}):ApiResult<RpcResult>{return rpc('reject_stock_count',p);}
function getFiscalCountDocumentState(p:{p_action:CountDocumentAction;p_branch_id:string|null;p_warehouse_id:string|null;p_count_id:string|null;p_count_type:string|null;p_items:StockCountInputItem[]|null}):ApiResult<CountDocumentState>{return rpc('get_fiscal_count_document_state',p);}
function processFiscalCountDocumentAction(p:{p_operation_id:string;p_business_date:string;p_action:CountDocumentAction;p_branch_id:string|null;p_warehouse_id:string|null;p_count_id:string|null;p_count_type:string|null;p_items:StockCountInputItem[]|null;p_notes:string|null;p_reason:string|null}):ApiResult<CountDocumentResult>{return rpc('process_fiscal_count_document_action',p);}
async function routeCountDocument(payload:CountDocumentInput,legacy:()=>ApiResult<CountDocumentResult>):ApiResult<CountDocumentResult>{
 const {p_notes:notes,p_reason:reason,...check}=payload;void notes;void reason;
 const state=await getFiscalCountDocumentState(check);
 if(state.error||state.data?.success!==true)return {data:{success:false,error:state.data?.error||'FISCAL_COUNT_DOCUMENT_PREFLIGHT_UNAVAILABLE'},error:null};
 if(state.data.mode==='legacy')return legacy();
 if(state.data.mode!=='fiscal'||state.data.ready!==true||!state.data.business_date)return {data:{success:false,error:state.data.error||'FISCAL_COUNT_DOCUMENT_NOT_READY'},error:null};
 let storageKey:string,operation:{id:string;date:string};
 try{
   const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(payload)));
   storageKey='fiscal.count.document.'+Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
   const prior=sessionStorage.getItem(storageKey);
   operation=prior?JSON.parse(prior) as {id:string;date:string}:{id:crypto.randomUUID(),date:state.data.business_date};
   if(!operation.id||!operation.date)throw new Error('invalid stored operation');
   sessionStorage.setItem(storageKey,JSON.stringify(operation));
 }catch{return {data:{success:false,error:'FISCAL_COUNT_DOCUMENT_INTENT_STORAGE_REQUIRED'},error:null};}
 const result=await processFiscalCountDocumentAction({p_operation_id:operation.id,p_business_date:operation.date,...payload});
 if(!result.error&&result.data?.success===true){try{sessionStorage.removeItem(storageKey);}catch{/* confirmed by server */}}
 return result;
}
function routeExistingCount(action:Exclude<CountDocumentAction,'create'>,countId:string,reason:string|null,legacy:()=>ApiResult<RpcResult>):ApiResult<RpcResult>{
 return routeCountDocument({p_action:action,p_branch_id:null,p_warehouse_id:null,p_count_id:countId,p_count_type:null,p_items:null,p_notes:null,p_reason:reason},legacy);
}

export const inventory = {
  routeFiscalWasteAction,
  getRawMaterialStockSummary(p: { p_branch_id: string | null; p_offset: number; p_limit: number }): ApiResult<RawStockSummaryRow[]> { return rpc('get_raw_material_stock_summary', p); },
  adjustStock(p: { p_inventory_id: string; p_new_quantity: number; p_reason: string | null }): ApiResult<RpcResult> { return rpc('adjust_stock', p); },
  getFiscalRawDirectAdjustmentState(p:{p_branch_id:string;p_warehouse_id:string;p_raw_material_id:string},signal?:AbortSignal):ApiResult<FiscalRawDirectAdjustmentState>{return rpc('get_fiscal_raw_direct_adjustment_state',p,signal);},
  processFiscalRawDirectAdjustment(p:{p_operation_id:string;p_branch_id:string;p_warehouse_id:string;p_raw_material_id:string;p_unit_id:string;p_business_date:string;p_expected_quantity:number;p_new_quantity:number;p_price_source_digest:string;p_stock_digest:string;p_reason:string},signal?:AbortSignal):ApiResult<RpcResult&{replay?:boolean;operation_id?:string;recorded_quantity?:number;approved_unit_cost?:number;quantity_delta?:number;movement_value?:number}>{return rpc('process_fiscal_raw_direct_adjustment',p,signal);},
  adjustRawStock(p: { p_raw_material_id: string; p_branch_id: string; p_new_quantity: number; p_reason: string | null }): ApiResult<RpcResult> { return rpc('adjust_raw_stock', p); },
  createTransfer(p:TransferRequestInput):ApiResult<RpcResult> {return createDatedTransferRequest(p);},
  revisePendingTransfer(p:ReviseTransferInput):ApiResult<RpcResult>{return routeFiscalPendingAction('revise',p.p_transfer_id,p.p_original_items,p.p_items,null,()=>legacyReviseTransfer(p));},
  approveTransfer(p: { p_transfer_id: string }): ApiResult<RpcResult> { return rpc('approve_warehouse_transfer', p); },
  approvePreviewedTransfer(p: { p_transfer_id: string; p_expected_items: { id: string; raw_material_id: string | null; destination_raw_material_id: string | null; product_id: string | null; quantity: number }[] }): ApiResult<RpcResult> { return rpc('approve_previewed_warehouse_transfer', p); },
  rejectTransfer(p:RejectTransferInput):ApiResult<RpcResult>{return routeFiscalPendingAction('reject',p.p_transfer_id,null,null,p.p_reason,()=>legacyRejectTransfer(p));},
  createStockCount(p:CountCreateInput):ApiResult<CountDocumentResult>{return routeCountDocument({p_action:'create',p_count_id:null,p_reason:null,...p},()=>legacyCountCreate(p));},
  addStockCountItem(p: { p_stock_count_id: string; p_product_id: string; p_counted_quantity?: number | null; p_reason?: string | null }): ApiResult<RpcResult> { return rpc('add_stock_count_item', p); },
  updateStockCountItem(p: { p_stock_count_id: string; p_product_id: string; p_counted_quantity: number | null; p_reason?: string | null }): ApiResult<RpcResult> { return rpc('update_stock_count_item', p); },
  removeStockCountItem(p: { p_stock_count_id: string; p_product_id: string }): ApiResult<RpcResult> { return rpc('remove_stock_count_item', p); },
  submitStockCount(p: { p_stock_count_id: string }): ApiResult<RpcResult> { return routeExistingCount('submit',p.p_stock_count_id,null,()=>legacyCountSubmit(p)); },
  approveStockCount(p: { p_stock_count_id: string }): ApiResult<RpcResult> { return routeExistingCount('approve',p.p_stock_count_id,null,()=>legacyCountApprove(p)); },
  rejectStockCount(p: { p_stock_count_id: string; p_reason: string | null }): ApiResult<RpcResult> { return routeExistingCount('reject',p.p_stock_count_id,p.p_reason,()=>legacyCountReject(p)); },
  applyStockCount(p: { p_stock_count_id: string }): ApiResult<RpcResult & { items_applied?: number }> { return rpc('apply_stock_count', p); },
  addInventoryBatch(p: { p_product_id: string; p_warehouse_id: string; p_branch_id: string; p_quantity: number; p_unit_cost?: number; p_batch_number?: string | null; p_production_date?: string | null; p_expiry_date?: string | null; p_source_type?: string; p_notes?: string | null }): ApiResult<RpcResult> { return rpc('add_inventory_batch', p); },
  getLowStockAlerts(p: { p_branch_id?: string | null; p_warehouse_id?: string | null }): ApiResult<LowStockAlertRow[]> { return rpc('get_low_stock_alerts', p); },
  getLowStockSummary(p: { p_branch_id?: string | null; p_warehouse_id?: string | null }): ApiResult<{ out_count?: number; low_count?: number; ok_count?: number }> { return rpc('get_low_stock_summary', p); },
  getStockValuation(p: { p_branch_id?: string | null; p_warehouse_id?: string | null }): ApiResult<StockValuationRow[]> { return rpc('get_stock_valuation', p); },
  getStockValuationSummary(p: { p_branch_id?: string | null; p_warehouse_id?: string | null }): ApiResult<StockValuationSummaryRow[]> { return rpc('get_stock_valuation_summary', p); },
  getExpiringBatches(p: { p_branch_id?: string | null; p_warehouse_id?: string | null; p_horizon_days?: number }): ApiResult<ExpiringBatchRow[]> { return rpc('get_expiring_batches', p); },
};
