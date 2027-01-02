import {expect,test} from '@playwright/test';
import {ALL_PERMISSIONS} from '../../src/lib/permissionDefs';
import {mockSupabaseRealtime} from './mock-supabase-realtime';
const origin=process.env.VITE_SUPABASE_URL||'https://azzdesuowpdcoflmyezn.supabase.co';
const actor='00000000-0000-0000-0000-000000000091',branch='00000000-0000-0000-0000-000000000092',org='00000000-0000-0000-0000-000000000093',rawId='00000000-0000-0000-0000-000000000094',warehouseId='00000000-0000-0000-0000-000000000095';
const base64=(x:unknown)=>Buffer.from(JSON.stringify(x)).toString('base64url');
test('owner prospective cutoff review mobile WebKit scroll layout never confirms a close',async({page})=>{
 test.setTimeout(90000);
 const profile={id:actor,email:'owner@example.test',full_name:'QA Owner',role:'owner',is_active:true,branch_id:branch,username:'qa-owner',created_at:'2026-12-01T00:00:00Z'};
 const jwt=[base64({alg:'none',typ:'JWT'}),base64({aud:'authenticated',role:'authenticated',sub:actor,exp:Math.floor(Date.now()/1000)+3600}),'qa-only-signature'].join('.');
 const session={access_token:jwt,refresh_token:'qa-only-refresh',expires_in:3600,expires_at:Math.floor(Date.now()/1000)+3600,token_type:'bearer',
  user:{id:actor,aud:'authenticated',role:'authenticated',email:profile.email,user_metadata:{},app_metadata:{}}};
 const branchRow={id:branch,name:'QA owner branch',name_en:'QA owner branch',organization_id:org,is_active:true};
 const config={branch_id:branch,business_day_mode:'fixed_time',business_day_start:'08:00:00',business_day_end:'03:00:00',auto_close_shift_at_day_end:false,currency:'EGP'};
 const captureRequests:unknown[]=[];
 const batchProducts=['00000000-0000-0000-0000-000000000201','00000000-0000-0000-0000-000000000202'],batchUnits=['00000000-0000-0000-0000-000000000203','00000000-0000-0000-0000-000000000204'],batchSupplier='00000000-0000-0000-0000-000000000205';
 let batchMode=false,batchReady=false;const batchAdmissions:unknown[]=[],batchWrites:unknown[]=[],batchSerials:unknown[]=[],legacyBatchWrites:unknown[]=[];
 const batchRawSecond='00000000-0000-0000-0000-000000000207',batchRawUnit='00000000-0000-0000-0000-000000000208';const rawBatchAdmissions:unknown[]=[],rawBatchWrites:unknown[]=[],mixedAdmissions:unknown[]=[],mixedWrites:unknown[]=[];let mixedReady=false;
 const selectedReviewReads:unknown[]=[],selectedReviewSaves:unknown[]=[];let storedReviewChoices:unknown=null;
 const reviewResult={success:true,available:true,review_reference:'qa-selected-review',saved_at:'2027-01-01T05:30:00Z',period_start:'2026-01-01',through_date:'2026-12-31',source_digest:'qa-bound-digest',proposal_digest:'qa-checked-proposal',choice_count:2,category_count:3,coverage_rechecked:true,current_review_bound:true,ready:false,historically_certified:false,whole_holdings_assessed:false,committed_fence_complete:false,archive_complete:false,owner_confirmation_available:false,opening_applied:false,receipt_created:false};
 const evidencePrepares:unknown[]=[],evidenceSaves:unknown[]=[],programPrepares:unknown[]=[],finalBindings:unknown[]=[];
 const programSummary={recorded_event_count:4,unresolved_event_count:1,verified_journal_count:2,verified_inventory_movement_count:1,quantity_only_movement_count:0,unresolved_core_count:1,verified_cash_groups:1,unresolved_cash_groups:0,party_count:1,reconciled_party_count:0,no_recorded_party_count:0,unresolved_party_count:1,party_scope_blockers:0,stock_coordinate_count:1,stock_quantity_known_count:1,stock_value_known_count:1,stock_scope_issue_count:0};
 const evidenceKeys={warehouse:'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',customer:'ffffffffffffffffffffffffffffffff',treasury:'11111111111111111111111111111111'};
 function evidenceScope(p:{p_source_class:string;p_review_id:string;p_source_digest:string}){const late=p.p_source_class==='late_coordinate_review';return {success:true,scope_reference:late?'qa-holdings-late':'qa-holdings-selected',scope_digest:(late?'d':'c').repeat(32),source_class:p.p_source_class,review_reference:p.p_review_id,source_digest:p.p_source_digest,period_start:'2026-01-01',through_date:'2026-12-31',opening_date:'2027-01-01',observed_at:'2027-01-01T06:20:00Z',branch_scope:[branch],coordinate_count:3,record_counts_not_balances:true,known_obligations_preserved:true,owner_documents_verified:false,historically_certified:false,whole_holdings_assessed:false,owner_confirmation_available:false,ready:false,opening_applied:false,receipt_created:false};}
 const evidenceScopes=new Map<string,ReturnType<typeof evidenceScope>>();
 const evidenceChoices=new Map<string,Record<string,{mode:string;document_date?:string;reference?:string;verified?:boolean;document_date_class?:string;document_amount?:string;document_currency?:string;amount_status?:string}>>();
 const consulted:unknown[]=[],planReads:unknown[]=[],periodReads:unknown[]=[],mutations:string[]=[],sourcePlanReads:Array<{p_request_id:string;p_branch_id:string;p_period_start:string;p_through_date:string;p_limit:number}>=[];
 const obligationReads:unknown[]=[],archiveReads:unknown[]=[],savedSalesReads:unknown[]=[];let receiptMode=false,lateMode=false,lateReceiptMode=false;const lateDateReports:unknown[]=[];const lateArchiveRequests:unknown[]=[],lateBasisRequests:unknown[]=[],lateProposalRequests:unknown[]=[];const frozenEnrichment:string[]=[];const coordinateCaptures:unknown[]=[],coordinateProposals:unknown[]=[],savedCandidateImports:unknown[]=[];let monthlyImported=false;const cashKey='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',bankKey='bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
 await page.addInitScript(()=>{localStorage.setItem('pos_lang','en');localStorage.setItem('pos_lang_preference_locked','1');});
 await page.addInitScript(()=>{
  const w=window as unknown as {__frozenPrinted?:string;open:typeof window.open};
  w.open=(()=>({document:{write:(html:string)=>{w.__frozenPrinted=html;},close:()=>{}}})) as unknown as typeof window.open;
 });
 await page.setViewportSize({width:390,height:844});
 await mockSupabaseRealtime(page);
 await page.route(`${origin}/auth/v1/**`,route=>route.fulfill({json:route.request().url().includes('/user')?session.user:route.request().url().includes('/token')?session:{}}));
 await page.route(`${origin}/rest/v1/**`,route=>{
  const path=new URL(route.request().url()).pathname,method=route.request().method();
  const single=(route.request().headers()['accept']||'').includes('application/vnd.pgrst.object+json');
  const one=(value:unknown)=>route.fulfill({json:single?value:[value]});
  if(/\/rpc\/(?:.*prospective.*|.*confirm.*fiscal.*|.*fiscal.*confirm.*|day_close|close_shift|seed_opening_balances)$/.test(path))mutations.push(path);
  if(path.endsWith('/users'))return one(profile);
  if(path.endsWith('/branches'))return one(branchRow);
  if(batchMode&&path.endsWith('/products'))return route.fulfill({json:batchProducts.map((id,i)=>({id,name:'QA Batch Product '+(i+1),branch_id:branch,is_active:true,product_type:'ready',cost_price:0,sale_price:20}))});
  if(batchMode&&path.endsWith('/suppliers'))return route.fulfill({json:[{id:batchSupplier,name:'QA Batch Supplier',branch_id:branch,is_active:true}]});
  if(batchMode&&path.endsWith('/rpc/get_raw_material_current_prices'))return route.fulfill({json:[]});
  if(path.endsWith('/rpc/get_fiscal_product_purchase_batch_admission')){
   const payload=route.request().postDataJSON();batchAdmissions.push(payload);
   return route.fulfill({json:batchReady?{success:true,mode:'fiscal',ready:true,business_date:'2027-02-01',items:batchProducts.map((id,i)=>({product_id:id,unit_id:batchUnits[i],unit_name:'piece'})),eligible_cash_account_id:null,eligible_cash_account_name:null}:{success:true,mode:'fiscal',ready:false,error:'FISCAL_FRESH_PRODUCT_BATCH_NOT_READY'}});
  }
  if(path.endsWith('/rpc/get_fiscal_mixed_purchase_batch_admission')){
   mixedAdmissions.push(route.request().postDataJSON());
   return route.fulfill({json:mixedReady?{success:true,mode:'fiscal',ready:true,business_date:'2027-02-01',items:[{product_id:batchProducts[0],unit_id:batchUnits[0],unit_name:'piece'},{raw_material_id:rawId,unit_id:batchRawUnit,unit_name:'g'}],eligible_cash_account_id:null,eligible_cash_account_name:null}:{success:true,mode:'fiscal',ready:false,error:'FISCAL_FRESH_MIXED_BATCH_NOT_READY'}});
  }
  if(path.endsWith('/rpc/process_fiscal_mixed_purchase_batch')){mixedWrites.push(route.request().postDataJSON());return route.fulfill({json:{success:true,purchase_id:'00000000-0000-0000-0000-000000000210'}});}
  if(path.endsWith('/rpc/get_fiscal_raw_purchase_batch_admission')){
   const payload=route.request().postDataJSON();rawBatchAdmissions.push(payload);
   return route.fulfill({json:{success:true,mode:'fiscal',ready:true,business_date:'2027-02-01',items:[rawId,batchRawSecond].map(id=>({raw_material_id:id,unit_id:batchRawUnit,unit_name:'g'})),eligible_cash_account_id:null,eligible_cash_account_name:null}});
  }
  if(path.endsWith('/rpc/process_fiscal_raw_purchase_batch')){rawBatchWrites.push(route.request().postDataJSON());return route.fulfill({json:{success:true,purchase_id:'00000000-0000-0000-0000-000000000209'}});}
  if(path.endsWith('/rpc/next_purchase_document_number')){batchSerials.push(route.request().postDataJSON());return route.fulfill({json:{success:true,number:'QA-BATCH-'+(100+batchSerials.length)}});}
  if(path.endsWith('/rpc/process_fiscal_product_purchase_batch')){batchWrites.push(route.request().postDataJSON());return route.fulfill({json:{success:true,purchase_id:'00000000-0000-0000-0000-000000000206'}});}
  if(path.endsWith('/rpc/process_purchase')){legacyBatchWrites.push(route.request().postDataJSON());return route.fulfill({json:{success:false,error:'UNEXPECTED_LEGACY_PURCHASE'}});}
  if(batchMode&&path.endsWith('/raw_materials'))return route.fulfill({json:[{id:rawId,name:'QA recorded raw',branch_id:branch,is_active:true,unit_id:batchRawUnit,unit:{id:batchRawUnit,name:'Gram',symbol:'g'}},{id:batchRawSecond,name:'QA second raw',branch_id:branch,is_active:true,unit_id:batchRawUnit,unit:{id:batchRawUnit,name:'Gram',symbol:'g'}}]});
  if(path.endsWith('/raw_materials'))return route.fulfill({json:[{id:rawId,name:'QA recorded raw',branch_id:branch,is_active:true}]});
  if(path.endsWith('/warehouses'))return route.fulfill({json:[{id:warehouseId,name:'QA source warehouse',branch_id:branch,is_active:true}]});
  if(path.endsWith('/branch_settings'))return one(config);
  if(path.endsWith('/organizations'))return one({id:org,name:'QA Organization',is_active:true});
  if(path.endsWith('/organization_settings'))return one({organization_id:org,currency:'EGP'});
  if(path.endsWith('/roles'))return one({role:'owner',name_ar:'المالك',name_en:'Owner',permissions:ALL_PERMISSIONS,scope:'global',is_active:true});
  if(path.endsWith('/settings'))return one({id:'qa',currency:'EGP',language:'en',theme:'light'});
  if(path.endsWith('/rpc/get_my_disabled_organization_modules'))return route.fulfill({json:[]});
  if(path.endsWith('/rpc/get_login_email'))return route.fulfill({json:{success:true,email:profile.email}});
  if(path.endsWith('/rpc/can_review_fiscal_period'))return route.fulfill({json:route.request().postDataJSON().p_branch_id===branch});
  if(path.endsWith('/rpc/prepare_fiscal_owner_program_balances')){
   const p=route.request().postDataJSON();programPrepares.push(p);
   return route.fulfill({json:{success:true,bundle_reference:'qa-program',bundle_digest:'a'.repeat(32),scope_reference:p.p_scope_id,scope_digest:p.p_scope_digest,summary:programSummary,program_recorded_sources_prepared:true,external_documents_required:['cash_count','bank_statement','card_provider_statements'],historically_certified:false,operational_balance_changed:false,opening_applied:false,receipt_created:false,source_financial_complete:false,ready:false}});
  }
  if(path.endsWith('/rpc/get_fiscal_owner_program_stock_page')){
   const p=route.request().postDataJSON();return route.fulfill({json:{success:true,branch_id:p.p_branch_id,scope_reference:p.p_scope_id,bundle_reference:p.p_bundle_id,bundle_digest:p.p_bundle_digest,terminal_date:'2026-12-31',opening_date:'2027-01-01',observed_at:'2027-01-01T03:00:00Z',offset:p.p_offset,limit:p.p_limit,total:1,rows:[{key:'7'.repeat(32),kind:'raw',item_label:'QA archived material',warehouse_label:'QA archived warehouse',terminal_quantity:5,terminal_recorded_value:null,recorded_currency:null,new_movement_quantity_as_observed:2,quantity_as_observed:7,quantity_status:'recorded_quantity_reconciled',value_status:'unresolved',usable:true}],recorded_candidate_only:true,historically_certified:false,current_balance:false,operational_balance_changed:false,ready:false}});
  }
  if(path.endsWith('/rpc/get_fiscal_owner_program_balance_page')){
   const p=route.request().postDataJSON();const rows=(p.p_keys as string[]).map(key=>({key,status:key===evidenceKeys.warehouse?'recorded_stock_candidate':key===evidenceKeys.customer?'unresolved':'external_document_required',recorded_old_book_candidate:null,recorded_current_document_debt:null,stock_coordinates:key===evidenceKeys.warehouse?1:null,stock_quantity_known:key===evidenceKeys.warehouse?1:null,stock_value_known:key===evidenceKeys.warehouse?1:null}));
   return route.fulfill({json:{success:true,scope_reference:p.p_scope_id,bundle_reference:p.p_bundle_id,bundle_digest:p.p_bundle_digest,rows,recorded_candidate_only:true,historically_certified:false,operational_balance_changed:false,ready:false}});
  }
  if(path.endsWith('/rpc/get_fiscal_owner_final_review_preview')){
   const p=route.request().postDataJSON();
   return route.fulfill({json:{success:true,plan_reference:p.p_plan_id,plan_digest:p.p_plan_digest,preview_digest:'b'.repeat(32),program_bundle_available:true,program_bundle_reference:'qa-program',program_bundle_digest:'a'.repeat(32),program_summary:programSummary,recorded_source_status:{success:true,recorded_source_proof_complete_candidate:false,old_expected_days:31,old_consistent_days:1,event_count:4,recorded_effect_count:2,recorded_metadata_count:1,unresolved_event_count:1,branch_rows:[],blockers:['ACTIVE_SOURCE_EFFECTS_UNRESOLVED'],unit_opening_holdings_certified:false,historical_physical_balances_verified:false,external_documents_assessed:false,writer_fence_proven:false,source_financial_complete:false,owner_confirmation_available:false,ready:false,source_readiness_digest:'f'.repeat(32)},offline_drain_status:{success:true,barrier_available:true,registered_device_count:2,current_registered_device_count:2,acknowledged_device_count:1,local_clear_candidate_count:1,observed_unresolved_count:0,unverified_receipt_count:0,roster_changed:false,legacy_unknown_clients:true,offline_lease_enforced:false,local_queues_frozen:false,receipt_payload_verified:false,whole_branch_verified:false,ready:false,blockers:['LEGACY_CLIENT_COVERAGE_UNKNOWN'],offline_drain_readiness_digest:'9'.repeat(32)},card_proposal_available:true,card_proposal_complete:true,card_candidate_reference:'qa-card-candidate',card_choices_digest:'c'.repeat(32),card_scope_digest:'d'.repeat(32),card_documented_count:1,card_expected_count:1,card_scope_mode:'branches',card_choices:[{key:'9'.repeat(32),branch_id:branch,currency:'EGP',mode:'documented_none',all_providers:true,document_date:'2027-01-01',reference:'QA provider none'}],can_bind_review:true,coverage_digest:'e'.repeat(32),coverage_count:3,coverage_unresolved_count:1,coverage_summary:{treasury:{total:1,covered:1,unresolved:0},warehouse:{total:1,covered:1,unresolved:0},customer:{total:1,covered:0,unresolved:1}},review_only:true,historically_certified:false,operational_balance_changed:false,ready:false,period_sealed:false,receipt_created:false}});
  }
  if(path.endsWith('/rpc/bind_fiscal_owner_final_review')){
   const p=route.request().postDataJSON();finalBindings.push(p);return route.fulfill({json:{success:true,binding_reference:'qa-binding',preview_digest:p.p_preview_digest,bound_card_candidate:'qa-card-candidate',bound_program_bundle:'qa-program',coverage_digest:'e'.repeat(32),coverage_count:3,coverage_unresolved_count:1,recorded_source_readiness_digest:'f'.repeat(32),recorded_source_complete_candidate:false,offline_drain_readiness_digest:'9'.repeat(32),offline_drain_complete_candidate:false,review_bound_only:true,ready:false,historically_certified:false,operational_balance_changed:false,period_sealed:false,receipt_created:false}});
  }
  if(path.endsWith('/rpc/prepare_fiscal_owner_reporting_openings')){
   const payload=route.request().postDataJSON();
   return route.fulfill({json:{success:true,plan_reference:'qa-opening-plan',dry_run_reference:payload.p_dry_run_id,dry_run_digest:payload.p_dry_run_digest,opening_date:'2027-01-01',line_manifest_digest:'f'.repeat(32),line_count:1,unresolved_count:2,replay:false,materialized_at:'2027-01-01T06:23:00Z',reporting_openings_materialized:true,historical_amounts_verified:false,operational_balance_changed:false,known_obligations_preserved:true,whole_holdings_assessed:false,archive_complete:false,writer_fence_complete:false,owner_confirmation_available:false,ready:false,opening_applied:false,receipt_created:false,rows:[{branch_id:branch,account_label:'QA Cash',account_type:'cash',amount:0,currency:'EGP',source_mode:'owner_document_reporting_opening'}]}});
  }
  if(path.endsWith('/rpc/prepare_fiscal_owner_atomic_dry_run')){
   const payload=route.request().postDataJSON();const s=evidenceScopes.get(payload.p_scope_id);if(!s||s.scope_digest!==payload.p_scope_digest)return route.fulfill({json:{success:false,error:'FISCAL_HOLDINGS_SCOPE_UNKNOWN'}});
   return route.fulfill({json:{...s,dry_run_reference:'qa-dry-run',dry_run_digest:'e'.repeat(32),prepared_at:'2027-01-01T06:22:00Z',replay:false,
    current_source_coordinates_bound:3,owner_document_candidates:1,owner_reporting_document_choices_bound:s.source_class==='late_coordinate_review'?1:0,owner_reporting_zero_choices_bound:0,treasury_choices_unresolved:s.source_class==='late_coordinate_review'?0:1,known_obligation_coordinates_preserved_unassessed:2,invalid_scope_coordinates:0,
    owner_document_independently_verified:false,historical_amounts_verified:false,pinned_consistent_days:null,recorded_gl_branch_count:1,unresolved_old_dates:2,registry_revision_scope_complete:false,writer_fence_complete:false,archive_complete:false}});
  }
  if(path.endsWith('/rpc/prepare_fiscal_owner_offline_barrier')||path.endsWith('/rpc/get_fiscal_owner_offline_barrier_status')){
   const payload=route.request().postDataJSON(),scope=evidenceScopes.get(payload.p_scope_id);if(!scope||scope.scope_digest!==payload.p_scope_digest)return route.fulfill({json:{success:false,error:'FISCAL_OFFLINE_OWNER_SCOPE_REQUIRED'}});
   return route.fulfill({json:{success:true,barrier_reference:'qa-offline-barrier',registry_digest:'e'.repeat(32),registered_device_count:2,current_registered_device_count:2,acknowledged_device_count:1,local_clear_candidate_count:1,pending_device_count:1,observed_unresolved_count:0,unverified_receipt_count:0,roster_changed:false,legacy_unknown_clients:true,offline_lease_enforced:false,local_queues_frozen:false,receipt_payload_verified:false,whole_branch_verified:false,ready:false}});
  }
  if(path.endsWith('/rpc/prepare_fiscal_owner_holdings_evidence')){
   const payload=route.request().postDataJSON();evidencePrepares.push(payload);const s=evidenceScope(payload);evidenceScopes.set(s.scope_reference,s);
   return route.fulfill({json:s});
  }
  if(path.endsWith('/rpc/get_fiscal_owner_holdings_evidence_page')){
   const payload=route.request().postDataJSON();const s=evidenceScopes.get(payload.p_scope_id);if(!s)return route.fulfill({json:{success:false}});
   const choices=evidenceChoices.get(s.scope_reference)??{};
   const all=[{key:evidenceKeys.warehouse,kind:'warehouse',label:'QA Warehouse',document_type:'warehouse_count',record_count:5},
    {key:evidenceKeys.customer,kind:'customer',label:'QA Customer',document_type:'customer_statement',record_count:3},
    {key:evidenceKeys.treasury,kind:'treasury',label:'QA Cash',document_type:'cash_count',record_count:2}];
   const filtered=all.filter(x=>!payload.p_kind||payload.p_kind===x.kind);
   const rows=filtered.slice(payload.p_offset,payload.p_offset+payload.p_limit).map(x=>({...x,branch_id:branch,scope_valid:true,verified:false,candidate:choices[x.key]??null,submitted_at:choices[x.key]?'2027-01-01T06:21:00Z':null}));
   return route.fulfill({json:{...s,rows,filtered_count:filtered.length,document_candidate_count:Object.values(choices).filter(c=>c.mode==='document_candidate').length,unavailable_count:Object.values(choices).filter(c=>c.mode==='unavailable').length,offset:payload.p_offset,limit:payload.p_limit,current_source_rechecked:false}});
  }
  if(path.endsWith('/rpc/save_fiscal_owner_holdings_evidence')){
   const payload=route.request().postDataJSON();evidenceSaves.push(payload);const s=evidenceScopes.get(payload.p_scope_id);if(!s)return route.fulfill({json:{success:false}});
   const entries=payload.p_entries as Record<string,{mode:string;document_date?:string;reference?:string}>;
   const stored={...evidenceChoices.get(s.scope_reference),...Object.fromEntries(Object.entries(entries).map(([key,c])=>[key,{...c,verified:false,...(c.mode==='document_candidate'?{document_date_class:'boundary_dated_candidate'}:{}),...('document_amount' in c?{amount_status:'owner_document_candidate'}:{})}]))};evidenceChoices.set(s.scope_reference,stored);
   return route.fulfill({json:{...s,submission_digest:'qa-evidence-submission',submitted_at:'2027-01-01T06:21:00Z',saved_document_candidates:Object.values(entries).filter(c=>c.mode==='document_candidate').length,saved_unavailable:Object.values(entries).filter(c=>c.mode==='unavailable').length,current_source_rechecked:true}});
  }
  if(path.endsWith('/rpc/get_fiscal_owner_period_review')){
   selectedReviewReads.push(route.request().postDataJSON());
   return route.fulfill({json:storedReviewChoices?{...reviewResult,replay:true,choices:storedReviewChoices}:{success:true,available:false,ready:false}});
  }
  if(path.endsWith('/rpc/save_fiscal_owner_period_review')){
   const payload=route.request().postDataJSON();selectedReviewSaves.push(payload);storedReviewChoices=payload.p_choices;
   return route.fulfill({json:{...reviewResult,replay:false}});
  }
  if(path.endsWith('/rpc/prepare_fiscal_period_capture')){
   const payload=route.request().postDataJSON();captureRequests.push(payload);
   return route.fulfill({json:{success:false,error:'FISCAL_LIVE_CUTOFF_REQUIRED'}});
  }
  if(path.endsWith('/rpc/advance_fiscal_owner_period_source_plan')){
   const payload=route.request().postDataJSON();sourcePlanReads.push(payload);
   if(lateMode)return route.fulfill({json:{success:false,error:'FISCAL_OPENING_CAPTURE_UNAVAILABLE'}});
   const done=sourcePlanReads.length>=2;
   return route.fulfill({json:{success:true,requested_period_start:payload.p_period_start,selected_start_bound:true,historical_range_certified:false,ready:false,scan_complete:done,candidate_count:21,processed:done?21:20,verified_selected_sources:done?9:8,unresolved_sources:12,coverage_available:done,whole_holdings_assessed:false,opening_applied:false,receipt_created:false}});
  }
  if(path.endsWith('/rpc/get_fiscal_late_opening_basis')){
   const payload=route.request().postDataJSON();lateBasisRequests.push(payload);
   return route.fulfill({json:{success:true,archive_class:'late_observed_saved_closes',archive_reference:payload.p_archive_id,source_digest:payload.p_source_digest,opening_date:'2027-01-01',branches:{[branch]:{expected_days:payload.p_archive_id==='qa-late-month-archive'?31:365,consistent_days:payload.p_archive_id==='qa-late-month-archive'?20:100,missing_days:payload.p_archive_id==='qa-late-month-archive'?9:263,unresolved_days:2,terminal_status:'recorded_consistent',recorded_terminal_cash_net:125,recorded_terminal_card_sales:50,historical_holdings_assessed:false,operational_obligations_protected:true}},previous_proposal_digest:null,previous_choices:null,ready:false,owner_confirmation_available:false,historically_certified:false,whole_holdings_assessed:false,opening_applied:false,receipt_created:false}});
  }
  if(path.endsWith('/rpc/save_fiscal_late_opening_proposal')){
   lateProposalRequests.push(route.request().postDataJSON());
   return route.fulfill({json:{success:true,proposal_digest:'qa-draft',submitted_at:'2027-01-01T06:03:00Z',opening_date:'2027-01-01',document_candidates:1,deferred_unknown:1,preserve_known:1,explicit_reporting_zero_candidates:0,operational_obligations_protected:true,owner_document_candidates_verified:false,ready:false,historically_certified:false,whole_holdings_assessed:false,owner_confirmation_available:false,opening_applied:false,receipt_created:false}});
  }
  if(path.endsWith('/rpc/capture_fiscal_late_coordinate_review')||path.endsWith('/rpc/get_fiscal_late_coordinate_review')){
   const payload=route.request().postDataJSON();coordinateCaptures.push(payload);const mo=payload.p_archive_id==='qa-late-month-archive';
   return route.fulfill({json:{success:true,available:true,review_reference:mo?'qa-month-coordinate-review':'qa-coordinate-review',manifest_digest:mo?'qa-month-coordinate-digest':'qa-coordinate-digest',archive_reference:payload.p_archive_id,archive_digest:payload.p_source_digest,
    ...(mo&&monthlyImported?{previous_proposal_digest:'qa-imported-proposal',previous_choices:{accounts:{[cashKey]:{mode:'owner_document_candidate',amount:18.45,reference:'QA saved count'},[bankKey]:{mode:'defer_unverified'}}}}:{}),base_proposal_digest:'qa-draft',observed_at:'2027-01-01T06:04:00Z',opening_date:'2027-01-01',
    accounts:[{key:cashKey,branch_id:branch,label:'QA Cash',type:'cash',scope_valid:true,physical_amount_known:false,reporting_zero_candidate_available:false},{key:bankKey,branch_id:branch,label:'QA Bank',type:'bank',scope_valid:true,physical_amount_known:false,reporting_zero_candidate_available:false}],
    branch_summary:{[branch]:{treasury_accounts:2,gl_records:3,settlement_records:4,party_records:8,stock_records:17,open_work_records:1,scope_conflicts:0}},
    observation_class:'current_recorded_sources_after_cutoff',record_counts_not_balances:true,historically_certified:false,physical_holdings_assessed:false,whole_holdings_assessed:false,owner_confirmation_available:false,ready:false,receipt_created:false}});
  }
  if(path.endsWith('/rpc/get_fiscal_owner_saved_opening_import_preview'))return route.fulfill({json:{success:true,candidate_reference:'qa-saved-opening',review_reference:'qa-month-coordinate-review',manifest_digest:'qa-month-coordinate-digest',opening_date:'2027-01-01',count:1,import_only:true,owner_documents_verified:false,historically_certified:false,opening_applied:false,receipt_created:false,ready:false}});
  if(path.endsWith('/rpc/import_fiscal_owner_saved_opening_candidates')){savedCandidateImports.push(route.request().postDataJSON());monthlyImported=true;return route.fulfill({json:{success:true,import_reference:'qa-import',candidate_reference:'qa-saved-opening',review_reference:'qa-month-coordinate-review',manifest_digest:'qa-month-coordinate-digest',proposal_digest:'qa-imported-proposal',scope_reference:'qa-import-scope',submission_digest:'qa-import-evidence',imported_count:1,owner_documents_verified:false,historically_certified:false,opening_applied:false,receipt_created:false,ready:false}});}
  if(path.endsWith('/rpc/save_fiscal_late_coordinate_proposal')){
   coordinateProposals.push(route.request().postDataJSON());
   return route.fulfill({json:{success:true,proposal_digest:'qa-coordinate-proposal',submitted_at:'2027-01-01T06:05:00Z',opening_date:'2027-01-01',owner_document_candidates:1,explicit_reporting_zero_candidates:0,carry_recorded_candidates:1,deferred_unknown:0,known_obligations_preserved:true,supersedes_branch_proposal_detail:true,ready:false,historically_certified:false,whole_holdings_assessed:false,owner_confirmation_available:false,opening_applied:false,receipt_created:false}});
  }
  if(path.endsWith('/rpc/prepare_fiscal_late_observed_archive')){
   const payload=route.request().postDataJSON();lateArchiveRequests.push(payload);const monthly=payload.p_period_start==='2026-12-01';
   return route.fulfill({json:{success:true,archive_class:'late_observed_saved_closes',archive_reference:monthly?'qa-late-month-archive':'qa-late-archive',period_start:payload.p_period_start,through_date:'2026-12-31',observed_at:'2027-01-01T06:01:00Z',source_digest:monthly?'qa-late-month-digest':'qa-late-digest',summary:monthly?{branch_count:1,expected_days:31,recorded_consistent:20,saved_unverified:1,saved_conflicting:1,missing_saved_close:9,terminal_consistent_branches:1}:{branch_count:1,expected_days:365,recorded_consistent:100,saved_unverified:1,saved_conflicting:1,missing_saved_close:263,terminal_consistent_branches:1},ready:false,pre_cutoff_capture:false,historically_certified:false,archive_complete_certified:false,whole_holdings_assessed:false,owner_confirmation_available:false,opening_applied:false,receipt_created:false}});
  }
  if(path.endsWith('/rpc/preview_fiscal_owner_period_opening')){
   const payload=route.request().postDataJSON();planReads.push(payload);
   return route.fulfill({json:{success:true,requested_period_start:payload.p_period_start,selected_start_bound:true,historical_range_certified:false,ready:false,through_date:'2026-12-31',source_digest:'qa-bound-digest',proposal_digest:'qa-checked-proposal',coverage_available:true,coverage_current_certified:false,coverage_observed_at:'2027-01-01T03:05:00Z',coverage_summary:{branch_count:1,coordinate_count:9,saved_missing_dates:0,saved_duplicate_dates:0,saved_invalid_dates:1,treasury_coordinates_without_selected_proof:2,party_documents_without_selected_proof:3,current_lots_without_selected_proof:4},owner_confirmation_available:false,opening_applied:false,receipt_created:false,proposals:{[branch]:{
    cash:{historical_amount:null,whole_category_assessed:false,known_evidence_protected:true,known_evidence_preserved:true,owner_observation_verified:false,proposal:payload.p_choices?.[branch]?.cash??null,applied:false},
    bank:{historical_amount:null,whole_category_assessed:false,known_evidence_protected:false,proposal:payload.p_choices?.[branch]?.bank??null,applied:false},
    stock:{historical_amount:null,whole_category_assessed:false,known_evidence_protected:true,proposal:null,applied:false}
   }}}});
  }
  if(path.endsWith('/rpc/get_accessible_treasury_accounts'))return route.fulfill({json:[]});
  if(receiptMode&&(path.endsWith('/sale_items')||path.endsWith('/rpc/get_raw_consumption_cost_breakdown')))frozenEnrichment.push(path);
  if(lateReceiptMode&&path.endsWith('/rpc/get_day_closing_report')){
   const p=route.request().postDataJSON();lateDateReports.push(p);
   return route.fulfill({json:{success:true,branch_id:branch,branch_name:'QA owner branch',business_date:p.p_day,daily_close_status:'closed',snapshot:true,
    fiscal_period_side:'old',fiscal_source:'immutable_late_archive_original',historically_certified:false,window_start:p.p_day+'T08:00:00Z',window_end:'2026-12-31T01:00:00Z',
    gross_sales:155,discounts:0,taxes:0,returns:0,net_sales:155,expenses:3,cash_purchases:2,net_after_expenses:152,
    net_after_expenses_and_cash_purchases:150,cash_sales:105,cash_expenses:3,cash_after_outflows:100,invoice_count:2,shift_count:2,
    payment_methods:[{method:'cash',invoice_count:1,sales_total:105},{method:'card',invoice_count:1,sales_total:50}],
    sales_details:[{sale_id:'qa-late-original-sale',status:'completed'}]}});
  }
  if(path.endsWith('/rpc/get_branch_treasury_final_close_report'))return route.fulfill({json:{
   success:true,branch_id:branch,branch_name:'QA owner branch',business_date:'2026-12-31',daily_close_status:'closed',snapshot:true,
   fiscal_period_side:'old',fiscal_source:'immutable_receipt_pin',window_start:'2026-12-31T08:00:00Z',window_end:'2027-01-01T01:00:00Z',
   gross_sales:30005,discounts:0,taxes:0,returns:0,net_sales:30005,expenses:3,cash_purchases:2,net_after_expenses:30002,
   net_after_expenses_and_cash_purchases:30000,cash_sales:10005,cash_expenses:3,cash_after_outflows:10000,invoice_count:2,shift_count:2,
   payment_methods:[{method:'cash',invoice_count:1,sales_total:10005},{method:'card',invoice_count:1,sales_total:20000}],
   sales_details:[{sale_id:'qa-sale',status:'completed'}]
  }});
  if(path.endsWith('/chart_of_accounts'))return one({id:'00000000-0000-0000-0000-000000000094',code:'1000',name:'Cash',name_en:'Cash',account_type:'asset',branch_id:branch,is_active:true});
  if(path.endsWith('/rpc/get_general_ledger'))return route.fulfill({json:{success:false,error:'FISCAL_PERIOD_FINANCIAL_ARCHIVE_REQUIRED'}});
  if(path.endsWith('/rpc/get_inventory_item_statement'))return route.fulfill({status:400,json:{message:'FISCAL_PERIOD_FINANCIAL_ARCHIVE_REQUIRED'}});
  if(path.endsWith('/rpc/get_fiscal_recorded_financial_archive')){
   const p=route.request().postDataJSON();archiveReads.push(p);
   if(p.p_mode==='inventory')return route.fulfill({json:{success:true,branch_id:branch,period_side:'new',mode:'inventory',period_start:p.p_from,period_end:p.p_to,archive_available:false,complete:false,known_old_quantity:null,known_old_value:null,known_new_quantity:null,known_new_value:null,recorded_terminal_stock:{success:true,receipt_bound:true,branch_id:branch,item_kind:'raw',item_id:p.p_item_id,warehouse_id:p.p_warehouse_id,terminal_date:'2026-12-31',opening_date:'2027-01-01',observed_at:'2027-01-01T03:00:00Z',terminal_quantity:5,terminal_recorded_value:25,recorded_currency:'EGP',new_movement_quantity_as_observed:-2,quantity_as_observed:3,current_balance:false,physical_count_verified:false,complete:false},recorded_raw_count_movement:{success:true,recorded_count_available:true,recorded_count_documents:1,recorded_quantity_delta:-2,recorded_approved_movement_value:-14,approved_price_basis:true,opening_assessed:false,full_balance:false}}});
   return route.fulfill({json:{success:true,branch_id:branch,period_side:'old',mode:'ledger',period_start:p.p_from,period_end:p.p_to,
    archive_available:true,complete:false,posting_dates_only:true,date_conflicts:0,rows:[{entry_date:'2026-12-31',entry_number:'QA-ARCHIVED',account_code:'1000',account_name:'Cash',debit:20,credit:0}]}});
  }
  if(path.endsWith('/rpc/fiscal_legacy_report_scope_guard'))return receiptMode?route.fulfill({status:400,json:{message:'FISCAL_PERIOD_OPERATIONAL_REPORT_REQUIRED'}}):route.fulfill({json:true});
  if(path.endsWith('/rpc/get_operational_report_page'))return route.fulfill({status:400,json:{message:'FISCAL_PERIOD_OPERATIONAL_REPORT_REQUIRED'}});
  if(path.endsWith('/rpc/get_day_closing_range_report')){
   const p=route.request().postDataJSON();savedSalesReads.push(p);
   return route.fulfill({json:{branch_id:branch,from_date:p.p_from_date,to_date:p.p_to_date,rows:[{business_date:'2026-12-31',snapshot:true,gross_sales:30005,discounts:0,taxes:0,returns:0,net_sales:30005,invoice_count:2}]}});
  }
  if(path.endsWith('/rpc/get_ar_aging'))return route.fulfill({json:{success:false,error:'FISCAL_PERIOD_OBLIGATION_REPORT_REQUIRED'}});
  if(path.endsWith('/rpc/get_fiscal_obligation_report')){
   const p=route.request().postDataJSON();obligationReads.push(p);
   return route.fulfill({json:{success:true,receipt_exists:true,branch_id:branch,through_date:'2026-12-31',next_start:'2027-01-01',period_side:'old',as_of:p.p_as_of,coverage_bound:true,complete:false,accounts:{ar:{candidate_records:9,candidate_records_without_selected_proof:8,selected_documents:1,known_selected_documents:1,known_selected_old_due:15,verified_new_documents:null,known_selected_new_movement:null,known_selected_new_due:null,full_ending_due:null,whole_scope_certified:false}}}});
  }
  if(path.endsWith('/rpc/get_fiscal_period_treasury_report')){
   const p=route.request().postDataJSON();periodReads.push(p);if(lateReceiptMode)return route.fulfill({json:{success:true,branch_id:branch,through_date:'2027-01-31',next_start:'2027-02-01',selected_period_start:'2026-01-01',selected_period_end:'2026-12-31',receipt_class:'late_observed_incomplete',period_side:'old',period_start:p.p_from,period_end:p.p_to,rows:[{kind:'close',daily_close_id:'qa-original-late',business_date:'2026-12-30',cash:100,card:50,bank:null,source_status:'recorded_consistent',fiscal_source:'immutable_late_archive_original'},{kind:'missing_close',daily_close_id:null,business_date:'2026-12-31',cash:null,card:null,bank:null,source_status:'missing',fiscal_source:'immutable_late_archive_original'}],reporting_ending:null,physical_balance_verified:false,historically_certified:false}});const older=p.p_to==='2026-12-31';
   return route.fulfill({json:{success:true,branch_id:branch,through_date:'2026-12-31',next_start:'2027-01-01',period_side:older?'old':'new',period_start:p.p_from,period_end:p.p_to,
    rows:[{kind:'close',daily_close_id:older?'qa-old':'qa-new',business_date:p.p_to,cash:older?10000:25,card:older?20000:4,bank:older?null:0}],
    reporting_ending:older?null:{cash:125,card:4,bank:60},physical_balance_verified:false,historically_certified:false}});
  }
  if(path.endsWith('/rpc/get_branch_treasury_final_closes')){
   if(receiptMode)return route.fulfill({json:{success:false,error:'FISCAL_PERIOD_EXPLICIT_RANGE_REQUIRED',branch_id:branch,through_date:lateReceiptMode?'2027-01-31':'2026-12-31',next_start:lateReceiptMode?'2027-02-01':'2027-01-01'}});
   consulted.push(route.request().postDataJSON());return route.fulfill({json:{success:true,branch_id:branch,rows:[
    {kind:'close',daily_close_id:'qa-only-close',business_date:'2026-12-31',cash_after_outflows:100.55,card:70.12}
   ]}});
  }
  if(path.includes('/rpc/'))return route.fulfill({json:{success:true}});
  if(method!=='GET'&&method!=='HEAD')mutations.push(path);
  return route.fulfill({json:[],headers:{'content-range':'0-0/0'}});
 });
 await page.goto('/#/login');
 await page.locator('#login-username').fill('qa-owner');await page.locator('#login-pin').fill('1234');await page.locator('form button[type="submit"]').click();
 await expect(page).toHaveURL(/#\/dashboard$/);
 await page.evaluate(()=>{window.location.hash='/reports/month_review';});
 const scope=page.getByTestId('annual-close-preview');
 await scope.getByRole('button',{name:/Period close \(review\)|إغلاق الفترة \(مراجعة\)/}).click();
 await scope.getByRole('textbox',{name:/^(Year|السنة)$/}).fill('2026');
 await expect(scope.getByTestId('prospective-configured-cutoff')).toContainText('2027-01-01 03:00:00');
 expect(consulted).toHaveLength(0);
 const choice=scope.getByLabel(/Branch cash choice|نقدي الفرع اختيار/);
 await choice.selectOption('default_zero_unverified');
 await expect(scope.getByTestId('prospective-opening-draft')).toContainText(/Conditional on evidence assessment|مشروط بتقييم الإثبات/);
 await scope.getByLabel(/Branch cash reason|نقدي الفرع سبب/).fill('QA unsaved policy');
 await expect(scope.getByLabel(/Supplier payables choice|مديونيات الموردين اختيار/)).toHaveCount(0);
 await expect(scope.getByTestId('prospective-preserved-obligations')).toBeVisible();
 await scope.getByRole('button',{name:/Read available saved closes|عرض القفلات المحفوظة المتاحة/}).click();
 await expect.poll(()=>consulted.length).toBe(1);
 expect(consulted[0]).toEqual({p_branch_id:branch,p_limit:365});
 await expect(scope).toContainText('100.55');
 await expect(scope.getByRole('button',{name:/Confirm close \(unavailable\)|اعتماد الإغلاق \(غير متاح\)/})).toBeDisabled();
 const bound=scope.getByTestId('bound-owner-opening-review');
 await expect(bound).toHaveCount(1);
 await bound.getByRole('button',{name:'Prepare available sources'}).click();
 await expect(bound.getByTestId('fiscal-source-plan-progress')).toContainText('Source scan complete; not all holdings verified.');
 expect(sourcePlanReads).toHaveLength(2);expect(sourcePlanReads[0].p_request_id).toBe(sourcePlanReads[1].p_request_id);
 expect(sourcePlanReads[0]).toMatchObject({p_branch_id:branch,p_period_start:'2026-01-01',p_through_date:'2026-12-31',p_limit:20});
 await bound.getByRole('button',{name:'Review opening plan'}).click();
 await expect(bound).toContainText('Selected sources bound; complete holdings not verified.');
 await expect(scope.getByTestId('prospective-opening-draft')).toHaveCount(0);
 const coverage=bound.getByTestId('whole-scope-coverage-review');
 await expect(coverage).toContainText('Stored observation only; does not certify complete holdings or closure');
 await expect(coverage).toContainText('Conflicting closing days');
 await expect(coverage).toContainText('Missing saved closing days');
 await bound.getByLabel('Cash plan choice').selectOption('owner_cash_count_candidate');
 await bound.getByLabel('Cash amount').fill('0');
 await bound.getByLabel('Cash plan reason').fill('QA counted before first movement');
 await bound.getByLabel('Bank plan choice').selectOption('default_zero_unverified');
 await bound.getByLabel('Bank plan reason').fill('QA pending only');
 await bound.getByRole('button',{name:'Check choices against source'}).click();
 await expect(bound).toContainText('Choices checked; nothing saved and no opening applied.');
 expect(planReads).toEqual([
  {p_branch_id:branch,p_period_start:'2026-01-01',p_through_date:'2026-12-31',p_expected_digest:null,p_choices:{}},
  {p_branch_id:branch,p_period_start:'2026-01-01',p_through_date:'2026-12-31',p_expected_digest:'qa-bound-digest',p_choices:{[branch]:{cash:{mode:'owner_cash_count_candidate',reason:'QA counted before first movement',amount:0,opening_date:'2027-01-01'},bank:{mode:'default_zero_unverified',reason:'QA pending only',amount:0}}}}
 ]);
 await expect(scope.getByRole('button',{name:/Confirm close \(unavailable\)|اعتماد الإغلاق \(غير متاح\)/})).toBeDisabled();
 expect(mutations).toEqual([]);
 await bound.getByRole('button',{name:'Save review only'}).click();
 await expect(bound.getByTestId('fiscal-selected-owner-review-saved')).toContainText('Review saved only; no opening approved and no period sealed.');
 expect(selectedReviewSaves).toEqual([{p_branch_id:branch,p_period_start:'2026-01-01',p_through_date:'2026-12-31',p_expected_source_digest:'qa-bound-digest',p_expected_proposal_digest:'qa-checked-proposal',p_request_id:expect.any(String),p_choices:{[branch]:{cash:{mode:'owner_cash_count_candidate',reason:'QA counted before first movement',amount:0,opening_date:'2027-01-01'},bank:{mode:'default_zero_unverified',reason:'QA pending only',amount:0}}}}]);
 await bound.getByRole('button',{name:'Review opening plan'}).click();
 await expect(bound.getByTestId('fiscal-selected-owner-review-saved')).toContainText('Review saved only');
 await expect(bound.getByLabel('Cash plan choice')).toHaveValue('owner_cash_count_candidate');
 await expect(bound.getByLabel('Cash amount')).toHaveValue('0');
 expect(selectedReviewReads).toHaveLength(2);
 await expect(scope.getByRole('button',{name:/Confirm close \(unavailable\)|اعتماد الإغلاق \(غير متاح\)/})).toBeDisabled();
 const holdings=bound.getByTestId('owner-holdings-evidence-draft');
 await holdings.getByRole('button',{name:'Prepare documentary evidence checklist'}).click();
 await expect(holdings.getByTestId('holdings-evidence-scope')).toContainText('Observed scope 3');
 await holdings.getByLabel('QA Warehouse document status').selectOption('document_candidate');
 await holdings.getByLabel('QA Warehouse document date').fill('2026-12-31');
 await holdings.getByLabel('QA Warehouse document reference').fill('QA actual count document reference');
 await holdings.getByLabel('QA Customer document status').selectOption('unavailable');
 await holdings.getByLabel('QA Cash document status').selectOption('document_candidate');
 await holdings.getByLabel('QA Cash document date').fill('2026-12-31');
 await holdings.getByLabel('QA Cash document reference').fill('QA actual cash count document');
 await holdings.getByLabel('QA Cash document amount').fill('0');
 await holdings.getByLabel('QA Cash document currency').fill('EGP');
 await holdings.getByRole('button',{name:'Save evidence candidates only'}).click();
 await expect(holdings.getByTestId('holdings-candidates-saved')).toContainText('Holdings are not verified and no period was sealed.');
 await holdings.getByTestId('owner-atomic-readiness-check').click();
 const dry=holdings.getByTestId('owner-atomic-readiness-result');
 await expect(dry).toContainText('Closure is not ready yet');
 await expect(dry).toContainText('Sources matching the current scope: 3 / 3');
 await expect(dry).toContainText('No balance or period was changed.');

 expect(evidencePrepares[0]).toMatchObject({p_branch_id:branch,p_source_class:'selected_period_review',p_review_id:'qa-selected-review',p_source_digest:'qa-bound-digest'});
 expect(evidenceSaves[0]).toMatchObject({p_entries:{[evidenceKeys.warehouse]:{mode:'document_candidate',document_date:'2026-12-31',reference:'QA actual count document reference'},[evidenceKeys.customer]:{mode:'unavailable'},[evidenceKeys.treasury]:{mode:'document_candidate',document_date:'2026-12-31',reference:'QA actual cash count document',document_amount:'0',document_currency:'EGP'}}});
 await holdings.getByLabel('Document type').selectOption('warehouse');
 await expect(holdings.getByTestId('holdings-evidence-row')).toHaveCount(1);
 await expect(holdings.getByLabel('QA Warehouse document reference')).toHaveValue('QA actual count document reference');
 await holdings.getByLabel('Document type').selectOption('treasury');
 await expect(holdings.getByLabel('QA Cash document amount')).toHaveValue('0');
 await expect(holdings.getByLabel('QA Cash document currency')).toHaveValue('EGP');
 lateMode=true;
 await bound.getByRole('button',{name:'Capture source before cutoff'}).click();
 await expect(bound).toContainText('Could not capture the source before cutoff; the period was not sealed.');
 expect(captureRequests).toEqual([{p_branch_id:branch,p_period_start:'2026-01-01',p_through_date:'2026-12-31',p_request_id:expect.any(String)}]);
 await bound.getByRole('button',{name:'Prepare available sources'}).click();
 await expect(bound).toContainText('No source capture is available from before the period cutoff');
 await bound.getByRole('button',{name:'Save original closings observed now'}).click();
 const lateArchive=bound.getByTestId('fiscal-late-observed-archive');
 await expect(lateArchive).toContainText('Observed after the period cutoff; not historical certification or a seal.');
 await expect(lateArchive).toContainText('100 / 365');
 await expect(lateArchive).toContainText('Missing: 263');
 await expect(lateArchive).toContainText('No zero balances were assumed');
 expect(lateArchiveRequests).toEqual([{p_branch_id:branch,p_period_start:'2026-01-01',p_through_date:'2026-12-31',p_request_id:expect.any(String)}]);
 const lateDraft=bound.getByTestId('late-owner-opening-draft');
 await lateDraft.getByRole('button',{name:'Review opening proposals from archive'}).click();
 await expect(lateDraft).toContainText('These are not physical treasury balances.');
 await expect(lateDraft).toContainText('125.00');
 await lateDraft.getByLabel('Cash late opening choice').selectOption('owner_document_candidate');
 await lateDraft.getByLabel('Cash proposed amount').fill('0');
 await lateDraft.getByLabel('Cash document reference or reason').fill('QA counted opening document');
 await lateDraft.getByLabel('Bank late opening choice').selectOption('carry_known');
 await lateDraft.getByRole('button',{name:'Save opening proposal only'}).click();
 await expect(lateDraft.getByTestId('late-owner-proposal-saved')).toContainText('no opening was approved and no period was sealed');
 expect(lateBasisRequests).toEqual([{p_branch_id:branch,p_archive_id:'qa-late-archive',p_source_digest:'qa-late-digest'}]);
 expect(lateProposalRequests).toEqual([{p_branch_id:branch,p_archive_id:'qa-late-archive',p_source_digest:'qa-late-digest',p_request_id:expect.any(String),p_choices:{[branch]:{cash:{mode:'owner_document_candidate',amount:0,opening_date:'2027-01-01',reference:'QA counted opening document'},bank:{mode:'carry_known'},card:{mode:'defer_unverified'}}}}]);
 await expect(scope.getByRole('button',{name:/Confirm close \(unavailable\)|اعتماد الإغلاق \(غير متاح\)/})).toBeDisabled();
 expect(mutations).toEqual([]);
 const coord=lateDraft.getByTestId('late-owner-coordinate-draft');
 await coord.getByRole('button',{name:'Inspect current accounts and obligations'}).click();
 await expect(coord).toContainText('These are record counts, not balances or amounts.');
 await expect(coord.getByRole('button',{name:'Save account review only'})).toBeDisabled();
 await coord.getByLabel('QA Cash account decision').selectOption('owner_document_candidate');
 await coord.getByLabel('QA Cash proposed amount').fill('0');
 await coord.getByLabel('QA Cash document reference or reason').fill('QA owner account opening');
 await coord.getByLabel('QA Bank account decision').selectOption('carry_recorded');
 await coord.getByRole('checkbox',{name:'Preserve all recorded debts, stock, settlements and open work unchanged'}).check();
 await coord.getByRole('button',{name:'Save account review only'}).click();
 await expect(coord.getByTestId('late-coordinate-proposal-saved')).toContainText('No opening was approved and no period was sealed.');
 const lateHoldings=coord.getByTestId('owner-holdings-evidence-draft');
 await lateHoldings.getByRole('button',{name:'Prepare documentary evidence checklist'}).click();
 await expect(lateHoldings.getByTestId('holdings-evidence-scope')).toContainText('Observed scope 3');
 const offlineRoster=lateHoldings.getByTestId('owner-offline-drain-barrier');
 await offlineRoster.getByRole('button',{name:'Prepare device roster'}).click();await expect(offlineRoster).toContainText('Registered devices: 2');
 await offlineRoster.getByRole('button',{name:'Refresh device review'}).click();await expect(offlineRoster).toContainText('Awaiting review: 1');await expect(offlineRoster).toContainText('The period cannot be sealed from this review alone.');
 const program=lateHoldings.getByTestId('owner-program-balance-review');
 await program.getByRole('button',{name:'Match recorded balances'}).click();
 await expect(program.getByTestId('owner-program-balance-summary')).toContainText('Matched quantities');
 const stockReview=program.getByTestId('owner-program-stock-review');
 await stockReview.getByRole('button',{name:'View recorded stock details'}).click();
 await expect(stockReview.getByRole('row').filter({hasText:'QA archived material'})).toContainText('QA archived warehouse');
 await expect(stockReview.getByRole('row').filter({hasText:'QA archived material'}).getByRole('cell').nth(3)).toHaveText('—');
 await expect(stockReview).toContainText('Missing values are not zero');
 await expect(lateHoldings.getByTestId('program-coordinate-status').filter({hasText:'Matched stock candidate'})).toBeVisible();
 await expect(lateHoldings.getByLabel('QA Warehouse document status')).toHaveCount(0);
 expect(programPrepares).toEqual([{p_branch_id:branch,p_scope_id:'qa-holdings-late',p_scope_digest:'d'.repeat(32),p_request_id:expect.any(String)}]);
 await lateHoldings.getByLabel('Document type').selectOption('customer');
 await expect(lateHoldings.getByTestId('holdings-evidence-row')).toHaveCount(1);
 await lateHoldings.getByLabel('QA Customer document status').selectOption('unavailable');
 await lateHoldings.getByRole('button',{name:'Save evidence candidates only'}).click();
 await expect(lateHoldings.getByTestId('holdings-candidates-saved')).toContainText('Holdings are not verified and no period was sealed.');
 await lateHoldings.getByTestId('owner-atomic-readiness-check').click();
 await expect(lateHoldings.getByTestId('owner-atomic-readiness-result')).toContainText('Closure is not ready yet');
 await lateHoldings.getByTestId('owner-materialize-reporting-openings').click();
 const opening=lateHoldings.getByTestId('owner-reporting-opening-plan');
 await expect(opening).toContainText('Prepared reporting openings only, not approved');
 await expect(opening).toContainText('0.00 EGP');
 await expect(opening).toContainText('No operational balance, debt or stock changed. Final close is unavailable.');
 const finalReview=opening.getByTestId('owner-final-review-binding');
 await finalReview.getByRole('button',{name:'Review sources and documents before binding'}).click();
 await expect(finalReview).toContainText('Documented none unsettled');
 await expect(finalReview).toContainText('Whole-scope original source coverage');
 await expect(finalReview.getByTestId('owner-whole-recorded-source-status')).toContainText('Recorded sources incomplete');
 await expect(finalReview.getByTestId('owner-whole-recorded-source-status')).toContainText('Recorded movements need source proof');
 const saveBinding=finalReview.getByRole('button',{name:'Save review binding only'});
 await expect(saveBinding).toBeDisabled();await finalReview.getByRole('checkbox').check();await saveBinding.click();
 await expect(finalReview.getByRole('status')).toContainText('Review bound; no historical period or balance was approved.');
 expect(finalBindings).toEqual([{p_branch_id:branch,p_plan_id:'qa-opening-plan',p_plan_digest:'f'.repeat(32),p_preview_digest:'b'.repeat(32),p_request_id:expect.any(String),p_reviewed:true}]);


 expect(evidencePrepares[1]).toMatchObject({p_branch_id:branch,p_source_class:'late_coordinate_review',p_review_id:'qa-coordinate-review',p_source_digest:'qa-coordinate-digest'});
 expect(evidenceSaves[1]).toMatchObject({p_entries:{[evidenceKeys.customer]:{mode:'unavailable'}}});
 expect(coordinateCaptures).toEqual([{p_branch_id:branch,p_archive_id:'qa-late-archive',p_source_digest:'qa-late-digest',p_request_id:expect.any(String)}]);
 expect(coordinateProposals).toEqual([{p_branch_id:branch,p_archive_id:'qa-late-archive',p_source_digest:'qa-late-digest',p_review_id:'qa-coordinate-review',p_manifest_digest:'qa-coordinate-digest',p_request_id:expect.any(String),p_choices:{accounts:{[cashKey]:{mode:'owner_document_candidate',amount:0,opening_date:'2027-01-01',reference:'QA owner account opening'},[bankKey]:{mode:'carry_recorded'}},branches:{[branch]:{gl:'preserve_known',settlements:'preserve_known',parties:'preserve_known',stock:'preserve_known',open_work:'preserve_known'}}}}]);
 // December month and year share the same end date, not the same period.
 await scope.getByLabel('Period type').selectOption('month');
 await scope.getByLabel('Month',{exact:true}).fill('2026-12');
 await expect(scope.getByTestId('late-owner-opening-draft')).toHaveCount(0);
 const monthlyBound=scope.getByTestId('bound-owner-opening-review');
 await monthlyBound.getByRole('button',{name:'Prepare available sources'}).click();
 await monthlyBound.getByRole('button',{name:'Save original closings observed now'}).click();
 await expect(monthlyBound.getByTestId('fiscal-late-observed-archive')).toContainText('20 / 31');
 expect(lateArchiveRequests[lateArchiveRequests.length-1]).toEqual({p_branch_id:branch,p_period_start:'2026-12-01',p_through_date:'2026-12-31',p_request_id:expect.any(String)});
 const monthlyLate=monthlyBound.getByTestId('late-owner-opening-draft');
 await monthlyLate.getByRole('button',{name:'Review opening proposals from archive'}).click();
 const monthlyCoord=monthlyLate.getByTestId('late-owner-coordinate-draft');
 await monthlyCoord.getByRole('button',{name:'Inspect current accounts and obligations'}).click();
 const importPanel=monthlyCoord.getByTestId('saved-opening-candidate-import');
 await importPanel.getByRole('button',{name:'Inspect saved opening proposal'}).click();
 await expect(importPanel).toContainText('Saved owner choices: 1');
 await expect(importPanel.getByRole('button',{name:'Link saved proposals without approval'})).toBeDisabled();
 await monthlyCoord.getByRole('checkbox',{name:'Preserve all recorded debts, stock, settlements and open work unchanged'}).check();
 await importPanel.getByRole('button',{name:'Link saved proposals without approval'}).click();
 await expect(monthlyCoord.getByTestId('saved-opening-candidate-imported')).toContainText('without re-entry, approval or sealing');
 await expect(monthlyCoord.getByLabel('QA Cash proposed amount')).toHaveValue('18.45');
 expect(savedCandidateImports).toEqual([{p_branch_id:branch,p_archive_id:'qa-late-month-archive',p_source_digest:'qa-late-month-digest',p_review_id:'qa-month-coordinate-review',p_manifest_digest:'qa-month-coordinate-digest',p_candidate_id:'qa-saved-opening',p_request_id:expect.any(String)}]);
 receiptMode=true;
 await page.evaluate(()=>{window.location.hash='/treasury';});
 const period=page.getByTestId('fiscal-treasury-period-review');
 await expect(period).toBeVisible();
 await period.getByRole('button',{name:'Read period statement'}).click();
 await expect(period).toContainText('Original saved closings');
 await expect(period).toContainText('10,000.00');
 await expect(period.getByTestId('fiscal-reporting-ending')).toHaveCount(0);
 await period.getByRole('button',{name:'Report',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as unknown as {__frozenPrinted?:string}).__frozenPrinted??'')).toContain('Product detail is not recorded in the original close');
 await expect.poll(()=>page.evaluate(()=>(window as unknown as {__frozenPrinted?:string}).__frozenPrinted??'')).toContain('Raw-material cost detail is not recorded in the original close');
 expect(frozenEnrichment).toEqual([]);
 await period.getByRole('button',{name:'First new day'}).click();
 await period.getByRole('button',{name:'Read period statement'}).click();
 await expect(period).toContainText('New-period movements only');
 await expect(period.getByTestId('fiscal-reporting-ending')).toContainText('125.00');
 await expect(period).not.toContainText('10,000.00');
 expect(periodReads).toEqual([{p_branch_id:branch,p_from:'2026-12-31',p_to:'2026-12-31'},{p_branch_id:branch,p_from:'2027-01-01',p_to:'2027-01-01'}]);
 await page.evaluate(()=>{window.location.hash='/reports?view=ar_aging&section=financial&from=2026-12-31&to=2026-12-31';});
 await page.getByTestId('financial-run-report').click();
 const obligations=page.getByTestId('fiscal-obligation-review');
 await expect(obligations).toContainText('15.00');
 await expect(obligations).toContainText('Not fully verified');
 await expect(obligations).toContainText('not the full outstanding balance');
 expect(obligationReads).toEqual([{p_branch_id:branch,p_as_of:'2026-12-31',p_side:'ar'}]);
 await page.evaluate(()=>{window.location.hash='/reports?section=financial&view=ledger&from=2026-12-31&to=2026-12-31';});
 await page.getByTestId('financial-run-report').click();
 const ledger=page.getByTestId('fiscal-recorded-financial-archive');
 await expect(ledger).toContainText('QA-ARCHIVED');
 await expect(ledger).toContainText('20.00');
 await expect(ledger).toContainText('not certified');
 expect(archiveReads).toHaveLength(1);
 await page.evaluate(()=>{window.location.hash='/reports?section=financial&view=inventory_movement&from=2027-01-01&to=2027-01-01';});
 const reportFilters=page.getByRole('button',{name:'Filters',exact:true});
 await expect(reportFilters).toBeVisible();
 if(await reportFilters.getAttribute('aria-expanded')!=='true') await reportFilters.click();
 await page.getByLabel('Item type',{exact:true}).selectOption('raw_material');
 await expect(page.getByLabel('Item',{exact:true})).toHaveValue(rawId);
 await page.getByLabel('Warehouse',{exact:true}).selectOption(warehouseId);
 await page.getByTestId('financial-run-report').click();
 const rawCount=page.getByTestId('fiscal-recorded-raw-count-movement');
 await expect(rawCount).toContainText('Recorded raw count movements at last approved price');
 await expect(rawCount).toContainText('14.00');
 await expect(rawCount).toContainText('movement value is not the full stock quantity or ending valuation');
 const terminalStock=page.getByTestId('fiscal-recorded-terminal-stock');
 await expect(terminalStock).toContainText('Terminal stock from recorded source');
 await expect(terminalStock).toContainText('25.00');
 await expect(terminalStock).toContainText('2026-12-31');
 await expect(terminalStock).toContainText('2027-01-01');
 await expect(terminalStock).toContainText('not physical count or today’s balance');
 expect(archiveReads[1]).toMatchObject({p_branch_id:branch,p_mode:'inventory',p_item_type:'raw_material',p_item_id:rawId,p_warehouse_id:warehouseId,p_from:'2027-01-01',p_to:'2027-01-01'});
 await page.evaluate(()=>{window.location.hash='/reports?type=sales&from=2026-12-31&to=2026-12-31';});
 await page.getByTestId('run-report-button').click();
 const sales=page.getByTestId('fiscal-saved-sales-report');
 await expect(sales).toContainText('30,005.00');
 await expect(sales).toContainText('not reconstructed invoice detail');
 expect(savedSalesReads).toEqual([{p_branch_id:branch,p_from_date:'2026-12-31',p_to_date:'2026-12-31'}]);
 await page.evaluate(()=>{window.location.hash='/reports?type=sales_by_station&from=2026-12-31&to=2026-12-31';});
 await page.getByTestId('run-report-button').click();
 await expect(page.getByText(/Mixed periods and unsaved detail cannot be reconstructed/)).toBeVisible();
 expect(frozenEnrichment).toEqual([]);
 expect(mutations).toEqual([]);
 // A late older period under a newer boundary uses the original archived
 // day by date, never a current row or recomputed product/raw detail.
 lateReceiptMode=true;
 await page.evaluate(()=>{window.location.hash='/treasury';});
 const archivedPeriod=page.getByTestId('fiscal-treasury-period-review');
 await expect(archivedPeriod).toBeVisible();
 await expect(archivedPeriod.getByLabel('From')).toHaveValue('2027-01-31');
 await archivedPeriod.getByLabel('From').fill('2026-12-30');
 await archivedPeriod.getByLabel('To').fill('2026-12-31');
 await archivedPeriod.getByRole('button',{name:'Read period statement'}).click();
 await expect(archivedPeriod).toContainText('Recorded period');
 await expect(archivedPeriod).toContainText('2026-01-01 – 2026-12-31');
 await expect(archivedPeriod).toContainText('No saved close');
 await expect(archivedPeriod.getByRole('button',{name:'Report',exact:true})).toHaveCount(1);
 await archivedPeriod.getByRole('button',{name:'Report',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as unknown as {__frozenPrinted?:string}).__frozenPrinted??'')).toContain('Original saved close, observed later and not historically certified');
 await expect.poll(()=>page.evaluate(()=>(window as unknown as {__frozenPrinted?:string}).__frozenPrinted??'')).toContain('Product detail is not recorded in the original close');
 expect(lateDateReports).toEqual([{p_branch_id:branch,p_day:'2026-12-30'}]);
 expect(frozenEnrichment).toEqual([]);
 expect(mutations).toEqual([]);
 // Actual purchase form enters two distinct complete ready product lines.
 // Receipt admission refuses before consuming a serial; only the exact
 // enabled synthetic batch route is used when the readiness mock permits it.
 batchMode=true;
 await page.evaluate(()=>{window.location.hash='/purchases';});
 await expect(page.getByTestId('purchases-table-panel')).toBeVisible();
 await page.getByRole('button',{name:'Add',exact:true}).click();
 await expect(page.getByLabel('Product 1',{exact:true})).toBeVisible();
 await page.getByLabel('Product 1',{exact:true}).selectOption(batchProducts[0]);
 await page.getByLabel('Quantity 1',{exact:true}).fill('2');
 await page.getByLabel('Cost 1',{exact:true}).fill('10');
 await page.getByRole('dialog').getByRole('button',{name:'Add',exact:true}).click();
 await page.getByLabel('Product 2',{exact:true}).selectOption(batchProducts[1]);
 await page.getByLabel('Quantity 2',{exact:true}).fill('3');
 await page.getByLabel('Cost 2',{exact:true}).fill('7');
 await page.getByLabel(/Payment Method/i).selectOption('credit');
 await page.getByRole('button',{name:'Save',exact:true}).click();
 await expect.poll(()=>batchAdmissions.length).toBe(1);
 await expect(page.getByText('The new period requires a purchase with supported source and units. This operation is not available without verification.')).toBeVisible();
 expect(batchSerials).toEqual([]);expect(batchWrites).toEqual([]);expect(legacyBatchWrites).toEqual([]);
 batchReady=true;
 await page.getByRole('button',{name:'Save',exact:true}).click();
 await expect.poll(()=>batchWrites.length).toBe(1);
 expect(batchAdmissions).toHaveLength(2);expect(batchSerials).toEqual([{p_type:'purchase'}]);
 expect(batchWrites[0]).toMatchObject({p_branch_id:branch,p_business_date:'2027-02-01',p_supplier_id:batchSupplier,p_warehouse_id:warehouseId,p_treasury_id:null,p_invoice_number:'QA-BATCH-101',p_payment_method:'credit',
 p_items:[{product_id:batchProducts[0],unit_id:batchUnits[0],quantity:2,unit_cost:10},{product_id:batchProducts[1],unit_id:batchUnits[1],quantity:3,unit_cost:7}]});
 expect(legacyBatchWrites).toEqual([]);
 await expect(page.getByRole('dialog')).toHaveCount(0);
 await page.getByRole('button',{name:'Add',exact:true}).click();
 await page.getByLabel('Line type 1',{exact:true}).selectOption('raw');
 await page.getByLabel('Raw material 1',{exact:true}).selectOption(rawId);
 await page.getByLabel('Quantity 1',{exact:true}).fill('2');
 await page.getByLabel('Cost 1',{exact:true}).fill('10');
 await page.getByRole('dialog').getByRole('button',{name:'Add',exact:true}).click();
 await page.getByLabel('Line type 2',{exact:true}).selectOption('raw');
 await page.getByLabel('Raw material 2',{exact:true}).selectOption(batchRawSecond);
 await page.getByLabel('Quantity 2',{exact:true}).fill('3');
 await page.getByLabel('Cost 2',{exact:true}).fill('8');
 await page.getByLabel(/Payment Method/i).selectOption('credit');
 await page.getByRole('button',{name:'Save',exact:true}).click();
 await expect.poll(()=>rawBatchWrites.length).toBe(1);
 expect(rawBatchAdmissions).toHaveLength(1);expect(batchSerials).toHaveLength(2);
 expect(rawBatchWrites[0]).toMatchObject({p_branch_id:branch,p_business_date:'2027-02-01',p_supplier_id:batchSupplier,p_warehouse_id:warehouseId,p_treasury_id:null,p_invoice_number:'QA-BATCH-102',p_payment_method:'credit',
 p_items:[{raw_material_id:rawId,unit_id:batchRawUnit,quantity:2,unit_cost:10},{raw_material_id:batchRawSecond,unit_id:batchRawUnit,quantity:3,unit_cost:8}]});
 expect(legacyBatchWrites).toEqual([]);
 await expect(page.getByRole('dialog')).toHaveCount(0);
 await page.getByRole('button',{name:'Add',exact:true}).click();
 await page.getByLabel('Product 1',{exact:true}).selectOption(batchProducts[0]);
 await page.getByLabel('Quantity 1',{exact:true}).fill('2');
 await page.getByLabel('Cost 1',{exact:true}).fill('6');
 await page.getByRole('dialog').getByRole('button',{name:'Add',exact:true}).click();
 await page.getByLabel('Line type 2',{exact:true}).selectOption('raw');
 await page.getByLabel('Raw material 2',{exact:true}).selectOption(rawId);
 await page.getByLabel('Quantity 2',{exact:true}).fill('3');
 await page.getByLabel('Cost 2',{exact:true}).fill('10');
 await page.getByLabel(/Payment Method/i).selectOption('credit');
 await page.getByRole('button',{name:'Save',exact:true}).click();
 await expect.poll(()=>mixedAdmissions.length).toBe(1);
 await expect(page.getByText('The new period requires a purchase with supported source and units. This operation is not available without verification.')).toBeVisible();
 expect(batchSerials).toHaveLength(2);expect(mixedWrites).toEqual([]);
 mixedReady=true;
 await page.getByRole('button',{name:'Save',exact:true}).click();
 await expect.poll(()=>mixedWrites.length).toBe(1);
 expect(mixedAdmissions).toHaveLength(2);expect(batchSerials).toHaveLength(3);
 expect(mixedWrites[0]).toMatchObject({p_branch_id:branch,p_business_date:'2027-02-01',p_supplier_id:batchSupplier,p_warehouse_id:warehouseId,p_treasury_id:null,p_invoice_number:'QA-BATCH-103',p_payment_method:'credit',
 p_items:[{product_id:batchProducts[0],unit_id:batchUnits[0],quantity:2,unit_cost:6},{raw_material_id:rawId,unit_id:batchRawUnit,quantity:3,unit_cost:10}]});
 expect(legacyBatchWrites).toEqual([]);
});
