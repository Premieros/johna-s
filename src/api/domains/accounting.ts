import type { ApiResult, JournalLineInput } from '../types';
import type { RpcResult, TreasuryBalance, TreasurySource, TrialBalanceRow, JournalDto, JournalPageDto, ArAgingRow, ApAgingRow, ReconciliationDetail, EmployeeReceivablePeriodRow } from '@/lib/types';
import { rpc } from '../rpc';

type LateCoordinateAccount={key:string;branch_id:string;label:string|null;type:string;scope_valid:boolean;physical_amount_known:boolean;reporting_zero_candidate_available:boolean};
type LateCoordinateBranch={treasury_accounts:number;gl_records:number;settlement_records:number;party_records:number;stock_records:number;open_work_records:number;scope_conflicts:number};
type LateCoordinateChoice={mode:string;amount?:number;reference?:string;reason?:string;opening_date?:string};
export type FiscalLateCoordinateReview={success:boolean;error?:string;available?:boolean;review_reference?:string;manifest_digest?:string;archive_reference?:string;archive_digest?:string;base_proposal_digest?:string|null;observed_at?:string;opening_date?:string;accounts?:LateCoordinateAccount[];branch_summary?:Record<string,LateCoordinateBranch>;previous_proposal_digest?:string|null;previous_choices?:{accounts:Record<string,LateCoordinateChoice>;branches:Record<string,Record<string,string>>}|null;observation_class?:string;record_counts_not_balances?:boolean;historically_certified?:boolean;physical_holdings_assessed?:boolean;whole_holdings_assessed?:boolean;owner_confirmation_available?:boolean;ready?:boolean;receipt_created?:boolean;replay?:boolean};
export type FiscalLateCoordinateProposal={success:boolean;error?:string;proposal_digest?:string;submitted_at?:string;opening_date?:string;owner_document_candidates?:number;explicit_reporting_zero_candidates?:number;carry_recorded_candidates?:number;deferred_unknown?:number;known_obligations_preserved?:boolean;supersedes_branch_proposal_detail?:boolean;historically_certified?:boolean;whole_holdings_assessed?:boolean;owner_confirmation_available?:boolean;ready?:boolean;opening_applied?:boolean;receipt_created?:boolean};

export type FiscalOwnerHoldingsRow={key:string;branch_id:string;kind:string;label:string|null;document_type:string;scope_valid:boolean;record_count:number|null;candidate:{mode:'document_candidate'|'unavailable';document_date?:string;reference?:string;document_date_class?:string;document_amount?:string;document_currency?:string;amount_status?:'owner_document_candidate';verified:false}|null;submitted_at:string|null;verified:false};
export type FiscalOwnerReportingOpeningPlan={success:boolean;error?:string;plan_reference?:string;dry_run_reference?:string;dry_run_digest?:string;opening_date?:string;line_manifest_digest?:string;line_count?:number;unresolved_count?:number;replay?:boolean;materialized_at?:string;reporting_openings_materialized?:boolean;historical_amounts_verified?:boolean;operational_balance_changed?:boolean;known_obligations_preserved?:boolean;whole_holdings_assessed?:boolean;archive_complete?:boolean;writer_fence_complete?:boolean;owner_confirmation_available?:boolean;ready?:boolean;opening_applied?:boolean;receipt_created?:boolean;rows?:Array<{branch_id:string;account_label:string;account_type:'cash'|'bank';amount:number;currency:string;source_mode:'owner_document_reporting_opening'|'owner_missing_terminal_reporting_zero'}>};
export type FiscalOwnerAtomicDryRun={success:boolean;error?:string;scope_reference?:string;scope_digest?:string;review_reference?:string;source_digest?:string;source_class?:'selected_period_review'|'late_coordinate_review';dry_run_reference?:string;dry_run_digest?:string;prepared_at?:string;replay?:boolean;period_start?:string;through_date?:string;opening_date?:string;coordinate_count?:number;current_source_coordinates_bound?:number;owner_document_candidates?:number;owner_reporting_document_choices_bound?:number;owner_reporting_zero_choices_bound?:number;treasury_choices_unresolved?:number;known_obligation_coordinates_preserved_unassessed?:number;invalid_scope_coordinates?:number;pinned_consistent_days?:number|null;recorded_gl_branch_count?:number|null;unresolved_old_dates?:number|null;known_obligations_preserved?:boolean;owner_document_independently_verified?:boolean;historical_amounts_verified?:boolean;whole_holdings_assessed?:boolean;registry_revision_scope_complete?:boolean;writer_fence_complete?:boolean;archive_complete?:boolean;owner_confirmation_available?:boolean;ready?:boolean;opening_applied?:boolean;receipt_created?:boolean};
export type FiscalOwnerHoldingsEvidence={success:boolean;error?:string;scope_reference?:string;scope_digest?:string;source_class?:'selected_period_review'|'late_coordinate_review';review_reference?:string;source_digest?:string;period_start?:string;through_date?:string;opening_date?:string;observed_at?:string;branch_scope?:string[];coordinate_count?:number;rows?:FiscalOwnerHoldingsRow[];filtered_count?:number;document_candidate_count?:number;unavailable_count?:number;offset?:number;limit?:number;submission_digest?:string;submitted_at?:string;saved_document_candidates?:number;saved_unavailable?:number;current_source_rechecked?:boolean;record_counts_not_balances?:boolean;known_obligations_preserved?:boolean;owner_documents_verified?:boolean;historically_certified?:boolean;whole_holdings_assessed?:boolean;owner_confirmation_available?:boolean;ready?:boolean;opening_applied?:boolean;receipt_created?:boolean};

