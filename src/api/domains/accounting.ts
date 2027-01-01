import type { ApiResult, JournalLineInput } from '../types';
import type { RpcResult, TreasuryBalance, TreasurySource, TrialBalanceRow, JournalDto, JournalPageDto, ArAgingRow, ApAgingRow, ReconciliationDetail, EmployeeReceivablePeriodRow } from '@/lib/types';
import { rpc } from '../rpc';

export type FiscalSavedPeriodReviewStatus='not_elapsed_or_not_saved'|'missing_saved_close'|'duplicate_saved_close'|'not_final'|'saved_window_unverified'|'saved_window_conflicting'|'recorded_consistent';
export type FiscalSavedPeriodReview={success:boolean;error?:string;period_start?:string;through_date?:string;source_class?:'original_saved_daily_closes';review_only?:boolean;period_sealed?:boolean;opening_applied?:boolean;historically_certified?:boolean;owner_confirmation_available?:boolean;branches?:Array<{branch_id:string;name:string}>;rows?:Array<{branch_id:string;business_date:string;source_status:FiscalSavedPeriodReviewStatus;source_rows:number;recorded_cash:number|null;recorded_card:number|null;recorded_currency:string|null}>;summary?:{expected_dates:number;recorded_consistent:number;missing_saved_close:number;not_elapsed_or_not_saved:number;unresolved_saved_dates:number;inactive_branch_count:number}};
export type FiscalOpeningCandidateMode='document_candidate'|'unavailable'|'new_reporting_zero';
export type FiscalOpeningCandidateRow={key:string;branch_id:string;branch_name:string;account_label:string;account_type:'cash'|'bank';account_scope:'branch'|'organization';currency:string;zero_eligible:boolean};
export type FiscalOpeningCandidateChoice={key:string;mode:FiscalOpeningCandidateMode;amount:number|null;document_date:string|null;reference:string|null};
export type FiscalOpeningCandidateScope={success:boolean;error?:string;scope_digest?:string;opening_date?:string;rows?:FiscalOpeningCandidateRow[];uncovered_accounts?:number;latest?:{reference:string;saved_at:string;scope_current:boolean;choices:FiscalOpeningCandidateChoice[]}|null;proposal_only?:boolean;operational_balance_changed?:boolean;period_sealed?:boolean;historically_certified?:boolean};
export type FiscalOpeningCandidateInput={mode:'document_candidate';amount:number;document_date:string;reference:string}|{mode:'unavailable'|'new_reporting_zero'};
export type FiscalOpeningCandidateSave={success:boolean;error?:string;reference?:string;saved_at?:string;count?:number;proposal_only?:boolean;operational_balance_changed?:boolean;period_sealed?:boolean;historically_certified?:boolean};
export const accounting = {
  getOwnerPeriodOpeningCandidates(p:{p_branch_id:string;p_from_date:string;p_to_date:string},signal?:AbortSignal):ApiResult<FiscalOpeningCandidateScope>{return rpc('get_owner_period_opening_candidates',p,signal);},
  saveOwnerPeriodOpeningCandidates(p:{p_branch_id:string;p_from_date:string;p_to_date:string;p_scope_digest:string;p_request_id:string;p_choices:Record<string,FiscalOpeningCandidateInput>},signal?:AbortSignal):ApiResult<FiscalOpeningCandidateSave>{return rpc('save_owner_period_opening_candidates',p,signal);},
  canReviewFiscalPeriod(p:{p_branch_id:string},signal?:AbortSignal):ApiResult<boolean>{return rpc('can_review_fiscal_period',p,signal);},
  getFiscalOwnerSavedPeriodReview(p:{p_branch_id:string;p_from_date:string;p_to_date:string},signal?:AbortSignal):ApiResult<FiscalSavedPeriodReview>{return rpc('get_fiscal_owner_saved_period_review',p,signal);},
  postShiftExpense(p: {
    p_idempotency_key: string;
    p_branch_id: string;
    p_shift_id: string;
    p_category: string;
    p_description: string | null;
    p_amount: number;
    p_payment_method: string;
    p_expense_account_id: string;
    p_treasury_account_id: string;
    p_expense_date: string;
    p_notes: string | null;
  }): ApiResult<RpcResult & { expense_id?: string; journal_entry_id?: string; already_posted?: boolean }> {
    return rpc('post_shift_expense', p);
  },
  reverseShiftExpense(p: { p_expense_id: string; p_reason: string }): ApiResult<RpcResult & { journal_entry_id?: string; already_reversed?: boolean }> {
    return rpc('reverse_shift_expense', p);
  },
  editShiftExpense(p: {
    p_expense_id: string;
    p_idempotency_key: string;
    p_category: string;
    p_description: string | null;
    p_amount: number;
    p_payment_method: string;
    p_expense_account_id: string;
    p_treasury_account_id: string;
    p_expense_date: string;
    p_notes: string | null;
    p_reason: string;
  }): ApiResult<RpcResult & { old_expense_id?: string; replacement_expense_id?: string; journal_entry_id?: string }> {
    return rpc('edit_shift_expense', p);
  },
  getExpenseRoutingRules(p: { p_branch_id: string }): ApiResult<Array<{
    id: string;
    category: string;
    expense_account_id: string;
    expense_account_code: string;
    expense_account_name: string;
    treasury_account_id: string;
    treasury_account_name: string;
    treasury_account_type: string;
    payment_method: string;
    is_active: boolean;
  }>> {
    return rpc('get_expense_routing_rules', p);
  },
  upsertExpenseRoutingRule(p: {
    p_branch_id: string;
    p_category: string;
    p_expense_account_id: string;
    p_treasury_account_id: string;
    p_payment_method: string;
    p_is_active: boolean;
  }): ApiResult<RpcResult & { id?: string }> {
    return rpc('upsert_expense_routing_rule', p);
  },
  getTrialBalance(p: { p_branch_id: string | null; p_to_date: string }): ApiResult<TrialBalanceRow[]> { return rpc('get_trial_balance', p); },
  seedOpeningBalances(p: { p_branch_id: string | null }): ApiResult<RpcResult> { return rpc('seed_opening_balances', p); },
  getJournals(p: { p_branch_id: string | null; p_from_date: string | null; p_to_date: string | null; p_reference_type: string | null; p_search: string | null }): ApiResult<JournalDto[]> { return rpc('get_journals', p); },
  getJournalsPage(p: { p_branch_id: string | null; p_from_date: string | null; p_to_date: string | null; p_reference_type: string | null; p_search: string | null; p_page_size: number; p_after_entry_date: string | null; p_after_entry_number: string | null; p_after_id: string | null }): ApiResult<JournalPageDto> { return rpc('get_journals_page', p); },
  postManualJournal(p: { p_branch_id: string | null; p_description: string; p_lines: JournalLineInput[] }): ApiResult<RpcResult> { return rpc('post_manual_journal', p); },
  getArAging(p: { p_branch_id: string | null; p_as_of: string }): ApiResult<ArAgingRow[]> { return rpc('get_ar_aging', p); },
  getApAging(p: { p_branch_id: string | null; p_as_of: string }): ApiResult<ApAgingRow[]> { return rpc('get_ap_aging', p); },
  getSupplierStatement(p: { p_supplier_id: string; p_branch_id: string }): ApiResult<unknown> { return rpc('get_supplier_statement', p); },
  getSupplierOpeningBalance(p: { p_supplier_id: string; p_branch_id: string }): ApiResult<{
    success: boolean;
    exists?: boolean;
    id?: string;
    opening_date?: string;
    amount?: number;
    settled_amount?: number;
    remaining_amount?: number;
    notes?: string | null;
    journal_entry_id?: string | null;
    error?: string;
  }> { return rpc('get_supplier_opening_balance', p); },
  setSupplierOpeningBalance(p: {
    p_supplier_id: string;
    p_branch_id: string;
    p_amount: number;
    p_opening_date: string;
    p_notes: string | null;
  }): ApiResult<RpcResult & { id?: string; journal_entry_id?: string }> { return rpc('set_supplier_opening_balance', p); },
  linkEmployeeCreditAccount(p: { p_customer_id: string; p_employee_id: string; p_branch_id: string }): ApiResult<RpcResult> { return rpc('link_employee_credit_account', p); },
  getEmployeeCreditBalances(p: { p_branch_id: string }): ApiResult<unknown> { return rpc('get_employee_credit_balances', p); },
  getEmployeeReceivablesPeriodSummary(p: { p_branch_id: string; p_from_date: string; p_to_date: string }): ApiResult<EmployeeReceivablePeriodRow[]> { return rpc('get_employee_receivables_period_summary', p); },
  receivePayment(p: { p_customer_id: string; p_branch_id: string | null; p_amount: number; p_payment_method: string; p_sale_id: string | null; p_notes: string | null }): ApiResult<RpcResult> { return rpc('receive_payment', p); },
  receiveEmployeeCreditPayment(p: { p_employee_id: string; p_branch_id: string; p_amount: number; p_payment_method: string; p_sale_id: string | null; p_notes: string | null }): ApiResult<RpcResult> { return rpc('receive_employee_credit_payment', p); },
  paySupplier(p: { p_supplier_id: string; p_branch_id: string | null; p_amount: number; p_payment_method: string; p_purchase_id: string | null; p_notes: string | null }): ApiResult<RpcResult> { return rpc('pay_supplier', p); },
  paySupplierFromTreasury(p: { p_supplier_id: string; p_branch_id: string; p_amount: number; p_treasury_account_id: string; p_purchase_id: string | null; p_notes: string | null }): ApiResult<RpcResult> { return rpc('pay_supplier_from_treasury', p); },
  getTreasuryBalances(p: { p_branch_id: string | null }): ApiResult<TreasuryBalance[]> { return rpc('get_treasury_balances', p); },
  getAccessibleTreasuryAccounts(p: { p_branch_id: string }): ApiResult<TreasurySource[]> { return rpc('get_accessible_treasury_accounts', p); },
  getBranchTreasuryFinalCloses(p: { p_branch_id: string; p_limit: number }): ApiResult<{
    success: boolean;
    branch_id?: string;
    error?: string;
    rows?: Array<{
      id: string; kind: 'close' | 'transfer'; daily_close_id: string | null; business_date: string; closed_at: string;
      net_sales: number | null; gross_sales?: number | null; cash_sales?: number | null; expenses?: number | null; cash_purchases: number | null; cash_expenses: number | null; cash_after_outflows: number | null; card: number | null;
      cash_opening: number | null; cash_closing: number | null; bank_opening: number | null; bank_closing: number | null;
      cash_effect: number | null; bank_effect: number | null; transfer_amount: number | null; reference_number: string | null;
      from_scope: string | null; to_scope: string | null; from_type: string | null; to_type: string | null; date_source: string; effect_verified: boolean;
      prior_period?: boolean; period_start?: string | null; period_end?: string | null;
      cash_review_required?: boolean; cash_before_review?: boolean; cash_after_review?: boolean;
      bank_review_required?: boolean; bank_before_review?: boolean; bank_after_review?: boolean;
      close_window_review_reason?: 'FINALIZED_BEFORE_WINDOW_START' | 'WINDOW_BEFORE_BUSINESS_DATE' | null;
      close_window_before_review?: boolean; close_window_after_review?: boolean;
    }>;
    totals?: { count: number; movement_count: number; prior_period_count?: number; cash_review_count?: number; bank_review_count?: number; close_window_review_count?: number; first_day: string | null; last_day: string | null; cash: number | null; bank: number | null; card: number | null; gross_sales?: number | null; net_sales?: number | null; cash_sales?: number | null; expenses?: number | null; cash_expenses?: number | null; cash_purchases?: number | null; cash_after_outflows?: number | null; cash_transfer_effect?: number | null; bank_transfer_effect?: number | null };
  }> { return rpc('get_branch_treasury_final_closes', p); },
  getBranchTreasuryFinalCloseReport(p: { p_branch_id: string; p_close_id: string }): ApiResult<Record<string, unknown>> {
    return rpc('get_branch_treasury_final_close_report',p);
  },
  getBranchTreasuryDayCloseReconciliation(p: { p_branch_id: string; p_limit: number }): ApiResult<{
    success: boolean;
    branch_id?: string;
    error?: string;
    rows?: Array<{
      daily_close_id: string;
      business_date: string;
      closed_at: string;
      movement_until: string;
      is_latest: boolean;
      cash_sales: number;
      bank_sales: number;
      credit_sales: number;
      net_sales: number;
      expenses: number;
      cash_purchases: number;
      transfer_in: number;
      transfer_out: number;
      opening_balance: number;
      cash_opening_balance: number;
      bank_opening_balance: number;
      day_net: number;
      closing_balance: number;
      cash_balance_after_close: number;
      bank_balance_after_close: number;
      total_balance_after_close: number;
      cash_movement_after_close: number;
      bank_movement_after_close: number;
      total_movement_after_close: number;
      cash_balance_after_movement: number;
      bank_balance_after_movement: number;
      total_balance_after_movement: number;
      movement_details: Array<{
        journal_entry_id: string;
        created_at: string;
        reference_type: string;
        reference_id: string | null;
        reference_number: string | null;
        description: string | null;
        cash_effect: number;
        bank_effect: number;
        total_effect: number;
      }>;
    }>;
  }> { return rpc('get_branch_treasury_day_close_reconciliation', p); },
  processTransfer(p: { p_branch_id: string | null; p_from_account_id: string; p_to_account_id: string; p_amount: number; p_notes: string | null }): ApiResult<RpcResult> { return rpc('process_transfer', p); },
  processTreasuryTransferV2(p: { p_from_account_id: string; p_to_account_id: string; p_amount: number; p_notes: string | null }): ApiResult<RpcResult> { return rpc('process_treasury_transfer_v2', p); },
  processTreasuryDeposit(p: { p_branch_id: string | null; p_account_id: string; p_amount: number; p_notes: string | null }): ApiResult<RpcResult> { return rpc('process_treasury_deposit', p); },
  processTreasuryWithdrawal(p: { p_branch_id: string | null; p_account_id: string; p_amount: number; p_notes: string | null }): ApiResult<RpcResult> { return rpc('process_treasury_withdrawal', p); },
  getBankReconciliation(p: { p_reconciliation_id: string }): ApiResult<ReconciliationDetail> { return rpc('get_bank_reconciliation', p); },
  createBankReconciliation(p: { p_branch_id: string | null; p_treasury_account_id: string; p_statement_date: string; p_statement_balance: number }): ApiResult<RpcResult> { return rpc('create_bank_reconciliation', p); },
  addStatementLine(p: { p_reconciliation_id: string; p_statement_date: string; p_description: string | null; p_amount: number; p_reference: string | null }): ApiResult<RpcResult> { return rpc('add_statement_line', p); },
  matchBankLine(p: { p_line_id: string; p_journal_entry_id: string }): ApiResult<RpcResult> { return rpc('match_bank_line', p); },
  completeBankReconciliation(p: { p_reconciliation_id: string }): ApiResult<RpcResult> { return rpc('complete_bank_reconciliation', p); },
};
