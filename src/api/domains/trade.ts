import type { ApiResult, PurchaseItemInput, RefundItemInput } from '../types';
import type { RpcResult } from '@/lib/types';
import { rpc } from '../rpc';

export const trade = {
  getFiscalPurchaseAdmissionState(p:{p_branch_id:string;p_item_type:'raw_material'|'product'|null;p_item_id:string|null;p_payment_method:string}):ApiResult<{success:boolean;error?:string;mode?:'legacy'|'fiscal';ready?:boolean;business_date?:string;item_type?:'raw_material'|'product';item_id?:string;unit_id?:string|null;unit_name?:string;eligible_cash_account_id?:string|null;eligible_cash_account_name?:string|null}>{return rpc('get_fiscal_purchase_admission_state',p);},
  processFiscalPurchase(p:{p_operation_id:string;p_branch_id:string;p_business_date:string;p_supplier_id:string;p_warehouse_id:string;p_treasury_id:string|null;p_invoice_number:string;p_item_type:'raw_material'|'product';p_item_id:string;p_unit_id:string|null;p_quantity:number;p_unit_cost:number;p_payment_method:'cash'|'credit'}):ApiResult<RpcResult&{replay?:boolean}>{return rpc('process_fiscal_purchase',p);},
  getFiscalProductPurchaseBatchAdmission(p:{p_branch_id:string;p_product_ids:string[];p_payment_method:string}):ApiResult<{success:boolean;error?:string;mode?:'legacy'|'fiscal';ready?:boolean;business_date?:string;items?:Array<{product_id:string;unit_id:string;unit_name:string}>;eligible_cash_account_id?:string|null;eligible_cash_account_name?:string|null}>{return rpc('get_fiscal_product_purchase_batch_admission',p);},
  processFiscalProductPurchaseBatch(p:{p_operation_id:string;p_branch_id:string;p_business_date:string;p_supplier_id:string;p_warehouse_id:string;p_treasury_id:string|null;p_invoice_number:string;p_items:Array<{product_id:string;unit_id:string;quantity:number;unit_cost:number}>;p_payment_method:'cash'|'credit'}):ApiResult<RpcResult&{replay?:boolean}>{return rpc('process_fiscal_product_purchase_batch',p);},
  getFiscalRawPurchaseBatchAdmission(p:{p_branch_id:string;p_raw_material_ids:string[];p_payment_method:string}):ApiResult<{success:boolean;error?:string;mode?:'legacy'|'fiscal';ready?:boolean;business_date?:string;items?:Array<{raw_material_id:string;unit_id:string;unit_name:string}>;eligible_cash_account_id?:string|null;eligible_cash_account_name?:string|null}>{return rpc('get_fiscal_raw_purchase_batch_admission',p);},
  processFiscalRawPurchaseBatch(p:{p_operation_id:string;p_branch_id:string;p_business_date:string;p_supplier_id:string;p_warehouse_id:string;p_treasury_id:string|null;p_invoice_number:string;p_items:Array<{raw_material_id:string;unit_id:string;quantity:number;unit_cost:number}>;p_payment_method:'cash'|'credit'}):ApiResult<RpcResult&{replay?:boolean}>{return rpc('process_fiscal_raw_purchase_batch',p);},
  nextDocumentNumber(p: { p_type: string }): ApiResult<RpcResult> { return rpc('next_purchase_document_number', p); },
  processPurchase(p: { p_invoice_number: string; p_supplier_id: string; p_branch_id: string | null; p_warehouse_id: string | null; p_subtotal: number; p_discount_amount: number; p_tax_amount: number; p_total: number; p_paid_amount: number; p_payment_method: string; p_status: string; p_notes: string | null; p_items: PurchaseItemInput[] }): ApiResult<RpcResult> {
    p = { ...p, p_paid_amount: p.p_payment_method === 'credit' ? 0 : p.p_paid_amount };
    return rpc('process_purchase', p);
  },
  updatePurchase(p: { p_purchase_id: string; p_supplier_id: string; p_warehouse_id: string | null; p_subtotal: number; p_discount_amount: number; p_tax_amount: number; p_total: number; p_paid_amount: number; p_payment_method: string; p_notes: string | null; p_items: PurchaseItemInput[] }): ApiResult<RpcResult & { previous_purchase_id?: string; previous_revision_number?: string }> {
    p = { ...p, p_paid_amount: p.p_payment_method === 'credit' ? 0 : p.p_paid_amount };
    return rpc('update_purchase_invoice', p);
  },
  deletePurchase(p: { p_purchase_id: string }): ApiResult<RpcResult> { return rpc('delete_purchase_invoice', p); },
  processPurchaseReturn(p: { p_purchase_id: string; p_items?: { purchase_item_id: string; quantity: number }[] | null; p_reason?: string | null }): ApiResult<RpcResult & { returned_amount?: number; fully_returned?: boolean }> { return rpc('process_purchase_return', p); },
  processRefund(p: { p_sale_id: string; p_items: RefundItemInput[]; p_reason: string | null }): ApiResult<RpcResult> { return rpc('process_refund', p); },
  archiveReturnedSale(p: { p_sale_id: string }): ApiResult<RpcResult & { archived?: boolean; sale_id?: string }> { return rpc('archive_returned_sale', p); },
};
