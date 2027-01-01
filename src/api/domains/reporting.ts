import type { ApiResult } from '../types';
import type { TrialBalanceRow, TrialBalanceSummary, GeneralLedgerRow, IncomeStatementResult, BalanceSheetResult, ArAgingRow, ApAgingRow, AgingSummaryResult, CashFlowRow, PartyStatementResult, TreasuryStatementResult, InventoryItemStatementResult } from '@/lib/types';
import { rpc } from '../rpc';

export type FiscalObligationSummary = {
 candidate_records:number|null; candidate_records_without_selected_proof:number|null;
 selected_documents:number; known_selected_documents:number; known_selected_old_due:number|null;
 verified_new_documents:number|null; known_selected_new_movement:number|null; known_selected_new_due:number|null;
 full_ending_due:null; whole_scope_certified:false;
};
export type FiscalObligationReport = {
 success:boolean; error?:string; receipt_exists?:boolean; branch_id?:string; through_date?:string; next_start?:string;
 period_side?:'old'|'new'; as_of?:string; coverage_bound?:boolean; complete?:boolean;
 accounts?:Partial<Record<'ar'|'ap',FiscalObligationSummary>>;
};

export type FiscalRecordedFinancialArchive = {
 success:boolean; error?:string; branch_id?:string; period_side?:'old'|'new'; mode?:'ledger'|'inventory'; period_start?:string; period_end?:string;
 archive_available?:boolean; complete?:boolean; source_status?:string; posting_dates_only?:boolean; date_conflicts?:number;
 rows?:Array<{entry_date:string;entry_number:string;account_code:string;account_name:string;debit:number;credit:number}>|null;
 candidate_lots?:number|null; candidate_lots_without_selected_proof?:number|null; selected_lots?:number; known_selected_lots?:number;
 known_old_quantity?:number|null; known_old_value?:number|null; known_new_quantity?:number|null; known_new_value?:number|null;
 recorded_terminal_stock?:{success:boolean;error?:string;branch_id?:string;item_kind?:'raw'|'product';item_id?:string;warehouse_id?:string;terminal_date?:string;opening_date?:string;observed_at?:string;terminal_quantity?:number|null;terminal_recorded_value?:number|null;recorded_currency?:string|null;new_movement_quantity_as_observed?:number|null;new_recorded_movement_value_as_observed?:number|null;quantity_as_observed?:number|null;physical_count_verified?:false;current_balance?:false;complete?:false;receipt_bound?:boolean}|null;
 recorded_raw_count_movement?:{success:boolean;error?:string;recorded_count_available?:boolean;recorded_count_documents?:number;recorded_zero_net_documents?:number;recorded_quantity_delta?:number|null;recorded_approved_movement_value?:number|null;approved_price_basis?:boolean;opening_assessed?:boolean;full_balance?:boolean}|null;
 recorded_product_waste_movement?:{success:boolean;error?:string;recorded_waste_available?:boolean;recorded_waste_documents?:number;recorded_quantity_removed?:number|null;recorded_fifo_value?:number|null;gl_posted?:boolean;opening_assessed?:boolean;full_balance?:boolean}|null;
 recorded_procurement_grn_movement?:{success:boolean;error?:string;recorded_receipt_available?:boolean;recorded_receipts?:number;completed_receipts?:number;recorded_quantity?:number|null;recorded_value?:number|null;opening_assessed?:boolean;full_balance?:boolean}|null;
 recorded_raw_direct_adjustment_movement?:{success:boolean;error?:string;recorded_adjustment_available?:boolean;recorded_adjustment_documents?:number;recorded_quantity_delta?:number|null;recorded_approved_movement_value?:number|null;approved_price_basis?:boolean;opening_assessed?:boolean;full_balance?:boolean}|null;
};
export type FiscalClosedDashboardRow = {business_date:string;net_sales:number;invoice_count:number;discounts:number;returns:number;expenses:number;cash_after_outflows:number};
export type FiscalClosedDashboardSummary = {success:boolean;error?:string;branch_id?:string;receipt_id?:string;period_side?:'old'|'new';from_date?:string;to_date?:string;recorded_closed_days_only?:true;detailed_metrics_available?:false;summary?:Omit<FiscalClosedDashboardRow,'business_date'>;rows?:FiscalClosedDashboardRow[];reporting_ending?:{cash:number;card:number;bank:number}|null;physical_balance_verified?:false;complete_dashboard?:false};