export type FiscalSavedPeriodReviewStatus='not_elapsed_or_not_saved'|'missing_saved_close'|'duplicate_saved_close'|'not_final'|'saved_window_unverified'|'saved_window_conflicting'|'recorded_consistent';
export type FiscalSavedPeriodReview={success:boolean;error?:string;period_start?:string;through_date?:string;source_class?:'original_saved_daily_closes';review_only?:boolean;period_sealed?:boolean;opening_applied?:boolean;historically_certified?:boolean;owner_confirmation_available?:boolean;branches?:Array<{branch_id:string;name:string}>;rows?:Array<{branch_id:string;business_date:string;source_status:FiscalSavedPeriodReviewStatus;source_rows:number;recorded_cash:number|null;recorded_card:number|null;recorded_currency:string|null}>;summary?:{expected_dates:number;recorded_consistent:number;missing_saved_close:number;not_elapsed_or_not_saved:number;unresolved_saved_dates:number;inactive_branch_count:number}};
export type FiscalOpeningCandidateMode='document_candidate'|'unavailable'|'new_reporting_zero';
export type FiscalOpeningCandidateRow={key:string;branch_id:string;branch_name:string;account_label:string;account_type:'cash'|'bank';account_scope:'branch'|'organization';currency:string;zero_eligible:boolean};
export type FiscalOpeningCandidateChoice={key:string;mode:FiscalOpeningCandidateMode;amount:number|null;document_date:string|null;reference:string|null};
export type FiscalOpeningCandidateScope={success:boolean;error?:string;scope_digest?:string;opening_date?:string;rows?:FiscalOpeningCandidateRow[];uncovered_accounts?:number;latest?:{reference:string;saved_at:string;scope_current:boolean;choices:FiscalOpeningCandidateChoice[]}|null;proposal_only?:boolean;operational_balance_changed?:boolean;period_sealed?:boolean;historically_certified?:boolean};
export type FiscalOpeningCandidateInput={mode:'document_candidate';amount:number;document_date:string;reference:string}|{mode:'unavailable'|'new_reporting_zero'};
export type FiscalOpeningCandidateSave={success:boolean;error?:string;reference?:string;saved_at?:string;count?:number;proposal_only?:boolean;operational_balance_changed?:boolean;period_sealed?:boolean;historically_certified?:boolean};
export type FiscalSavedOpeningImportPreview={success:boolean;error?:string;candidate_reference?:string;review_reference?:string;manifest_digest?:string;opening_date?:string;count?:number;saved_at?:string;import_only?:boolean;owner_documents_verified?:boolean;historically_certified?:boolean;opening_applied?:boolean;receipt_created?:boolean;ready?:boolean};
export type FiscalSavedOpeningImportResult={success:boolean;error?:string;import_reference?:string;candidate_reference?:string;review_reference?:string;manifest_digest?:string;proposal_digest?:string;scope_reference?:string;scope_digest?:string;submission_digest?:string;imported_count?:number;replay?:boolean;owner_documents_verified?:boolean;historically_certified?:boolean;opening_applied?:boolean;receipt_created?:boolean;ready?:boolean};
export type FiscalCardSettlementMode='statements'|'documented_none'|'unavailable';
export type FiscalCardSettlementScopeMode='branches'|'organization';
export type FiscalCardSettlementProvider={provider_label:string;amount:number;document_date:string;reference:string};
export type FiscalCardSettlementCoordinate={key:string;branch_id?:string;label?:string;currency:string|null;eligible:boolean};
export type FiscalCardSettlementChoice={key:string;branch_id?:string|null;currency?:string|null;proposed_unsettled_amount?:number;mode:FiscalCardSettlementMode;all_providers?:boolean;providers?:FiscalCardSettlementProvider[];document_date?:string;reference?:string};
export type FiscalCardSettlementInput={mode:'statements';all_providers:true;providers:FiscalCardSettlementProvider[]}|{mode:'documented_none';all_providers:true;document_date:string;reference:string}|{mode:'unavailable'};
export type FiscalCardSettlementScope={success:boolean;error?:string;scope_digest?:string;account_scope_digest?:string;opening_date?:string;branches?:FiscalCardSettlementCoordinate[];organization_row?:FiscalCardSettlementCoordinate|null;latest?:{reference:string;scope_current:boolean;scope_mode:FiscalCardSettlementScopeMode;scope_complete:boolean;choices:FiscalCardSettlementChoice[]}|null;provider_population_recorded_in_system?:boolean;proposal_only?:boolean;operational_balance_changed?:boolean;period_sealed?:boolean;historically_certified?:boolean};
export type FiscalCardSettlementSave={success:boolean;error?:string;reference?:string;scope_digest?:string;documented_count?:number;expected_count?:number;scope_complete?:boolean;proposal_only?:boolean;operational_balance_changed?:boolean;period_sealed?:boolean;historically_certified?:boolean};
export type FiscalProgramBalanceBundle={success:boolean;error?:string;stage?:string;bundle_reference?:string;bundle_digest?:string;scope_reference?:string;scope_digest?:string;summary?:Record<string,number>;program_recorded_sources_prepared?:boolean;external_documents_required?:string[];historically_certified?:boolean;operational_balance_changed?:boolean;opening_applied?:boolean;receipt_created?:boolean;source_financial_complete?:boolean;ready?:boolean};
export type FiscalProgramStockPage={success:boolean;error?:string;branch_id?:string;scope_reference?:string;bundle_reference?:string;bundle_digest?:string;terminal_date?:string;opening_date?:string;observed_at?:string;offset?:number;limit?:number;total?:number;rows?:Array<{key:string;kind:'raw'|'product';item_label:string|null;warehouse_label:string|null;terminal_quantity:number|null;terminal_recorded_value:number|null;recorded_currency:string|null;new_movement_quantity_as_observed:number|null;quantity_as_observed:number|null;quantity_status:string;value_status:string;usable:boolean}>;recorded_candidate_only?:true;historically_certified?:false;current_balance?:false;operational_balance_changed?:false;ready?:false};
export type FiscalProgramBalanceRow={key:string;status:string;recorded_old_book_candidate:number|null;recorded_current_document_debt:number|null;stock_coordinates:number|null;stock_quantity_known:number|null;stock_value_known:number|null};
export type FiscalProgramBalancePage={success:boolean;error?:string;scope_reference?:string;bundle_reference?:string;bundle_digest?:string;rows?:FiscalProgramBalanceRow[];recorded_candidate_only?:boolean;historically_certified?:boolean;operational_balance_changed?:boolean;ready?:boolean};
export type FiscalOfflineDrainStatus={success:boolean;barrier_available:boolean;registered_device_count:number;current_registered_device_count:number;acknowledged_device_count:number;local_clear_candidate_count:number;observed_unresolved_count:number;unverified_receipt_count:number;roster_changed:boolean;legacy_unknown_clients:boolean;offline_lease_enforced:boolean;local_queues_frozen:boolean;receipt_payload_verified:boolean;whole_branch_verified:boolean;ready:boolean;blockers:string[];offline_drain_readiness_digest:string};
export type FiscalFinalReviewPreview={success:boolean;error?:string;plan_reference?:string;plan_digest?:string;preview_digest?:string;program_bundle_available?:boolean;program_bundle_reference?:string|null;program_bundle_digest?:string|null;program_summary?:Record<string,number>|null;offline_drain_status?:FiscalOfflineDrainStatus;recorded_source_status?:{success:boolean;recorded_source_proof_complete_candidate:boolean;old_expected_days:number;old_consistent_days:number;event_count:number;recorded_effect_count:number;recorded_metadata_count:number;unresolved_event_count:number;branch_rows:Array<{branch_id:string;event_count:number;recorded_effect_count:number;recorded_metadata_count:number;unresolved_count:number;unresolved_families:Record<string,number>;coverage_digest:string}>;blockers:string[];unit_opening_holdings_certified:false;historical_physical_balances_verified:false;external_documents_assessed:false;writer_fence_proven:false;source_financial_complete:false;owner_confirmation_available:false;ready:false;source_readiness_digest:string}|null;card_proposal_available?:boolean;card_proposal_complete?:boolean;card_scope_mode?:FiscalCardSettlementScopeMode|null;card_documented_count?:number|null;card_expected_count?:number|null;card_choices?:FiscalCardSettlementChoice[]|null;card_candidate_reference?:string|null;card_choices_digest?:string|null;card_scope_digest?:string|null;coverage_digest?:string|null;coverage_count?:number|null;coverage_unresolved_count?:number|null;coverage_summary?:Record<string,{total:number;covered:number;unresolved:number}>|null;open_work_boundaries?:Array<{branch_id:string;available:boolean;old_origin_count:number|null;new_origin_count:number|null;unresolved_count:number|null;offline_queue_verified:false;event_count?:number|null;recorded_effect_count?:number|null;recorded_metadata_count?:number|null;event_unresolved_count?:number|null}>;can_bind_review?:boolean;review_only?:boolean;historically_certified?:boolean;operational_balance_changed?:boolean;ready?:boolean;period_sealed?:boolean;receipt_created?:boolean};
export type FiscalFinalReviewBinding={success:boolean;error?:string;binding_reference?:string;preview_digest?:string;bound_card_candidate?:string;bound_program_bundle?:string;coverage_digest?:string;coverage_count?:number;coverage_unresolved_count?:number;recorded_source_readiness_digest?:string;recorded_source_complete_candidate?:boolean;offline_drain_readiness_digest?:string;offline_drain_complete_candidate?:boolean;review_bound_only?:boolean;ready?:boolean;historically_certified?:boolean;operational_balance_changed?:boolean;period_sealed?:boolean;receipt_created?:boolean};
export type FiscalOfflineDeviceRegistration={success:boolean;error?:string;device_reference?:string;branch_id?:string;registered_only?:boolean;offline_lease_enforced?:boolean;ready?:boolean};
export type FiscalOfflineBarrierStatus={success:boolean;error?:string;barrier_reference?:string;registry_digest?:string;registered_device_count?:number;current_registered_device_count?:number;roster_changed?:boolean;acknowledged_device_count?:number;local_clear_candidate_count?:number;pending_device_count?:number;observed_unresolved_count?:number;unverified_receipt_count?:number;legacy_unknown_clients?:boolean;offline_lease_enforced?:boolean;local_queues_frozen?:boolean;whole_branch_verified?:boolean;receipt_payload_verified?:boolean;ready?:boolean};
export type FiscalOfflineDeviceBarrierList={success:boolean;error?:string;branch_id?:string;rows?:Array<{barrier_reference:string;period_start:string;through_date:string;roster_changed:boolean}>;local_queues_frozen?:boolean;ready?:boolean};
export type FiscalOfflineDrainAck={success:boolean;error?:string;ack_reference?:string;unresolved_count?:number;verified_receipt_count?:number;receipt_candidate_count?:number;local_candidate_clear?:boolean;local_queues_frozen?:boolean;whole_branch_verified?:boolean;receipt_payload_verified?:boolean;ready?:boolean};
export const accounting = {
  registerFiscalOfflineDevice(p:{p_branch_id:string;p_device_key:string;p_app_version:string},signal?:AbortSignal):ApiResult<FiscalOfflineDeviceRegistration>{return rpc('register_fiscal_offline_device',p,signal);},
  prepareFiscalOwnerOfflineBarrier(p:{p_branch_id:string;p_scope_id:string;p_scope_digest:string;p_request_id:string},signal?:AbortSignal):ApiResult<FiscalOfflineBarrierStatus>{return rpc('prepare_fiscal_owner_offline_barrier',p,signal);},
  getFiscalOwnerOfflineBarrierStatus(p:{p_branch_id:string;p_scope_id:string;p_scope_digest:string;p_barrier_reference:string},signal?:AbortSignal):ApiResult<FiscalOfflineBarrierStatus>{return rpc('get_fiscal_owner_offline_barrier_status',p,signal);},
  getFiscalOfflineDeviceBarriers(p:{p_branch_id:string;p_device_reference:string;p_device_key:string},signal?:AbortSignal):ApiResult<FiscalOfflineDeviceBarrierList>{return rpc('get_fiscal_offline_device_barriers',p,signal);},
  ackFiscalOfflineDrain(p:{p_branch_id:string;p_device_reference:string;p_device_key:string;p_barrier_reference:string;p_request_id:string;p_counts:number[];p_receipt_candidates:string[]},signal?:AbortSignal):ApiResult<FiscalOfflineDrainAck>{return rpc('ack_fiscal_offline_drain',p,signal);},
  prepareFiscalOwnerProgramBalances(p:{p_branch_id:string;p_scope_id:string;p_scope_digest:string;p_request_id:string},signal?:AbortSignal):ApiResult<FiscalProgramBalanceBundle>{return rpc('prepare_fiscal_owner_program_balances',p,signal);},
  getFiscalOwnerProgramStockPage(p:{p_branch_id:string;p_scope_id:string;p_scope_digest:string;p_bundle_id:string;p_bundle_digest:string;p_offset:number;p_limit:number},signal?:AbortSignal):ApiResult<FiscalProgramStockPage>{return rpc('get_fiscal_owner_program_stock_page',p,signal);},
  getFiscalOwnerProgramBalancePage(p:{p_branch_id:string;p_scope_id:string;p_scope_digest:string;p_bundle_id:string;p_bundle_digest:string;p_keys:string[]},signal?:AbortSignal):ApiResult<FiscalProgramBalancePage>{return rpc('get_fiscal_owner_program_balance_page',p,signal);},
  getFiscalOwnerFinalReviewPreview(p:{p_branch_id:string;p_plan_id:string;p_plan_digest:string},signal?:AbortSignal):ApiResult<FiscalFinalReviewPreview>{return rpc('get_fiscal_owner_final_review_preview',p,signal);},
  bindFiscalOwnerFinalReview(p:{p_branch_id:string;p_plan_id:string;p_plan_digest:string;p_preview_digest:string;p_request_id:string;p_reviewed:boolean},signal?:AbortSignal):ApiResult<FiscalFinalReviewBinding>{return rpc('bind_fiscal_owner_final_review',p,signal);},
  getOwnerPeriodCardSettlementCandidates(p:{p_branch_id:string;p_from_date:string;p_to_date:string},signal?:AbortSignal):ApiResult<FiscalCardSettlementScope>{return rpc('get_owner_period_card_settlement_candidates',p,signal);},
  saveOwnerPeriodCardSettlementCandidates(p:{p_branch_id:string;p_from_date:string;p_to_date:string;p_scope_digest:string;p_request_id:string;p_scope_mode:FiscalCardSettlementScopeMode;p_choices:Record<string,FiscalCardSettlementInput>},signal?:AbortSignal):ApiResult<FiscalCardSettlementSave>{return rpc('save_owner_period_card_settlement_candidates',p,signal);},
  getOwnerPeriodOpeningCandidates(p:{p_branch_id:string;p_from_date:string;p_to_date:string},signal?:AbortSignal):ApiResult<FiscalOpeningCandidateScope>{return rpc('get_owner_period_opening_candidates',p,signal);},
  saveOwnerPeriodOpeningCandidates(p:{p_branch_id:string;p_from_date:string;p_to_date:string;p_scope_digest:string;p_request_id:string;p_choices:Record<string,FiscalOpeningCandidateInput>},signal?:AbortSignal):ApiResult<FiscalOpeningCandidateSave>{return rpc('save_owner_period_opening_candidates',p,signal);},
  getFiscalOwnerSavedOpeningImportPreview(p:{p_branch_id:string;p_archive_id:string;p_source_digest:string;p_review_id:string;p_manifest_digest:string},signal?:AbortSignal):ApiResult<FiscalSavedOpeningImportPreview>{return rpc('get_fiscal_owner_saved_opening_import_preview',p,signal);},
  importFiscalOwnerSavedOpeningCandidates(p:{p_branch_id:string;p_archive_id:string;p_source_digest:string;p_review_id:string;p_manifest_digest:string;p_candidate_id:string;p_request_id:string},signal?:AbortSignal):ApiResult<FiscalSavedOpeningImportResult>{return rpc('import_fiscal_owner_saved_opening_candidates',p,signal);},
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
  canReviewFiscalPeriod(p: { p_branch_id: string }, signal?: AbortSignal): ApiResult<boolean> { return rpc('can_review_fiscal_period', p, signal); },
  getFiscalOwnerSavedPeriodReview(p:{p_branch_id:string;p_from_date:string;p_to_date:string},signal?:AbortSignal):ApiResult<FiscalSavedPeriodReview>{return rpc('get_fiscal_owner_saved_period_review',p,signal);},
  getFiscalLateCoordinateReview(p:{p_branch_id:string;p_archive_id:string;p_source_digest:string},signal?:AbortSignal):ApiResult<FiscalLateCoordinateReview>{return rpc('get_fiscal_late_coordinate_review',p,signal);},
  captureFiscalLateCoordinateReview(p:{p_branch_id:string;p_archive_id:string;p_source_digest:string;p_request_id:string},signal?:AbortSignal):ApiResult<FiscalLateCoordinateReview>{return rpc('capture_fiscal_late_coordinate_review',p,signal);},
  saveFiscalLateCoordinateProposal(p:{p_branch_id:string;p_archive_id:string;p_source_digest:string;p_review_id:string;p_manifest_digest:string;p_request_id:string;p_choices:Record<string,unknown>},signal?:AbortSignal):ApiResult<FiscalLateCoordinateProposal>{return rpc('save_fiscal_late_coordinate_proposal',p,signal);},
  getFiscalLateOpeningBasis(p:{p_branch_id:string;p_archive_id:string;p_source_digest:string},signal?:AbortSignal):ApiResult<{success:boolean;error?:string;archive_class?:string;archive_reference?:string;source_digest?:string;opening_date?:string;branches?:Record<string,{expected_days:number;consistent_days:number;missing_days:number;unresolved_days:number;terminal_status:string;recorded_terminal_cash_net:number|null;recorded_terminal_card_sales:number|null;historical_holdings_assessed:boolean;operational_obligations_protected:boolean}>;previous_proposal_digest?:string|null;previous_choices?:Record<string,Record<string,{mode:string;amount?:number;reference?:string;reason?:string;opening_date?:string}>>|null;ready?:boolean;owner_confirmation_available?:boolean;historically_certified?:boolean;whole_holdings_assessed?:boolean;opening_applied?:boolean;receipt_created?:boolean}>{return rpc('get_fiscal_late_opening_basis',p,signal);},
  saveFiscalLateOpeningProposal(p:{p_branch_id:string;p_archive_id:string;p_source_digest:string;p_request_id:string;p_choices:Record<string,unknown>},signal?:AbortSignal):ApiResult<{success:boolean;error?:string;proposal_digest?:string;submitted_at?:string;opening_date?:string;document_candidates?:number;deferred_unknown?:number;preserve_known?:number;explicit_reporting_zero_candidates?:number;operational_obligations_protected?:boolean;owner_document_candidates_verified?:boolean;ready?:boolean;historically_certified?:boolean;whole_holdings_assessed?:boolean;owner_confirmation_available?:boolean;opening_applied?:boolean;receipt_created?:boolean}>{return rpc('save_fiscal_late_opening_proposal',p,signal);},
  prepareFiscalLateObservedArchive(p:{p_branch_id:string;p_period_start:string;p_through_date:string;p_request_id:string},signal?:AbortSignal):ApiResult<{success:boolean;error?:string;archive_class?:string;archive_reference?:string;period_start?:string;through_date?:string;observed_at?:string;source_digest?:string;summary?:{branch_count:number;expected_days:number;recorded_consistent:number;saved_unverified:number;saved_conflicting:number;missing_saved_close:number;terminal_consistent_branches:number};ready?:boolean;pre_cutoff_capture?:boolean;historically_certified?:boolean;archive_complete_certified?:boolean;whole_holdings_assessed?:boolean;owner_confirmation_available?:boolean;opening_applied?:boolean;receipt_created?:boolean}>{return rpc('prepare_fiscal_late_observed_archive',p,signal);},
  advanceFiscalOwnerSourcePlan(p: {p_branch_id:string;p_through_date:string;p_request_id:string;p_limit:number},signal?:AbortSignal):ApiResult<{success:boolean;error?:string;ready?:boolean;scan_complete?:boolean;candidate_count?:number;processed?:number;verified_selected_sources?:number;unresolved_sources?:number;result_counts?:Record<string,number>;coverage_available?:boolean;whole_holdings_assessed?:boolean;opening_applied?:boolean;receipt_created?:boolean}> {return rpc('advance_fiscal_owner_source_plan',p,signal);},
  previewFiscalOwnerOpening(p: { p_branch_id: string; p_through_date: string; p_expected_digest: string | null; p_choices: Record<string, unknown> }, signal?: AbortSignal): ApiResult<{ success: boolean; error?: string; through_date?: string; source_digest?: string; proposal_digest?: string; coverage_available?: boolean; coverage_observed_at?: string | null; coverage_current_certified?: boolean; coverage_summary?: { branch_count?: number; coordinate_count?: number; saved_missing_dates?: number; saved_duplicate_dates?: number; saved_invalid_dates?: number; treasury_coordinates_without_selected_proof?: number; party_documents_without_selected_proof?: number; current_lots_without_selected_proof?: number; }; proposals?: Record<string, Record<string, { historical_amount: null; whole_category_assessed: boolean; known_evidence_protected: boolean; known_evidence_preserved?: boolean; owner_observation_verified?: boolean; proposal: unknown; applied: boolean }>>; ready?: boolean; owner_confirmation_available?: boolean; opening_applied?: boolean; receipt_created?: boolean }> { return rpc('preview_fiscal_owner_opening', p, signal); },
  advanceFiscalOwnerPeriodSourcePlan(p: {p_branch_id:string;p_period_start:string;p_through_date:string;p_request_id:string;p_limit:number},signal?:AbortSignal):ApiResult<{success:boolean;error?:string;ready?:boolean;scan_complete?:boolean;candidate_count?:number;processed?:number;verified_selected_sources?:number;unresolved_sources?:number;result_counts?:Record<string,number>;coverage_available?:boolean;whole_holdings_assessed?:boolean;opening_applied?:boolean;receipt_created?:boolean;requested_period_start?:string;selected_start_bound?:boolean;historical_range_certified?:boolean}> {return rpc('advance_fiscal_owner_period_source_plan',p,signal);},
  previewFiscalOwnerPeriodOpening(p: { p_branch_id: string; p_period_start: string; p_through_date: string; p_expected_digest: string | null; p_choices: Record<string, unknown> }, signal?: AbortSignal): ApiResult<{ success: boolean; error?: string; through_date?: string; source_digest?: string; proposal_digest?: string; coverage_available?: boolean; coverage_observed_at?: string | null; coverage_current_certified?: boolean; coverage_summary?: { branch_count?: number; coordinate_count?: number; saved_missing_dates?: number; saved_duplicate_dates?: number; saved_invalid_dates?: number; treasury_coordinates_without_selected_proof?: number; party_documents_without_selected_proof?: number; current_lots_without_selected_proof?: number; }; proposals?: Record<string, Record<string, { historical_amount: null; whole_category_assessed: boolean; known_evidence_protected: boolean; known_evidence_preserved?: boolean; owner_observation_verified?: boolean; proposal: unknown; applied: boolean }>>; ready?: boolean; owner_confirmation_available?: boolean; opening_applied?: boolean; receipt_created?: boolean; requested_period_start?: string; selected_start_bound?:boolean; historical_range_certified?:boolean }> { return rpc('preview_fiscal_owner_period_opening', p, signal); },
  prepareFiscalPeriodCapture(p: {p_branch_id:string;p_period_start:string;p_through_date:string;p_request_id:string},signal?:AbortSignal):ApiResult<{success:boolean;error?:string;capture_reference?:string;period_start?:string;through_date?:string;captured_at?:string;summary?:{branches:number;expected_prior_days:number;pinned_prior_days:number;uncovered_prior_days:number;historical_nonoperation_certified:boolean};pre_cutoff_capture?:boolean;historically_certified?:boolean;whole_holdings_assessed?:boolean;ready?:boolean;owner_confirmation_available?:boolean;opening_applied?:boolean;receipt_created?:boolean}>{return rpc('prepare_fiscal_period_capture',p,signal);},
  saveFiscalOwnerPeriodReview(p: {p_branch_id:string;p_period_start:string;p_through_date:string;p_expected_source_digest:string;p_expected_proposal_digest:string;p_choices:Record<string,unknown>;p_request_id:string},signal?:AbortSignal):ApiResult<{success:boolean;error?:string;available?:boolean;review_reference?:string;saved_at?:string;period_start?:string;through_date?:string;source_digest?:string;proposal_digest?:string;choice_count?:number;category_count?:number;replay?:boolean;choices?:Record<string,Record<string,{mode:string;reason:string;amount?:number;opening_date?:string}>>;coverage_rechecked?:boolean;current_review_bound?:boolean;ready?:boolean;historically_certified?:boolean;whole_holdings_assessed?:boolean;committed_fence_complete?:boolean;archive_complete?:boolean;owner_confirmation_available?:boolean;opening_applied?:boolean;receipt_created?:boolean}>{return rpc('save_fiscal_owner_period_review',p,signal);},
  getFiscalOwnerPeriodReview(p: {p_branch_id:string;p_period_start:string;p_through_date:string;p_expected_source_digest:string},signal?:AbortSignal):ApiResult<{success:boolean;error?:string;available?:boolean;review_reference?:string;saved_at?:string;period_start?:string;through_date?:string;source_digest?:string;proposal_digest?:string;choice_count?:number;category_count?:number;replay?:boolean;choices?:Record<string,Record<string,{mode:string;reason:string;amount?:number;opening_date?:string}>>;coverage_rechecked?:boolean;current_review_bound?:boolean;ready?:boolean;historically_certified?:boolean;whole_holdings_assessed?:boolean;committed_fence_complete?:boolean;archive_complete?:boolean;owner_confirmation_available?:boolean;opening_applied?:boolean;receipt_created?:boolean}>{return rpc('get_fiscal_owner_period_review',p,signal);},
  prepareFiscalOwnerHoldingsEvidence(p: {p_branch_id:string;p_source_class:string;p_review_id:string;p_source_digest:string;p_request_id:string},signal?:AbortSignal):ApiResult<FiscalOwnerHoldingsEvidence>{return rpc('prepare_fiscal_owner_holdings_evidence',p,signal);},
  getFiscalOwnerHoldingsEvidencePage(p: {p_branch_id:string;p_scope_id:string;p_scope_digest:string;p_filter_branch_id:string|null;p_kind:string|null;p_offset:number;p_limit:number},signal?:AbortSignal):ApiResult<FiscalOwnerHoldingsEvidence>{return rpc('get_fiscal_owner_holdings_evidence_page',p,signal);},
  prepareFiscalOwnerReportingOpenings(p:{p_branch_id:string;p_dry_run_id:string;p_dry_run_digest:string;p_request_id:string},signal?:AbortSignal):ApiResult<FiscalOwnerReportingOpeningPlan>{return rpc('prepare_fiscal_owner_reporting_openings',p,signal);},
  prepareFiscalOwnerAtomicDryRun(p:{p_branch_id:string;p_scope_id:string;p_scope_digest:string;p_request_id:string},signal?:AbortSignal):ApiResult<FiscalOwnerAtomicDryRun>{return rpc('prepare_fiscal_owner_atomic_dry_run',p,signal);},
  saveFiscalOwnerHoldingsEvidence(p: {p_branch_id:string;p_scope_id:string;p_scope_digest:string;p_request_id:string;p_entries:Record<string,{mode:'unavailable'}|{mode:'document_candidate';document_date:string;reference:string;document_amount?:string;document_currency?:string}>},signal?:AbortSignal):ApiResult<FiscalOwnerHoldingsEvidence>{return rpc('save_fiscal_owner_holdings_evidence',p,signal);},
  getFiscalPeriodTreasuryReport(p: {p_branch_id:string;p_from:string;p_to:string},signal?:AbortSignal): ApiResult<{success:boolean;error?:string;branch_id?:string;through_date?:string;next_start?:string;period_side?:'old'|'new';period_start?:string;period_end?:string;selected_period_start?:string|null;selected_period_end?:string;receipt_class?:string;rows?:Array<{kind:'close'|'transfer'|'missing_close'|'unverified_close';daily_close_id:string|null;business_date:string;cash:number|null;card:number|null;bank:number|null;source_status?:string;fiscal_source?:string}>;reporting_ending?:{cash:number;card:number;bank:number}|null;physical_balance_verified?:boolean;historically_certified?:boolean}> {return rpc('get_fiscal_period_treasury_report',p,signal);},
  getBranchTreasuryFinalCloses(p: { p_branch_id: string; p_limit: number }): ApiResult<{
    success: boolean;
    branch_id?: string;
    error?: string;
    through_date?: string;
    next_start?: string;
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
