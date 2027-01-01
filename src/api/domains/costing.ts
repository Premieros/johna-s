import type { ApiResult } from '../types';
import type { CostingOverviewRow, ProductCostingDetail, CostHistoryRow, SupplierPriceImpactRow, OrderMarginRow, RawMaterialCostOverviewRow, RawMaterialCostHistoryRow } from '@/lib/types';
import { rpc } from '../rpc';
import { supabase } from '@/lib/supabase';

type CostingSalesSummary = {
  sales_count: number;
  net_sales: number;
  cogs: number;
  ratio: number;
};

export type RawConsumptionCostBreakdownRow = {
  raw_material_id: string;
  raw_material_name: string;
  raw_material_code: string | null;
  unit_name: string;
  consumed_quantity: number;
  actual_quantity: number;
  estimated_quantity: number;
  actual_cost: number;
  estimated_cost: number;
  displayed_cost: number;
  pricing_basis?: 'latest_approved';
  price_missing?: boolean;
};

export type HistoricalSaleCostEstimate = {
  sale_id: string;
  estimated_cost: number;
  priced_movements: number;
  unpriced_movements: number;
};

type RawPriceInput={p_raw_material_id:string;p_branch_id:string;p_unit_cost:number;p_note?:string|null};
type RawPriceResult={success:boolean;error?:string;permission?:string;event_id?:string;reference_number?:string;unit_cost?:number;source?:'pricing';priced_at?:string;replay?:boolean};
type PendingRawPrice={operation_id:string;business_date:string;source_digest:string};
type FiscalRawPriceState={success:boolean;mode?:'legacy'|'fiscal';ready?:boolean;business_date?:string;source_digest?:string;error?:string};
function getFiscalRawPriceState(p:{p_branch_id:string;p_raw_material_id:string}):ApiResult<FiscalRawPriceState>{return rpc('get_fiscal_raw_price_state',p);}
function processFiscalRawPrice(p:{p_operation_id:string;p_branch_id:string;p_raw_material_id:string;p_business_date:string;p_source_digest:string;p_unit_cost:number;p_note:string|null}):ApiResult<RawPriceResult>{return rpc('process_fiscal_raw_price',p);}

async function rawPriceIntentKey(p:RawPriceInput){
 const {data,error}=await supabase.auth.getSession();const actor=data.session?.user.id;if(error||!actor)throw new Error('FISCAL_RAW_PRICE_ACTOR_REQUIRED');
 const bytes=new TextEncoder().encode(JSON.stringify([actor,p.p_branch_id,p.p_raw_material_id,p.p_unit_cost,p.p_note?.trim()||null]));
 const digest=await crypto.subtle.digest('SHA-256',bytes);
 return 'jonas-fiscal-raw-price:'+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}
async function setRawPrice(p:RawPriceInput):ApiResult<RawPriceResult>{
 const direct:Awaited<ApiResult<RawPriceResult>>=await rpc('set_raw_material_price', p);
 const refusal=direct.error?.message||direct.data?.error||'';
 if(!refusal.includes('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT'))return direct;
 let key:string;
 try{key=await rawPriceIntentKey(p);}catch{return {data:{success:false,error:'FISCAL_RAW_PRICE_OPERATION_ID_REQUIRED'},error:null};}
 let pending:PendingRawPrice|null=null;
 try{const raw=sessionStorage.getItem(key);if(raw){const item=JSON.parse(raw) as PendingRawPrice;if(typeof item.operation_id==='string'&&typeof item.business_date==='string'&&typeof item.source_digest==='string')pending=item;}}
 catch{return {data:{success:false,error:'FISCAL_RAW_PRICE_OPERATION_ID_REQUIRED'},error:null};}
 if(!pending){
  const state=await getFiscalRawPriceState({p_branch_id:p.p_branch_id,p_raw_material_id:p.p_raw_material_id});
  if(state.error)return {data:null,error:state.error};
  if(state.data?.success!==true||state.data.mode!=='fiscal'||state.data.ready!==true||!state.data.business_date||!state.data.source_digest)return {data:{success:false,error:state.data?.error||'FISCAL_RAW_PRICE_NOT_READY'},error:null};
  try{pending={operation_id:crypto.randomUUID(),business_date:state.data.business_date,source_digest:state.data.source_digest};sessionStorage.setItem(key,JSON.stringify(pending));}
  catch{return {data:{success:false,error:'FISCAL_RAW_PRICE_OPERATION_ID_REQUIRED'},error:null};}
 }
 const result=await processFiscalRawPrice({p_operation_id:pending.operation_id,p_branch_id:p.p_branch_id,p_raw_material_id:p.p_raw_material_id,p_business_date:pending.business_date,p_source_digest:pending.source_digest,p_unit_cost:p.p_unit_cost,p_note:p.p_note??null});
 if(!result.error&&result.data)try{sessionStorage.removeItem(key);}catch{/* original operation remains safe to retry */}
 return result;
}

export const costing = {
  getOverview(p: { p_branch_id?: string | null }, signal?: AbortSignal): ApiResult<CostingOverviewRow[]> { return rpc('get_costing_overview', p, signal); },
  getProductDetail(p: { p_product_id: string; p_branch_id?: string | null }): ApiResult<ProductCostingDetail> { return rpc('get_product_costing_detail', p); },
  getCostHistory(p: { p_product_id: string; p_limit?: number }): ApiResult<CostHistoryRow[]> { return rpc('get_cost_history', p); },
  getSupplierPriceImpact(p: { p_supplier_id: string }): ApiResult<SupplierPriceImpactRow[]> { return rpc('get_supplier_price_impact', p); },
  getOrderMargin(p: { p_branch_id?: string | null; p_from?: string | null; p_to?: string | null }, signal?: AbortSignal): ApiResult<OrderMarginRow[]> { return rpc('get_order_margin', p, signal); },
  getSalesSummary(p: { p_branch_id?: string | null; p_from?: string | null; p_to?: string | null }, signal?: AbortSignal): ApiResult<CostingSalesSummary> { return rpc('get_costing_sales_summary', p, signal); },
  getHistoricalSaleCostEstimates(p: { p_branch_id?: string | null; p_from?: string | null; p_to?: string | null }, signal?: AbortSignal): ApiResult<HistoricalSaleCostEstimate[]> { return rpc('get_historical_sale_cost_estimates', p, signal); },
  getRawMaterialCostOverview(p: { p_branch_id?: string | null }, signal?: AbortSignal): ApiResult<RawMaterialCostOverviewRow[]> { return rpc('get_raw_material_latest_valuation', p, signal); },
  getRawMaterialCostHistory(p: { p_raw_material_id: string; p_branch_id?: string | null; p_limit?: number }): ApiResult<RawMaterialCostHistoryRow[]> { return rpc('get_raw_material_cost_history', p); },
  getRawConsumptionCostBreakdown(p: { p_branch_id: string; p_from: string; p_to: string }): ApiResult<RawConsumptionCostBreakdownRow[]> { return rpc('get_raw_consumption_latest_cost', p); },
  setRawMaterialPrice(p:RawPriceInput):ApiResult<RawPriceResult>{return setRawPrice(p);},
};