export type OperationalReportPage = {
  rows: Record<string, unknown>[];
  summary: { total: number; count: number };
  metrics?: Record<string, number>;
};

export type PeriodCloseMaterial = {
  id: string; name: string; code: string; price: number; source: string | null;
  opening: number | null; closing: number | null; purchase: number; transfer: number; adjustment?: number; other?: number;
};

export type PeriodCloseRaw = {
  materials?: PeriodCloseMaterial[];
  valued_at: string; opening_complete: boolean; closing_complete: boolean;
  opening: number; closing: number; purchase: number; transfer: number; unpriced: number;
};

export type PeriodCloseMovement = {
 id: number; raw_material_id: string; name: string; code: string; created_at: string;
 entry_type: string; reference_type: string; reference_number: string | null;
 warehouse_name: string | null; quantity: number; price: number; value: number;
};
export type PeriodCloseMovements = { rows: PeriodCloseMovement[]; count: number; total: number };

export type OperationalStockSource = Record<'rawRows' | 'unitRows' | 'rawMasters' | 'rawBalances' | 'unitMasters' | 'unitBatches', Record<string, unknown>[]>;

export interface ConsumptionLatestRow {
 branch_id: string; branch_name: string; raw_material_id: string; raw_material_name: string; raw_material_code: string;
 product_id: string | null; product_name: string | null; unit_name: string;
 consumed_quantity: number; returned_quantity: number; waste_quantity: number; net_quantity: number;
 unit_price: number; price_source: string; price_date: string | null; price_reference: string | null;
 consumption_value: number; price_missing: boolean; product_sold_quantity?: number;
}
export interface ManufacturedUnitConsumptionRow {
 branch_id: string; branch_name: string; product_id: string | null; product_name: string | null;
 inventory_unit_id: string; inventory_unit_name: string; inventory_unit_code: string;
 consumed_quantity: number; returned_quantity: number; net_quantity: number; product_sold_quantity?: number;
}
export interface ConsumptionLatestResult {
 manufactured_units?: ManufacturedUnitConsumptionRow[] | null;
 manufactured_unit_count?: number | null;
 rows: ConsumptionLatestRow[];
 summary: { count: number; total: number; unpriced_count: number; unattributed_count: number; complete: boolean; missing_recipe_count?: number; invalid_unit_count?: number };
 recipe_issues?: Array<{ branch_id: string; product_id: string | null; product_name: string | null; missing_recipe: boolean; invalid_units: number }>;
 pricing_basis: string; from: string; to: string; generated_at: string;
}

