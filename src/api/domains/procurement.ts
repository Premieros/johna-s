import type { ApiResult } from '../types';
import type { RpcResult, ProcurementLineInput, ReceiveLineInput, RfqComparisonRow, PurchaseBackorderRow, PurchaseReceiptRow, SupplierEvaluationRow } from '@/lib/types';
import { rpc } from '../rpc';

type FiscalProcurementState = RpcResult & {mode?:'legacy'|'fiscal';ready?:boolean;business_date?:string;source_digest?:string|null};
type PendingProcurement = {operation_id:string;business_date:string;source_digest:string|null};
const pendingProcurement=new Map<string,PendingProcurement>();
function getFiscalProcurementState(p:{p_action:string;p_branch_id:string|null;p_document_id:string|null}):ApiResult<FiscalProcurementState>{return rpc('get_fiscal_procurement_rfq_state',p);}
function processFiscalProcurementAction(p:{p_operation_id:string;p_action:string;p_branch_id:string|null;p_document_id:string|null;p_business_date:string;p_expected_digest:string|null;p_payload:Record<string,unknown>}):ApiResult<RpcResult>{return rpc('process_fiscal_procurement_rfq_action',p);}
async function intentKey(action:string,branch:string|null,doc:string|null,payload:Record<string,unknown>) {
 const bytes=new TextEncoder().encode(JSON.stringify([action,branch,doc,payload]));
 const digest=await crypto.subtle.digest('SHA-256',bytes);
 return 'jonas-fiscal-procurement:'+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}
function readPending(key:string):PendingProcurement|null {
 try{const raw=sessionStorage.getItem(key);if(raw){const p=JSON.parse(raw) as PendingProcurement;if(typeof p.operation_id==='string'&&typeof p.business_date==='string'&&(p.source_digest===null||typeof p.source_digest==='string'))return p;}}catch{/* memory fallback */}
 return pendingProcurement.get(key)||null;
}
function savePending(key:string,p:PendingProcurement){try{sessionStorage.setItem(key,JSON.stringify(p));pendingProcurement.set(key,p);return true;}catch{return false;}}
function clearPending(key:string){pendingProcurement.delete(key);try{sessionStorage.removeItem(key);}catch{/* memory fallback */}}
async function fiscalOrLegacy<T extends RpcResult>(action:string,branch:string|null,doc:string|null,payload:Record<string,unknown>,legacy:()=>ApiResult<T>):ApiResult<T>{
 const state=await getFiscalProcurementState({p_action:action,p_branch_id:branch,p_document_id:doc});
 if(state.error)return {data:null,error:state.error};
 if(state.data?.success!==true)return {data:({success:false,error:state.data?.error||'FISCAL_PROCUREMENT_RFQ_NOT_READY'} as T),error:null};
 if(state.data.mode==='legacy')return legacy();
 if(state.data.mode!=='fiscal')return {data:({success:false,error:'FISCAL_PROCUREMENT_RFQ_NOT_READY'} as T),error:null};
 let key:string;
 try{key=await intentKey(action,branch,doc,payload);}catch{return {data:({success:false,error:'FISCAL_PROCUREMENT_RFQ_OPERATION_ID_REQUIRED'} as T),error:null};}
 let pending=readPending(key);
 if(!pending){
  if(state.data.ready!==true||!state.data.business_date)return {data:({success:false,error:state.data.error||'FISCAL_PROCUREMENT_RFQ_NOT_READY'} as T),error:null};
  pending={operation_id:crypto.randomUUID(),business_date:state.data.business_date,source_digest:state.data.source_digest??null};if(!savePending(key,pending))return {data:({success:false,error:'FISCAL_PROCUREMENT_RFQ_OPERATION_ID_REQUIRED'} as T),error:null};
 }
 const result=await processFiscalProcurementAction({p_operation_id:pending.operation_id,p_action:action,p_branch_id:branch,p_document_id:doc,p_business_date:pending.business_date,p_expected_digest:pending.source_digest,p_payload:payload});
 if(!result.error&&result.data)clearPending(key);
 return {data:result.data as T|null,error:result.error};
}

