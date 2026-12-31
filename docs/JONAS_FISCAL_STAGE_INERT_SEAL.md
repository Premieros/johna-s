# Jonas staged comprehensive fiscal seal (NOT active)

This is the next bounded production-style private contract, not a callable owner close. The existing #704 inert foundation is reproduced on exact current main. No registry, proposal, packet or receipt is initialized; no application/service grants, public mutating function, financial posting, balance correction, writer binding or scheduler change. `private.fiscal_stage_ready` is permanently false in this migration; it cannot be enabled by configuration. A separate audited integration migration must replace it only after every gate below exists. A test-local rollback-only substitution proves transaction mechanics, not that any real verified holdings exist.

## Atomic staged contract
The private function validates current active organization owner and independent permissions (not super-admin), exact immutable proposal/request and server-derived complete branch scope, ordered registry revisions, month/year boundaries, exact original saved closing row and digest, private verified evidence packet on every branch, and then appends one immutable receipt plus advances sealed-through metadata and scope revisions atomically. No prior source or financial balance is edited. Inactive branches are a conservative no-go until their obligations and topology rules are covered. The proposed packet format has explicit domain reference objects; no materializer exists and merely passing JSON cannot certify money, inventory or debt. Future trusted owner review/evidence sources must certify every reference, decisions and cutoff before readiness can be changed. The only read/write in this draft concerns private inaccessible metadata. The stage test covers default refusal, role/membership, complete scope, stale proposal, missing evidence, rollback, replay, immutable original source, and old/new date guard under synthetic substitution.

## Continuity and replay rules
A first seal requires an explicitly evidenced first period start for every complete branch; no missing first boundary can mean zero or an implicit calendar start. Every subsequent monthly or genuinely new annual seal must begin exactly the day after the previous common sealed-through date, with no skipped interval or overlap. A year containing already sealed months is a consolidated read-only annual review, not a second seal, opening balance, or zero/reset. The remaining unsealed months must be individually evidenced and sealed contiguously before annual report consolidation. The year-end calendar date alone does not establish that any branch business day ended; genuine evidence must resolve each branch's actual historical setting, local start/end/cutoff (overnight or shift-span), final saved day closes, late/in-flight work and any branch configuration changes. No source timestamps are normalized or inferred to make a period appear completed.

Even an idempotent same-request receipt is returned only after current active owner and full branch access, exact organization topology and existing branch registry scope are revalidated. A changed scope or revoked branch grant cannot expose the earlier receipt. Synthetic tests simulate a first January seal, revoked access/topology replay refusal, duplicate overlap, annual review-only, skipped March refusal and genuine next-February saved evidence before a second contiguous metadata seal. The hard false predicate and no application grants remain unchanged.

## Ordered integration plan (P0, no activation)
1. Establish exact complete writer/direct-table/trigger/scheduler catalogue and branch/business date semantics. UI contract alone is not a complete runtime writer catalogue. A writer can change effective-date, authority, stock, balances, open work or evidence. Each route must be classified explicitly, not by prefix. See inventory below.
2. Bind branch scope-first gate in all canonical mutating paths, with exact current authoritative date and scope resolved server-side, ordered branch rows and separate organization topology gate for create/archive/rebind. Re-read after acquiring existing locks, preserve exact validation; revise once per successful actual state change, including pending approvals/readiness, rollback no effects, idempotent no-op no revision. Never relabel historical transactions or write to closed dates.
3. Refactor due business-day scheduler into independent bounded branch/work-date transactions, no all-branch lock accumulation, truthful committed outputs; apply same effective-date and revision guard to each worker. Verify both concurrent close and ordinary writer orders, stale queued work, branch failure isolation.
4. Materialize genuine evidence from exact recorded branch closing report, verified physical cash count, bank/card unsettled evidence, debts, stock per unit/lot/location, pending transfers and all open operations. Reconcile documented gaps/older false balances. Owner's carry/revise/zero choices are explicit evidenced decisions, not blanket erasure; separately authorized audited ordinary corrections must precede re-preview. No packet can be built from missing data, inferred values or journal reconstructions alone. Define actual local cutoff and period boundaries across each branch, including inactive branch obligations and topology changes.
5. Integrate owner-only prepare/confirm endpoint with exact current membership and complete scope, source and revisions revalidated under the same durable ordered fence. No client-set actor, branch set, date or arbitrary packet trust. Append immutable receipt/opening evidence atomically; do not overwrite historical sources or balances. Ensure actual period history UI remains read-only and every effective-date writer refuses old movements. #716 remains review-only.
6. Prove all actual integrated writers in disposable native independent committed sessions (writer-first and owner-first, rollback, stale, duplicate/conflict, exact evidence, branch isolation, preserved report, old/new date), plus supported browser entrypoint. #715 and #717 are useful partial proof, but test-only overlays/harnesses are not production enforcement.