export const reporting = {
  assertLegacyReportScope(p: { p_branch_id: string | null; p_kind: 'operational' | 'financial' }, signal?: AbortSignal): ApiResult<boolean> { return rpc('fiscal_legacy_report_scope_guard', p, signal); },
  getRecordedConsumptionReport(p: { p_branch_id: string | null; p_from_date: string; p_to_date: string; p_search: string; p_page: number; p_page_size: number }, signal?: AbortSignal): ApiResult<ConsumptionLatestResult> { return rpc('get_recorded_consumption_report', p, signal); },
  getRecordedConsumptionBreakdown(p: { p_branch_id: string | null; p_from_date: string; p_to_date: string; p_group_by: 'product' | 'unit'; p_search: string; p_page: number; p_page_size: number }, signal?: AbortSignal): ApiResult<ConsumptionLatestResult> { return rpc('get_recorded_consumption_breakdown', p, signal); },
  getSoldRecipeConsumptionReport(p: { p_branch_id: string | null; p_from_date: string; p_to_date: string; p_group_by: 'material' | 'product' | 'unit'; p_search: string; p_page: number; p_page_size: number }, signal?: AbortSignal): ApiResult<ConsumptionLatestResult> { return rpc('get_sold_recipe_consumption_report', p, signal); },
  getConsumptionLatestReport(p: { p_branch_id: string | null; p_from_date: string; p_to_date: string; p_group_by: 'material' | 'product'; p_search: string; p_include_waste: boolean; p_page: number; p_page_size: number }, signal?: AbortSignal): ApiResult<ConsumptionLatestResult> { return rpc('get_consumption_latest_report', p, signal); },
  getOperationalStockSource(p: { p_branch_id: string | null; p_warehouse_id: string | null; p_low_stock: boolean }, signal?: AbortSignal): ApiResult<OperationalStockSource> { return rpc('get_operational_stock_source', p, signal); },
  getPeriodCloseRawMovements(p: { p_branch_id: string; p_from: string; p_to: string; p_kind: 'all' | 'purchase' | 'transfer'; p_material_id: string | null; p_page: number; p_page_size: number }, signal?: AbortSignal): ApiResult<PeriodCloseMovements> { return rpc('get_period_close_raw_movements', p, signal); },
  getPeriodCloseRaw(p: { p_branch_id: string; p_from: string; p_to: string }, signal?: AbortSignal): ApiResult<PeriodCloseRaw> { return rpc('get_period_close_raw_report', p, signal); },
  getOperationalReportMetrics(p: { p_report_type: 'sales' | 'purchases' | 'expenses'; p_branch_id: string | null; p_from_date: string; p_to_date: string; p_filters: Record<string, string>; p_from_ts: string; p_to_exclusive_ts: string }, signal?: AbortSignal): ApiResult<Record<string, number>> { return rpc('get_operational_report_metrics', p, signal); },
  getOperationalReportDataset(p: { p_report_type: 'sales' | 'purchases' | 'expenses'; p_branch_id: string | null; p_from_date: string; p_to_date: string; p_filters: Record<string, string>; p_from_ts: string; p_to_exclusive_ts: string }, signal?: AbortSignal): ApiResult<OperationalReportPage> { return rpc('get_operational_report_dataset', p, signal); },
  getOperationalReportPage(p: { p_report_type: 'sales' | 'purchases' | 'expenses'; p_branch_id: string | null; p_from_date: string; p_to_date: string; p_filters: Record<string, string>; p_page: number; p_page_size: number; p_from_ts: string; p_to_exclusive_ts: string }, signal?: AbortSignal): ApiResult<OperationalReportPage> { return rpc('get_operational_report_page', p, signal); },
  getFiscalRecordedFinancialArchive(p:{p_branch_id:string;p_from:string;p_to:string;p_mode:'ledger'|'inventory';p_account_id:string|null;p_item_type:string|null;p_item_id:string|null;p_warehouse_id:string|null},signal?:AbortSignal):ApiResult<FiscalRecordedFinancialArchive> {return rpc('get_fiscal_recorded_financial_archive',p,signal);},
  getTrialBalance(p: { p_branch_id: string | null; p_to_date: string }, signal?: AbortSignal): ApiResult<TrialBalanceRow[]> { return rpc('get_trial_balance', p, signal); },
  getTrialBalanceSummary(p: { p_branch_id: string | null; p_to_date: string }): ApiResult<TrialBalanceSummary> { return rpc('get_trial_balance_summary', p); },
  getGeneralLedger(p: { p_branch_id: string | null; p_account_id: string | null; p_from_date: string | null; p_to_date: string | null }, signal?: AbortSignal): ApiResult<GeneralLedgerRow[]> { return rpc('get_general_ledger', p, signal); },
  getIncomeStatement(p: { p_branch_id: string | null; p_from_date: string; p_to_date: string }, signal?: AbortSignal): ApiResult<IncomeStatementResult> { return rpc('get_income_statement', p, signal); },
  getBalanceSheet(p: { p_branch_id: string | null; p_as_of: string }, signal?: AbortSignal): ApiResult<BalanceSheetResult> { return rpc('get_balance_sheet', p, signal); },
  getFiscalObligationReport(p: {p_branch_id:string;p_as_of:string;p_side:'ar'|'ap'|'both'},signal?:AbortSignal):ApiResult<FiscalObligationReport> { return rpc('get_fiscal_obligation_report',p,signal); },
  getArAging(p: { p_branch_id: string | null; p_as_of: string }, signal?: AbortSignal): ApiResult<ArAgingRow[]> { return rpc('get_ar_aging', p, signal); },
  getApAging(p: { p_branch_id: string | null; p_as_of: string }, signal?: AbortSignal): ApiResult<ApAgingRow[]> { return rpc('get_ap_aging', p, signal); },
  getAgingSummary(p: { p_branch_id: string | null; p_as_of: string }, signal?: AbortSignal): ApiResult<AgingSummaryResult> { return rpc('get_aging_summary', p, signal); },
  getCashFlow(p: { p_branch_id: string | null; p_from_date: string; p_to_date: string }, signal?: AbortSignal): ApiResult<CashFlowRow[]> { return rpc('get_cash_flow', p, signal); },
  getPartyStatement(p: { p_branch_id: string | null; p_side: string; p_party_id: string | null; p_from_date: string | null; p_to_date: string | null }, signal?: AbortSignal): ApiResult<PartyStatementResult> { return rpc('get_party_statement', p, signal); },
  getTreasuryAccountStatement(p: { p_branch_id: string; p_treasury_account_id: string; p_from_date: string; p_to_date: string }, signal?: AbortSignal): ApiResult<TreasuryStatementResult> { return rpc('get_treasury_account_statement', p, signal); },
  getInventoryItemStatement(p: { p_branch_id: string; p_item_type: 'product' | 'raw_material'; p_item_id: string; p_warehouse_id: string | null; p_from_date: string | null; p_to_date: string | null }, signal?: AbortSignal): ApiResult<InventoryItemStatementResult> { return rpc('get_inventory_item_statement', p, signal); },
  getSalesByPaymentReport(p: { p_branch_id: string; p_from: string; p_to: string; p_payment_method: string | null; p_order_type: string | null; p_warehouse_id: string | null; p_cashier_id: string | null; p_status: string | null }): ApiResult<Record<string, unknown>> { return rpc('get_sales_by_payment_report', p); },
  getFinancialReconciliationReport(p: { p_branch_id: string; p_from: string; p_to: string }): ApiResult<Record<string, unknown>> { return rpc('get_financial_reconciliation_report', p); },
  getFiscalClosedDashboardSummary(p:{p_branch_id:string;p_from:string;p_to:string},signal?:AbortSignal):ApiResult<FiscalClosedDashboardSummary> { return rpc('get_fiscal_closed_dashboard_summary',p,signal); },
  getDashboardSalesSnapshot(p: { p_branch_id: string | null; p_current_from: string; p_current_to: string; p_previous_from: string; p_previous_to: string; p_granularity: 'hour' | 'day' | 'month'; p_timezone: string }): ApiResult<Record<string, unknown>> { return rpc('get_dashboard_sales_snapshot', p); },

  getDayClosingRangeReport(p: { p_branch_id: string; p_from_date: string; p_to_date: string }): ApiResult<Record<string, unknown>> { return rpc('get_day_closing_range_report', p); },
  getRawMaterialConsumptionReport(p: { p_branch_id: string; p_from_date: string; p_to_date: string }, signal?: AbortSignal): ApiResult<Record<string, unknown>[]> { return rpc('get_raw_material_consumption_report', p, signal); },
  getCurrentRawMaterialValuation(p: { p_branch_id: string }, signal?: AbortSignal): ApiResult<Record<string, unknown>[]> { return rpc('get_current_raw_material_valuation', p, signal); },
  getRawMaterialFinancialReport(p: { p_branch_id: string; p_from_date: string; p_to_date: string }): ApiResult<Record<string, unknown>> { return rpc('get_raw_material_financial_report', p); },
  getSalesComponentReconciliationReport(p: { p_branch_id: string; p_from_date: string; p_to_date: string }): ApiResult<Record<string, unknown>> { return rpc('get_sales_component_reconciliation_report', p); },

};