export const procurement = {
  createPurchaseRequest(p: { p_branch_id: string; p_supplier_id?: string | null; p_priority?: string; p_expected_date?: string | null; p_notes?: string | null; p_items?: ProcurementLineInput[] | null }): ApiResult<RpcResult & { request_id?: string; request_number?: string; items_added?: number }> { return rpc('create_purchase_request', p); },
  updatePurchaseRequestStatus(p: { p_request_id: string; p_status: string }): ApiResult<RpcResult> { return rpc('update_purchase_request_status', p); },
  createRfq(p: { p_branch_id: string; p_request_id?: string | null; p_due_date?: string | null; p_notes?: string | null; p_items?: ProcurementLineInput[] | null }): ApiResult<RpcResult & { rfq_id?: string; rfq_number?: string; items_added?: number }> { return fiscalOrLegacy('create_rfq',p.p_branch_id,null,{request_id:p.p_request_id??null,due_date:p.p_due_date??null,notes:p.p_notes??null,items:p.p_items??null},()=>rpc('create_rfq',p)); },
  updateRfqStatus(p: { p_rfq_id: string; p_status: string }): ApiResult<RpcResult> { return p.p_status==='sent'||p.p_status==='cancelled'?fiscalOrLegacy(p.p_status==='sent'?'send_rfq':'cancel_rfq',null,p.p_rfq_id,{},()=>rpc('update_rfq_status',p)):rpc('update_rfq_status',p); },
  recordSupplierQuotation(p: { p_rfq_id: string; p_supplier_id: string; p_valid_until?: string | null; p_delivery_days?: number | null; p_notes?: string | null; p_items: ProcurementLineInput[] }): ApiResult<RpcResult & { quotation_id?: string; quotation_number?: string; items_added?: number; total?: number }> { return fiscalOrLegacy('record_quote',null,p.p_rfq_id,{supplier_id:p.p_supplier_id,valid_until:p.p_valid_until??null,delivery_days:p.p_delivery_days??null,notes:p.p_notes??null,items:p.p_items},()=>rpc('record_supplier_quotation',p)); },
  selectSupplierQuotation(p: { p_quotation_id: string }): ApiResult<RpcResult> { return fiscalOrLegacy('select_quote',null,p.p_quotation_id,{},()=>rpc('select_supplier_quotation',p)); },
  getRfqComparison(p: { p_rfq_id: string }): ApiResult<RfqComparisonRow[]> { return rpc('get_rfq_comparison', p); },
  createPurchaseOrder(p: { p_branch_id: string; p_supplier_id: string; p_warehouse_id?: string | null; p_payment_method?: string; p_notes?: string | null; p_items?: ProcurementLineInput[] | null; p_quotation_id?: string | null }): ApiResult<RpcResult & { purchase_id?: string; invoice_number?: string; items_added?: number }> { return rpc('create_purchase_order', p); },
  getSelectedQuotationOrderState(p: { p_quotation_id:string; p_branch_id:string }): ApiResult<RpcResult & { ready?:boolean; already_created?:boolean; purchase_id?:string; invoice_number?:string; quotation_number?:string; supplier_id?:string; total?:number; warehouses?:{id:string;name:string}[]; source_digest?:string }> { return rpc('get_procurement_selected_quote_order_state',p); },
  processSelectedQuotationOrder(p: { p_quotation_id:string; p_branch_id:string; p_supplier_id:string; p_warehouse_id:string; p_payment_method:'cash'|'credit'; p_notes:string|null; p_source_digest:string }): ApiResult<RpcResult & { purchase_id?:string; invoice_number?:string; replay?:boolean }> { return fiscalOrLegacy('create_po',p.p_branch_id,p.p_quotation_id,{supplier_id:p.p_supplier_id,warehouse_id:p.p_warehouse_id,payment_method:p.p_payment_method,notes:p.p_notes,source_digest:p.p_source_digest},()=>rpc('process_procurement_selected_quote_order',p)); },
  updatePurchaseOrderStatus(p: { p_purchase_id: string; p_status: string }): ApiResult<RpcResult> { return ['submitted','approved','cancelled'].includes(p.p_status)?fiscalOrLegacy(p.p_status==='submitted'?'submit_po':p.p_status==='approved'?'approve_po':'cancel_po',null,p.p_purchase_id,{},()=>rpc('update_purchase_order_status',p)):rpc('update_purchase_order_status',p); },
  receivePurchaseOrder(p: { p_purchase_id: string; p_receipt_items: ReceiveLineInput[] }): ApiResult<RpcResult & { receipt_id?: string; receipt_number?: string; items_received?: number; fully_received?: boolean }> { return fiscalOrLegacy('receive_po',null,p.p_purchase_id,{items:p.p_receipt_items},()=>rpc('receive_purchase_order',p)); },
  getPurchaseBackorders(p: { p_branch_id?: string | null }): ApiResult<PurchaseBackorderRow[]> { return rpc('get_purchase_backorders', p); },
  getPurchaseReceipts(p: { p_branch_id?: string | null }): ApiResult<PurchaseReceiptRow[]> { return rpc('get_purchase_receipts', p); },
  getSupplierEvaluation(p: { p_branch_id?: string | null }): ApiResult<SupplierEvaluationRow[]> { return rpc('get_supplier_evaluation', p); },
};