## Current source inventory
Exact current frontend API contract enumerates 189 RPC names. These 109 mutation-shaped or workflow/readiness candidates require classification and integration review; auth/printing/configuration-only paths must be proven irrelevant rather than assumed. Already tested individual writer families in #715 include treasury deposits/withdrawals/transfers, expense/reversal, collections and supplier allocation, procurement and purchase/return, normal/split checkout and returns, ordinary order/create/update/send/transfer/cancel, shift lifecycle, day closes, mixed/raw count apply. #717 committed harness tested deposit, expense, ordinary checkout and stock count lifecycle; neither draft changes canonical production writers. Outstanding P0 includes all not yet tested, direct alternative entries, approvals, correction/effective dates, warehouse/raw/production/waste, topology, scheduler.

- `add_inventory_batch`
- `add_statement_line`
- `add_stock_count_item`
- `adjust_raw_stock`
- `adjust_stock`
- `admin_data_delete_section`
- `admin_data_seed_all`
- `apply_stock_count`
- `approve_previewed_warehouse_transfer`
- `approve_stock_count`
- `approve_warehouse_transfer`
- `archive_returned_sale`
- `authorize_open_drawer`
- `bootstrap_initial_super_admin`
- `close_shift`
- `close_shift_with_open_orders`
- `complete_bank_reconciliation`
- `complete_own_organization_signup`
- `create_bank_reconciliation`
- `create_order`
- `create_organization_branch`
- `create_product`
- `create_purchase_order`
- `create_purchase_request`
- `create_raw_material`
- `create_rfq`
- `create_stock_count`
- `create_user`
- `create_warehouse_transfer`
- `day_close`
- `deactivate_branch`
- `delete_branch_cascade`
- `delete_demo_data`
- `delete_purchase_invoice`
- `delete_user`
- `detach_order`
- `edit_shift_expense`
- `enqueue_cloud_open_order_print`
- `enqueue_cloud_report_print`
- `finish_empty_kitchen_order`
- `finish_manual_cloud_print_job`
- `floor_plan_add_table`
- `floor_plan_create_area_with_tables`
- `floor_plan_set_main_area_table_count`
- `floor_plan_update_table`
- `force_close_shift`
- `link_employee_credit_account`
- `match_bank_line`
- `next_purchase_document_number`
- `next_sale_document_number`
- `open_shift`
- `pay_supplier`
- `pay_supplier_from_treasury`
- `perform_pos_order_action`
- `post_manual_journal`
- `post_shift_expense`
- `process_purchase`
- `process_purchase_return`
- `process_refund`
- `process_sale`
- `process_sale_idempotent`
- `process_sale_split`
- `process_sale_split_idempotent`
- `process_transfer`
- `process_treasury_deposit`
- `process_treasury_transfer_v2`
- `process_treasury_withdrawal`
- `receive_employee_credit_payment`
- `receive_payment`
- `receive_purchase_order`
- `reconcile_offline_sale`
- `record_login_failure`
- `record_login_success`
- `record_supplier_quotation`
- `record_user_issue`
- `reject_stock_count`
- `reject_warehouse_transfer`
- `remove_stock_count_item`
- `replace_product_units`
- `reserve_manual_cloud_print_job`
- `reverse_shift_expense`
- `revise_pending_warehouse_transfer`
- `save_cashier_area_settings`
- `seed_demo_data`
- `seed_opening_balances`
- `select_supplier_quotation`
- `send_to_kitchen`
- `set_order_checkout_discount`
- `set_order_status`
- `set_public_tenant_registration_enabled`
- `set_raw_material_price`
- `set_supplier_opening_balance`
- `set_table_status`
- `submit_stock_count`
- `transfer_order_item_to_table`
- `transfer_order_items_to_table`
- `transfer_order_operator`
- `try_auto_close_branch_shift`
- `update_branch`
- `update_branch_financial_visibility_settings`
- `update_financial_visibility_settings`
- `update_order`
- `update_purchase_invoice`
- `update_purchase_order_status`
- `update_purchase_request_status`
- `update_rfq_status`
- `update_stock_count_item`
- `update_user_password`
- `upsert_expense_routing_rule`

The following 80 remaining read-shaped/other names still require source classification for side effects (do not assume safe based on naming):
- `get_accessible_treasury_accounts`
- `get_active_shift`
- `get_aging_summary`
- `get_ap_aging`
- `get_ar_aging`
- `get_balance_sheet`
- `get_bank_reconciliation`
- `get_branch_activity_snapshot`
- `get_branch_financial_visibility_settings`
- `get_branch_treasury_day_close_reconciliation`
- `get_branch_treasury_final_close_report`
- `get_branch_treasury_final_closes`
- `get_cash_flow`
- `get_cashier_area_settings`
- `get_consumption_latest_report`
- `get_cost_history`
- `get_costing_overview`
- `get_costing_sales_summary`
- `get_current_business_day`
- `get_current_raw_material_valuation`
- `get_dashboard_sales_snapshot`
- `get_day_closing_range_report`
- `get_day_closing_report`
- `get_employee_credit_balances`
- `get_employee_receivables_period_summary`
- `get_expense_routing_rules`
- `get_expiring_batches`
- `get_financial_reconciliation_report`
- `get_general_ledger`
- `get_historical_sale_cost_estimates`
- `get_income_statement`
- `get_inventory_item_statement`
- `get_journals`
- `get_journals_page`
- `get_kitchen_completed_history`
- `get_kitchen_order_context`
- `get_login_email`
- `get_low_stock_alerts`
- `get_low_stock_summary`
- `get_movement_actor_labels`
- `get_open_order_print_state`
- `get_operational_report_dataset`
- `get_operational_report_metrics`
- `get_operational_report_page`
- `get_operational_stock_source`
- `get_order_margin`
- `get_party_statement`
- `get_period_close_raw_movements`
- `get_period_close_raw_report`
- `get_product_costing_detail`
- `get_purchase_backorders`
- `get_purchase_receipts`
- `get_raw_consumption_latest_cost`
- `get_raw_material_consumption_report`
- `get_raw_material_cost_history`
- `get_raw_material_financial_report`
- `get_raw_material_latest_valuation`
- `get_raw_material_stock_summary`
- `get_recorded_consumption_breakdown`
- `get_recorded_consumption_report`
- `get_rfq_comparison`
- `get_sales_by_payment_report`
- `get_sales_component_reconciliation_report`
- `get_shift_closing_report`
- `get_shift_sale_tenders`
- `get_sold_recipe_consumption_report`
- `get_stock_valuation`
- `get_stock_valuation_summary`
- `get_supplier_evaluation`
- `get_supplier_opening_balance`
- `get_supplier_price_impact`
- `get_supplier_statement`
- `get_system_health_snapshot`
- `get_treasury_account_statement`
- `get_treasury_balances`
- `get_trial_balance`
- `get_trial_balance_summary`
- `get_user_issue_summary`
- `list_delayed_cloud_print_jobs`
- `list_pos_order_transfer_targets`

Direct frontend table access (all 62 names from the same contract; inspect mutation methods, RLS/triggers and effective business date per table, distinguish read-only report projections):
- `approval_policies`
- `approval_requests`
- `audit_log`
- `branch_online_pricing`
- `branch_settings`
- `branches`
- `categories`
- `chart_of_accounts`
- `cloud_print_jobs`
- `customers`
- `dining_areas`
- `dining_tables`
- `expenses`
- `features`
- `inventory`
- `inventory_movements`
- `inventory_unit_batches`
- `inventory_unit_recipe_units`
- `inventory_unit_recipes`
- `inventory_units`
- `kitchen_stations`
- `measurement_units`
- `order_items`
- `order_kitchen_inventory_events`
- `order_kitchen_sends`
- `orders`
- `organization_feature_overrides`
- `organization_members`
- `organization_settings`
- `organizations`
- `product_components`
- `product_unit_links`
- `product_units`
- `products`
- `purchase_items`
- `purchase_request_items`
- `purchase_requests`
- `purchases`
- `raw_material_batches`
- `raw_material_inventory`
- `raw_material_warehouse_inventory`
- `raw_materials`
- `recipe_items`
- `recipes`
- `roles`
- `sale_items`
- `sale_payments`
- `sales`
- `settings`
- `shift_operations`
- `shifts`
- `stock_transactions`
- `suppliers`
- `system_settings`
- `treasury_accounts`
- `treasury_transactions`
- `units`
- `users`
- `warehouse_transfer_items`
- `warehouses`
- `waste_categories`
- `waste_entries`

Server-only procedures, trigger-driven writes, cron/scheduler, offline/background workers, direct administrative repair/import paths and internal delegation not enumerated by this frontend contract must be independently enumerated and adjudicated before the readiness gate can change. In particular `run_due_business_day_closes` current all-branch transaction must be replaced by bounded per-branch commit strategy, and payment/expense/refund historical correction paths and source-date semantics must be reviewed. This inventory is not an assurance of complete backend coverage; that remains an explicit hard blocker.
