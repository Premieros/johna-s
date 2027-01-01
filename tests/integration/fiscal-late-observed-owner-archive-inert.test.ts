import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
type CoordAccount={key:string;type:string;scope_valid:boolean;reporting_zero_candidate_available:boolean};
type CoordReview={review_reference:string;manifest_digest:string;accounts:CoordAccount[];branch_summary:Record<string,{treasury_accounts:number;party_records:number;stock_records:number}>};
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('actual authenticated late-observed original close archive',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='';
 beforeAll(async()=>{db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  await db.query("INSERT INTO public.branch_settings(branch_id,currency) VALUES($1,'EGP') ON CONFLICT(branch_id) DO UPDATE SET currency='EGP'",[ids.branchA]);
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer','shifts.report.shift','shifts.day_close','customers.view','suppliers.view','inventory.view','raw_materials.view','inventory.ledger.view','warehouses.view','reports.costing','pos.view','pos.kds_view','shifts.view','waste.view','approvals.review','purchases.view','purchases.requests','purchases.rfq','purchases.receiving','production.manage'])]);
 });
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('copies all observed original rows and uncovered dates, never creates a pre-cutoff capture or opening',async()=>{
  if(!available)return;
  const start='2020-12-29',end='2020-12-31';
  async function saved(day:string,closed:string,ws:string,we:string){
   return (await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot)
    VALUES($1,$2,'closed',$3,$3,jsonb_build_object('success',true,'business_day_mode','fixed_time','window_start',$4::text,'window_end',$5::text,'cash_after_outflows',0,'cash_sales',0,'cash_expenses',0,'cash_purchases',0,'payment_methods','[]'::jsonb)) RETURNING id`,[ids.branchA,day,closed,ws,we])).rows[0].id;
  }
  const first=await saved(start,'2020-12-30T01:01:00+02:00','2020-12-29T07:00:00+02:00','2020-12-30T01:00:00+02:00');
  const last=await saved(end,'2020-12-31T23:00:00+02:00','2020-12-31T07:00:00+02:00','2021-01-01T01:00:00+02:00');
  const original=(await db.query("SELECT id,md5(to_jsonb(c)::text) digest,to_jsonb(c) row FROM public.daily_closes c WHERE id=ANY($1::uuid[]) ORDER BY business_date",[ [first,last] ])).rows;
  const request=randomUUID();const call='SELECT public.prepare_fiscal_late_observed_archive($1,$2,$3,$4) r';
  const args=[ids.branchA,start,end,request];
  const unauthorized=await runAs(db,ids.users.cashier_b,call,args);
  expect(unauthorized.rows[0]?.r).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  const admin=await runAs(db,ids.users.super_admin,call,args);
  expect(admin.rows[0]?.r).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  const result=await runAsPersist(db,ids.users.owner,call,args);const archive=result.rows[0]?.r as {archive_reference:string;source_digest:string};
  expect(result.error).toBeUndefined();
  expect(archive,JSON.stringify(archive)).toMatchObject({success:true,archive_class:'late_observed_saved_closes',ready:false,pre_cutoff_capture:false,
   historically_certified:false,archive_complete_certified:false,whole_holdings_assessed:false,owner_confirmation_available:false,opening_applied:false,receipt_created:false,
   period_start:start,through_date:end,summary:{branch_count:1,expected_days:3,recorded_consistent:1,saved_unverified:0,saved_conflicting:1,missing_saved_close:1,terminal_consistent_branches:0}});
  expect(archive.archive_reference).toBeTruthy();expect(archive.source_digest).toMatch(/^[0-9a-f]{32}$/);
  expect(archive).not.toHaveProperty('original_row');expect(archive).not.toHaveProperty('sources');expect(JSON.stringify(archive)).not.toContain(first);expect(JSON.stringify(archive)).not.toContain(last);
  const pins=(await db.query("SELECT business_date::text business_date,source_status,source_id,source_digest,original_row FROM private.fiscal_late_observed_close WHERE archive_id=$1 ORDER BY business_date",[archive.archive_reference])).rows;
  expect(pins).toEqual([
   {business_date:start,source_status:'recorded_consistent',source_id:first,source_digest:original[0].digest,original_row:original[0].row},
   {business_date:'2020-12-30',source_status:'missing',source_id:null,source_digest:null,original_row:null},
   {business_date:end,source_status:'saved_conflicting',source_id:last,source_digest:original[1].digest,original_row:original[1].row}
  ]);
  expect((await runAs(db,ids.users.owner,call,args)).rows[0]?.r).toEqual(archive);
  expect((await runAs(db,ids.users.owner,call,[ids.branchA,'2020-12-30',end,request])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_REQUEST_CONFLICT'});
  expect((await runAs(db,ids.users.owner,call,[ids.branchB,start,end,request])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_OWNER_REQUIRED'});
  const basisCall='SELECT public.get_fiscal_late_opening_basis($1,$2,$3) r';
  const basisArgs=[ids.branchA,archive.archive_reference,archive.source_digest];
  const basis=(await runAs(db,ids.users.owner,basisCall,basisArgs)).rows[0]?.r;
  expect(basis).toMatchObject({success:true,opening_date:'2021-01-01',ready:false,whole_holdings_assessed:false,owner_confirmation_available:false,opening_applied:false,receipt_created:false,
   branches:{[ids.branchA]:{expected_days:3,consistent_days:1,missing_days:1,unresolved_days:1,terminal_status:'saved_conflicting',recorded_terminal_cash_net:null,recorded_terminal_card_sales:null,historical_holdings_assessed:false,operational_obligations_protected:true}}});
  expect((await runAs(db,ids.users.cashier_b,basisCall,basisArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_LATE_ARCHIVE_SOURCE_UNKNOWN'});
  const saveCall='SELECT public.save_fiscal_late_opening_proposal($1,$2,$3,$4,$5::jsonb) r',proposalRequest=randomUUID();
  const choices={[ids.branchA]:{cash:{mode:'owner_document_candidate',amount:0,opening_date:'2021-01-01',reference:'QA original counted opening document'},bank:{mode:'carry_known'},card:{mode:'defer_unverified'}}};
  const saveArgs=[...basisArgs,proposalRequest,JSON.stringify(choices)];
  const proposal=(await runAsPersist(db,ids.users.owner,saveCall,saveArgs)).rows[0]?.r as {proposal_digest:string};
  expect(proposal,JSON.stringify(proposal)).toMatchObject({success:true,document_candidates:1,deferred_unknown:1,preserve_known:1,explicit_reporting_zero_candidates:0,operational_obligations_protected:true,
   owner_document_candidates_verified:false,ready:false,historically_certified:false,whole_holdings_assessed:false,owner_confirmation_available:false,opening_applied:false,receipt_created:false});
  expect((await runAs(db,ids.users.owner,saveCall,saveArgs)).rows[0]?.r).toEqual(proposal);
  expect((await runAs(db,ids.users.owner,basisCall,basisArgs)).rows[0]?.r).toMatchObject({previous_choices:choices});
  // The actual owner review now binds all current canonical coordinates and
  // source groups to the immutable late archive, not to claimed cutoff amounts.
  const readCoords='SELECT public.get_fiscal_late_coordinate_review($1,$2,$3) r';
  const captureCoords='SELECT public.capture_fiscal_late_coordinate_review($1,$2,$3,$4) r';
  const saveCoords='SELECT public.save_fiscal_late_coordinate_proposal($1,$2,$3,$4,$5,$6,$7::jsonb) r';
  expect((await runAs(db,ids.users.owner,readCoords,basisArgs)).rows[0]?.r).toMatchObject({success:true,available:false,ready:false});
  expect((await runAs(db,ids.users.super_admin,captureCoords,[...basisArgs,randomUUID()])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_LATE_COORDINATE_ACCESS_REQUIRED'});
  const coordReq=randomUUID();
  const coordinateResult=await runAsPersist(db,ids.users.owner,captureCoords,[...basisArgs,coordReq]);
  expect(coordinateResult.error).toBeUndefined();const review=coordinateResult.rows[0]?.r as CoordReview;
  expect(review,JSON.stringify(review)).toMatchObject({success:true,available:true,archive_reference:archive.archive_reference,archive_digest:archive.source_digest,
   base_proposal_digest:proposal.proposal_digest,opening_date:'2021-01-01',observation_class:'current_recorded_sources_after_cutoff',record_counts_not_balances:true,
   historically_certified:false,physical_holdings_assessed:false,whole_holdings_assessed:false,owner_confirmation_available:false,ready:false,receipt_created:false,replay:false});
  expect(review.accounts.length).toBeGreaterThanOrEqual(2);
  expect(review.branch_summary[ids.branchA].treasury_accounts).toBe(review.accounts.length);
  expect(review.branch_summary[ids.branchA].party_records).toBeGreaterThanOrEqual(2);
  expect(review.branch_summary[ids.branchA].stock_records).toBeGreaterThan(0);
  expect(review.branch_summary[ids.branchB]).toBeUndefined();
  expect(review).not.toHaveProperty('manifest');expect(review).not.toHaveProperty('registry_revisions');
  expect(JSON.stringify(review)).not.toContain(ids.custA);expect(JSON.stringify(review)).not.toContain(ids.custB);expect(JSON.stringify(review)).not.toContain(ids.treasuryBankA);
  expect((await runAs(db,ids.users.owner,readCoords,basisArgs)).rows[0]?.r).toMatchObject({review_reference:review.review_reference,manifest_digest:review.manifest_digest});
  expect((await runAs(db,ids.users.owner,captureCoords,[...basisArgs,coordReq])).rows[0]?.r).toMatchObject({review_reference:review.review_reference,manifest_digest:review.manifest_digest,replay:true});
  expect((await runAs(db,ids.users.cashier_b,readCoords,basisArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_LATE_COORDINATE_ACCESS_REQUIRED'});
  const scopeRow=(await db.query('SELECT manifest,summary FROM private.fiscal_late_coordinate_review WHERE id=$1',[review.review_reference])).rows[0];
  expect(scopeRow.manifest).toEqual(expect.arrayContaining([expect.objectContaining({group:'parties',kind:'customer',branch_id:ids.branchA,id:ids.custA})]));
  expect(JSON.stringify(scopeRow.manifest)).not.toContain(ids.custB);
  // Actual owner-held documentary preparation uses current exact late scope,
  // not an invented historical holding or reassigned debt.
  const prepareEvidence='SELECT public.prepare_fiscal_owner_holdings_evidence($1,$2,$3,$4,$5) r',readEvidence='SELECT public.get_fiscal_owner_holdings_evidence_page($1,$2,$3,$4,$5,$6,$7) r',
   saveEvidence='SELECT public.save_fiscal_owner_holdings_evidence($1,$2,$3,$4,$5::jsonb) r';
  const evidenceArgs=[ids.branchA,'late_coordinate_review',review.review_reference,review.manifest_digest,randomUUID()];
  expect((await runAs(db,ids.users.super_admin,prepareEvidence,evidenceArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_HOLDINGS_OWNER_REQUIRED'});
  expect((await runAs(db,ids.users.cashier_b,prepareEvidence,evidenceArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_HOLDINGS_OWNER_REQUIRED'});
  const evidence=(await runAsPersist(db,ids.users.owner,prepareEvidence,evidenceArgs)).rows[0]?.r as {scope_reference:string;scope_digest:string};
  expect(evidence,JSON.stringify(evidence)).toMatchObject({success:true,source_class:'late_coordinate_review',period_start:start,through_date:end,opening_date:'2021-01-01',branch_scope:[ids.branchA],
   record_counts_not_balances:true,known_obligations_preserved:true,owner_documents_verified:false,historically_certified:false,whole_holdings_assessed:false,ready:false,opening_applied:false,receipt_created:false});
  expect((await runAs(db,ids.users.owner,prepareEvidence,evidenceArgs)).rows[0]?.r).toMatchObject({scope_reference:evidence.scope_reference,scope_digest:evidence.scope_digest,replay:true});
  const evidencePageArgs=[ids.branchA,evidence.scope_reference,evidence.scope_digest,ids.branchA];
  type EvidencePage={rows:Array<{key:string;kind:string;scope_valid:boolean;record_count:number|null;candidate:unknown}>};
  const warehouses=(await runAs(db,ids.users.owner,readEvidence,[...evidencePageArgs,'warehouse',0,25])).rows[0]?.r as EvidencePage;
  const customers=(await runAs(db,ids.users.owner,readEvidence,[...evidencePageArgs,'customer',0,25])).rows[0]?.r as EvidencePage;
  expect(warehouses,JSON.stringify(warehouses)).toMatchObject({success:true,current_source_rechecked:false,rows:expect.arrayContaining([expect.objectContaining({kind:'warehouse',branch_id:ids.branchA,scope_valid:true,verified:false,candidate:null})])});
  expect(customers,JSON.stringify(customers)).toMatchObject({success:true,rows:expect.arrayContaining([expect.objectContaining({kind:'customer',branch_id:ids.branchA,scope_valid:true,verified:false,candidate:null})])});
  expect(JSON.stringify(warehouses)).not.toContain(ids.whA);expect(JSON.stringify(customers)).not.toContain(ids.custA);expect(JSON.stringify(customers)).not.toContain(ids.custB);
  expect((await runAs(db,ids.users.owner,readEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,ids.branchB,null,0,25])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_HOLDINGS_PAGE_INVALID'});
  const actualDocDate=(await db.query<{d:string}>("SELECT (statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date::text d")).rows[0].d;
  const warehouseKey=warehouses.rows.find(x=>x.scope_valid)!.key,customerKey=customers.rows.find(x=>x.scope_valid)!.key;
  const entries={[warehouseKey]:{mode:'document_candidate',document_date:actualDocDate,reference:'QA actual current warehouse record reference'},[customerKey]:{mode:'unavailable'}};
  const requestEvidence=randomUUID(),saveEvidenceArgs=[ids.branchA,evidence.scope_reference,evidence.scope_digest,requestEvidence,JSON.stringify(entries)];
  expect((await runAs(db,ids.users.owner,saveEvidence,[...saveEvidenceArgs.slice(0,3),randomUUID(),JSON.stringify({[warehouseKey]:{...entries[warehouseKey],document_date:'2020-12-29'}})])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_HOLDINGS_DOCUMENT_DATE_INVALID'});
  expect((await runAs(db,ids.users.owner,saveEvidence,[...saveEvidenceArgs.slice(0,3),randomUUID(),JSON.stringify({[customerKey]:{mode:'document_candidate',document_date:actualDocDate,reference:'QA invalid inferred balance',amount:0}})])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_HOLDINGS_CANDIDATE_INVALID'});
  const savedEvidence=(await runAsPersist(db,ids.users.owner,saveEvidence,saveEvidenceArgs)).rows[0]?.r;
  expect(savedEvidence,JSON.stringify(savedEvidence)).toMatchObject({success:true,saved_document_candidates:1,saved_unavailable:1,current_source_rechecked:true,known_obligations_preserved:true,owner_documents_verified:false,whole_holdings_assessed:false,opening_applied:false,receipt_created:false});
  expect((await runAs(db,ids.users.owner,saveEvidence,saveEvidenceArgs)).rows[0]?.r).toEqual(savedEvidence);
  expect((await runAs(db,ids.users.owner,readEvidence,[...evidencePageArgs,'warehouse',0,25])).rows[0]?.r).toMatchObject({success:true,document_candidate_count:1,unavailable_count:1,rows:expect.arrayContaining([expect.objectContaining({key:warehouseKey,candidate:{mode:'document_candidate',document_date:actualDocDate,reference:'QA actual current warehouse record reference',document_date_class:'later_document_candidate',verified:false}})])});
  expect((await runAs(db,ids.users.owner,readEvidence,[...evidencePageArgs,'customer',0,25])).rows[0]?.r).toMatchObject({success:true,rows:expect.arrayContaining([expect.objectContaining({key:customerKey,candidate:{mode:'unavailable',verified:false}})])});
  expect((await runAs(db,ids.users.owner,'SELECT coordinates FROM private.fiscal_owner_holdings_evidence_scope')).error).toMatch(/permission denied/);
  await db.query('SAVEPOINT stale_holdings_evidence');try{
   await db.query("UPDATE public.customers SET name='QA changed evidence scope' WHERE id=$1",[ids.custA]);
   expect((await runAs(db,ids.users.owner,saveEvidence,saveEvidenceArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_HOLDINGS_REVIEW_STALE'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT stale_holdings_evidence');await db.query('RELEASE SAVEPOINT stale_holdings_evidence');}
  await db.query('SAVEPOINT foreign_holdings_evidence');try{
   await db.query("UPDATE public.customers SET name='QA changed unrelated evidence scope' WHERE id=$1",[ids.custB]);
   expect((await runAs(db,ids.users.owner,saveEvidence,saveEvidenceArgs)).rows[0]?.r).toEqual(savedEvidence);
  }finally{await db.query('ROLLBACK TO SAVEPOINT foreign_holdings_evidence');await db.query('RELEASE SAVEPOINT foreign_holdings_evidence');}
  const branchCash=(await db.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_type='cash' AND scope='branch' AND is_active ORDER BY is_primary DESC,id LIMIT 1",[ids.branchA])).rows[0].id;
  const branchCashKey=(await db.query<{key:string}>("SELECT md5($1::text||':'||$2::text||':'||$3::text) key",[review.review_reference,ids.branchA,branchCash])).rows[0].key;
  const cash=review.accounts.find((a:{key:string;type:string;scope_valid:boolean})=>a.key===branchCashKey&&a.type==='cash'&&a.scope_valid);
  expect(cash).toBeTruthy();if(!cash)throw new Error('fixture cash account missing');expect(cash.reporting_zero_candidate_available).toBe(false);
  const preserve={gl:'preserve_known',settlements:'preserve_known',parties:'preserve_known',stock:'preserve_known',open_work:'preserve_known'};
  const accountChoices:Record<string,Record<string,unknown>>=Object.fromEntries(review.accounts.map((a:{key:string;scope_valid:boolean})=>[a.key,{mode:a.scope_valid?'carry_recorded':'defer_unverified'}]));
  accountChoices[cash.key]={mode:'owner_document_candidate',amount:0,opening_date:'2021-01-01',reference:'QA explicit account opening documentary candidate'};
  const packet={accounts:accountChoices,branches:{[ids.branchA]:preserve}},coordSaveReq=randomUUID();
  const coordArgs=[...basisArgs,review.review_reference,review.manifest_digest,coordSaveReq,JSON.stringify(packet)];
  const badPacket={...packet,branches:{[ids.branchA]:{...preserve,stock:'default_zero_unverified'}}};
  expect((await runAs(db,ids.users.owner,saveCoords,[...coordArgs.slice(0,6),JSON.stringify(badPacket)])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_LATE_KNOWN_OBLIGATIONS_MUST_BE_PRESERVED'});
  const badZero={...packet,accounts:{...accountChoices,[cash.key]:{mode:'default_zero_unverified',amount:0,reason:'QA no cutoff'}}};
  expect((await runAs(db,ids.users.owner,saveCoords,[...coordArgs.slice(0,6),JSON.stringify(badZero)])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_LATE_COORDINATE_DECISION_UNSUPPORTED'});
  await db.query('SAVEPOINT stale_late_coordinate');try{
   await db.query("UPDATE public.customers SET name='QA changed current own record' WHERE id=$1",[ids.custA]);
   expect((await runAs(db,ids.users.owner,saveCoords,coordArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_LATE_COORDINATE_SOURCE_CHANGED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT stale_late_coordinate');await db.query('RELEASE SAVEPOINT stale_late_coordinate');}
  await db.query('SAVEPOINT foreign_late_coordinate');try{
   await db.query("UPDATE public.customers SET name='QA changed unrelated current record' WHERE id=$1",[ids.custB]);
   const foreign=(await runAsPersist(db,ids.users.owner,captureCoords,[...basisArgs,randomUUID()])).rows[0]?.r;
   expect(foreign).toMatchObject({success:true,manifest_digest:review.manifest_digest});
  }finally{await db.query('ROLLBACK TO SAVEPOINT foreign_late_coordinate');await db.query('RELEASE SAVEPOINT foreign_late_coordinate');}
  const dryCall='SELECT public.prepare_fiscal_owner_atomic_dry_run($1,$2,$3,$4) r',dryRequest=randomUUID(),dryArgs=[ids.branchA,evidence.scope_reference,evidence.scope_digest,dryRequest];
  expect((await runAs(db,ids.users.owner,dryCall,dryArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_ATOMIC_COORDINATE_CHOICES_REQUIRED'});
  const coordSaved=(await runAsPersist(db,ids.users.owner,saveCoords,coordArgs)).rows[0]?.r;
  expect(coordSaved,JSON.stringify(coordSaved)).toMatchObject({success:true,owner_document_candidates:1,explicit_reporting_zero_candidates:0,known_obligations_preserved:true,
   supersedes_branch_proposal_detail:true,ready:false,historically_certified:false,whole_holdings_assessed:false,owner_confirmation_available:false,opening_applied:false,receipt_created:false});
  expect((await runAs(db,ids.users.owner,saveCoords,coordArgs)).rows[0]?.r).toEqual(coordSaved);
  const cashEvidenceKey=(await db.query<{key:string}>(`SELECT md5(s.id::text||':treasury:'||(x->>'branch_id')||':'||(x->>'id')) key
   FROM private.fiscal_owner_holdings_evidence_scope s CROSS JOIN LATERAL jsonb_array_elements(s.coordinates)x
   WHERE s.id=$1 AND x->>'kind'='treasury' AND md5($2::text||':'||(x->>'branch_id')||':'||(x->>'id'))=$3`,[evidence.scope_reference,review.review_reference,cash.key])).rows[0].key;
  const docChoice={mode:'document_candidate',document_date:'2021-01-01',reference:'QA explicit account opening documentary candidate',document_amount:'0',document_currency:'EGP'};
  expect((await runAsPersist(db,ids.users.owner,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,randomUUID(),JSON.stringify({[cashEvidenceKey]:docChoice})])).rows[0]?.r).toMatchObject({success:true,saved_document_candidates:1});
  expect((await runAs(db,ids.users.super_admin,dryCall,dryArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_HOLDINGS_SCOPE_UNKNOWN'});
  const dry=(await runAsPersist(db,ids.users.owner,dryCall,dryArgs)).rows[0]?.r as Record<string,unknown>;
  expect(dry,JSON.stringify(dry)).toMatchObject({success:true,source_class:'late_coordinate_review',pinned_consistent_days:1,unresolved_old_dates:2,owner_reporting_document_choices_bound:1,owner_reporting_zero_choices_bound:0,replay:false,
   known_obligations_preserved:true,owner_document_independently_verified:false,historical_amounts_verified:false,whole_holdings_assessed:false,
   registry_revision_scope_complete:false,writer_fence_complete:false,archive_complete:false,owner_confirmation_available:false,ready:false,opening_applied:false,receipt_created:false});
  expect((await runAs(db,ids.users.owner,dryCall,dryArgs)).rows[0]?.r).toEqual({...dry,replay:true});
  const materialize='SELECT public.prepare_fiscal_owner_reporting_openings($1,$2,$3,$4) r',openingRequest=randomUUID(),materializeArgs=[ids.branchA,dry.dry_run_reference,dry.dry_run_digest,openingRequest];
  const opening=(await runAsPersist(db,ids.users.owner,materialize,materializeArgs)).rows[0]?.r as Record<string,unknown>;
  expect(opening,JSON.stringify(opening)).toMatchObject({success:true,line_count:1,reporting_openings_materialized:true,historical_amounts_verified:false,operational_balance_changed:false,known_obligations_preserved:true,ready:false,opening_applied:false,receipt_created:false,replay:false,
   rows:[expect.objectContaining({branch_id:ids.branchA,account_type:'cash',currency:'EGP',amount:0,source_mode:'owner_document_reporting_opening'})]});
  expect((await runAs(db,ids.users.owner,materialize,materializeArgs)).rows[0]?.r).toEqual({...opening,replay:true});
  expect((await runAs(db,ids.users.super_admin,materialize,materializeArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_HOLDINGS_SCOPE_UNKNOWN'});
  expect((await runAs(db,ids.users.owner,'SELECT * FROM private.fiscal_owner_reporting_opening_plan_line')).error).toMatch(/permission denied/);
  const finalSql='SELECT private.fiscal_confirm_late_owner_reporting_plan($1,$2,$3,$4) r',finalArgs=[ids.branchA,opening.plan_reference,opening.line_manifest_digest,randomUUID()];
  expect((await runAs(db,ids.users.owner,finalSql,finalArgs)).error).toMatch(/permission denied/);
  await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
  try{
   expect((await db.query(finalSql,finalArgs)).rows[0].r).toMatchObject({success:false,error:'FISCAL_FINAL_COMPREHENSIVE_EVIDENCE_REQUIRED',ready:false,receipt_created:false,opening_applied:false});
  }finally{await db.query('RESET app.user_id');}
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1",[org])).rows[0].n).toBe(0);

  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_owner_atomic_dry_run WHERE scope_id=$1",[evidence.scope_reference])).rows[0].n).toBe(1);
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1",[org])).rows[0].n).toBe(0);
  await db.query('SAVEPOINT stale_atomic_source');try{
   await db.query("UPDATE public.customers SET name='QA changed dry run source' WHERE id=$1",[ids.custA]);
   expect((await runAs(db,ids.users.owner,dryCall,dryArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_HOLDINGS_REVIEW_STALE'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT stale_atomic_source');await db.query('RELEASE SAVEPOINT stale_atomic_source');}
  await db.query('SAVEPOINT stale_atomic_evidence');try{
   expect((await runAsPersist(db,ids.users.owner,saveEvidence,[ids.branchA,evidence.scope_reference,evidence.scope_digest,randomUUID(),JSON.stringify({[cashEvidenceKey]:{...docChoice,document_amount:'1'}})])).rows[0]?.r).toMatchObject({success:true});
   expect((await runAs(db,ids.users.owner,dryCall,dryArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_ATOMIC_DRY_RUN_STALE'});
   expect((await runAs(db,ids.users.owner,materialize,materializeArgs)).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_OPENING_DRY_RUN_STALE'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT stale_atomic_evidence');await db.query('RELEASE SAVEPOINT stale_atomic_evidence');}
  expect((await runAs(db,ids.users.owner,"SELECT coordinate_acceptances FROM private.fiscal_owner_atomic_dry_run")).error).toMatch(/permission denied/);

  expect((await runAs(db,ids.users.owner,'SELECT manifest FROM private.fiscal_late_coordinate_review')).error).toMatch(/permission denied/);
  expect((await db.query('SELECT count(*)::int n FROM private.fiscal_late_coordinate_proposal WHERE review_id=$1',[review.review_reference])).rows[0].n).toBe(1);
  const unauthorizedChoices={[ids.branchA]:{...choices[ids.branchA],stock:{mode:'default_zero_unverified',amount:0}}};
  expect((await runAs(db,ids.users.owner,saveCall,[...basisArgs,randomUUID(),JSON.stringify(unauthorizedChoices)])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_LATE_OPENING_SCOPE_INVALID'});
  const zeroChoices={[ids.branchA]:{...choices[ids.branchA],cash:{mode:'default_zero_unverified',amount:0,reason:'QA missing source'}}};
  expect((await runAs(db,ids.users.owner,saveCall,[...basisArgs,randomUUID(),JSON.stringify(zeroChoices)])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_LATE_OPENING_DECISION_UNSUPPORTED'});
  const missingArchive=(await runAsPersist(db,ids.users.owner,call,[ids.branchA,start,'2020-12-30',randomUUID()])).rows[0]?.r as {archive_reference:string;source_digest:string};
  const missingProposal=(await runAsPersist(db,ids.users.owner,saveCall,[ids.branchA,missingArchive.archive_reference,missingArchive.source_digest,randomUUID(),JSON.stringify(zeroChoices)])).rows[0]?.r;
  expect(missingProposal).toMatchObject({success:true,explicit_reporting_zero_candidates:1,historically_certified:false,operational_obligations_protected:true,opening_applied:false,receipt_created:false});
  const missingArgs=[ids.branchA,missingArchive.archive_reference,missingArchive.source_digest];
  const missingCoordinate=(await runAsPersist(db,ids.users.owner,captureCoords,[...missingArgs,randomUUID()])).rows[0]?.r as CoordReview;
  expect(missingCoordinate,JSON.stringify(missingCoordinate)).toMatchObject({success:true,opening_date:'2020-12-31',physical_holdings_assessed:false});
  const missingBranchCashKey=(await db.query<{key:string}>("SELECT md5($1::text||':'||$2::text||':'||$3::text) key",[missingCoordinate.review_reference,ids.branchA,branchCash])).rows[0].key;
  const missingCash=missingCoordinate.accounts.find((x:{key:string;type:string;scope_valid:boolean})=>x.key===missingBranchCashKey&&x.type==='cash'&&x.scope_valid);
  if(!missingCash)throw new Error('fixture missing-terminal cash account missing');expect(missingCash.reporting_zero_candidate_available).toBe(true);
  const missingAccounts:Record<string,Record<string,unknown>>=Object.fromEntries(missingCoordinate.accounts.map((x:{key:string})=>[x.key,{mode:'defer_unverified'}]));
  missingAccounts[missingCash.key]={mode:'default_zero_unverified',amount:0,reason:'QA missing terminal, reporting only'};
  const explicitZero=(await runAsPersist(db,ids.users.owner,saveCoords,[...missingArgs,missingCoordinate.review_reference,missingCoordinate.manifest_digest,randomUUID(),JSON.stringify({accounts:missingAccounts,branches:{[ids.branchA]:preserve}})])).rows[0]?.r;
  expect(explicitZero,JSON.stringify(explicitZero)).toMatchObject({success:true,explicit_reporting_zero_candidates:1,known_obligations_preserved:true,opening_applied:false,receipt_created:false});
  const missingEvidence=(await runAsPersist(db,ids.users.owner,prepareEvidence,[ids.branchA,'late_coordinate_review',missingCoordinate.review_reference,missingCoordinate.manifest_digest,randomUUID()])).rows[0]?.r as {scope_reference:string;scope_digest:string};
  expect(missingEvidence).toMatchObject({success:true});
  const missingKey=(await db.query<{key:string}>(`SELECT md5(s.id::text||':treasury:'||(x->>'branch_id')||':'||(x->>'id')) key
   FROM private.fiscal_owner_holdings_evidence_scope s CROSS JOIN LATERAL jsonb_array_elements(s.coordinates)x
   WHERE s.id=$1 AND x->>'kind'='treasury' AND md5($2::text||':'||(x->>'branch_id')||':'||(x->>'id'))=$3`,[missingEvidence.scope_reference,missingCoordinate.review_reference,missingCash.key])).rows[0].key;
  expect((await runAsPersist(db,ids.users.owner,saveEvidence,[ids.branchA,missingEvidence.scope_reference,missingEvidence.scope_digest,randomUUID(),JSON.stringify({[missingKey]:{mode:'unavailable'}})])).rows[0]?.r).toMatchObject({success:true,saved_unavailable:1});
  const missingDry=(await runAsPersist(db,ids.users.owner,dryCall,[ids.branchA,missingEvidence.scope_reference,missingEvidence.scope_digest,randomUUID()])).rows[0]?.r as Record<string,unknown>;
  expect(missingDry).toMatchObject({success:true,owner_reporting_zero_choices_bound:1,historical_amounts_verified:false,known_obligations_preserved:true,ready:false,receipt_created:false});
  expect((await runAsPersist(db,ids.users.owner,materialize,[ids.branchA,missingDry.dry_run_reference,missingDry.dry_run_digest,randomUUID()])).rows[0]?.r).toMatchObject({success:true,line_count:1,known_obligations_preserved:true,ready:false,receipt_created:false,rows:[expect.objectContaining({amount:0,currency:'EGP',account_type:'cash',source_mode:'owner_missing_terminal_reporting_zero'})]});

  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_prospective_capture WHERE organization_id=$1",[org])).rows[0].n).toBe(0);
  expect((await db.query("SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1",[org])).rows[0].n).toBe(0);
  expect((await db.query("SELECT id,md5(to_jsonb(c)::text) digest,to_jsonb(c) row FROM public.daily_closes c WHERE id=ANY($1::uuid[]) ORDER BY business_date",[[first,last]])).rows).toEqual(original);
  expect((await runAs(db,ids.users.owner,'SELECT original_row FROM private.fiscal_late_observed_close')).error).toMatch(/permission denied/);
  await db.query('SAVEPOINT immutable_late_archive');try{
   await expect(db.query("UPDATE private.fiscal_late_observed_close SET original_row='{}' WHERE archive_id=$1 AND source_id=$2",[archive.archive_reference,first])).rejects.toThrow();
  }finally{await db.query('ROLLBACK TO SAVEPOINT immutable_late_archive');await db.query('RELEASE SAVEPOINT immutable_late_archive');}
  // Rollback-only structural receipt history. No owner seal is called.
  expect((await db.query('SELECT private.fiscal_late_receipt_ready($1) late,private.fiscal_multi_period_model_ready($1) multi',[org])).rows[0]).toEqual({late:false,multi:false});
  await db.query("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0) ON CONFLICT(branch_id) DO NOTHING",[ids.branchA,org,start]);
  const lateDecision=(await db.query('SELECT id,choices FROM private.fiscal_late_coordinate_proposal WHERE review_id=$1',[missingCoordinate.review_reference])).rows[0];
  const lateId=randomUUID(),lateThrough='2020-12-30',lateNext='2020-12-31';
  const lateBounds={[ids.branchA]:{confirmed_new_start:lateNext,late_archive_id:missingArchive.archive_reference,late_archive_digest:missingArchive.source_digest,terminal_status:'missing',terminal_source_id:null,terminal_source_digest:null}};
  const lateInsert="INSERT INTO private.fiscal_prospective_receipt(id,organization_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings,receipt_class,period_start,receipt_scope,late_archive_id,late_coordinate_review_id,late_coordinate_proposal_id,late_archive_digest,late_manifest_digest) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','late_observed_incomplete',$9,$10,$11,$12,$13,$14,$15)";
  const lateInsertArgs=[lateId,org,randomUUID(),ids.users.owner,lateThrough,{[ids.branchA]:0},lateBounds,lateDecision.choices,start,[ids.branchA],missingArchive.archive_reference,missingCoordinate.review_reference,lateDecision.id,missingArchive.source_digest,missingCoordinate.manifest_digest];
  async function refused(sql:string,args:unknown[],error:string){
   await db.query('SAVEPOINT period_history_refused');
   try{await expect(db.query(sql,args)).rejects.toThrow(error);}
   finally{await db.query('ROLLBACK TO SAVEPOINT period_history_refused');await db.query('RELEASE SAVEPOINT period_history_refused');}
  }
  await refused(lateInsert,lateInsertArgs,'FISCAL_LATE_RECEIPT_NOT_READY');
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_late_receipt_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  await db.query(lateInsert,lateInsertArgs);
  expect((await db.query('SELECT id,receipt_class,capture_id,period_start::text,through_date::text,reporting_openings FROM private.fiscal_prospective_receipt WHERE id=$1',[lateId])).rows[0]).toEqual({id:lateId,receipt_class:'late_observed_incomplete',capture_id:null,period_start:start,through_date:lateThrough,reporting_openings:{}});
  const treasuryPeriod='SELECT public.get_fiscal_period_treasury_report($1,$2,$3) r',dayReport='SELECT public.get_day_closing_report($1,$2) r';
  const oldLate=(await runAs(db,ids.users.owner,treasuryPeriod,[ids.branchA,start,lateThrough])).rows[0]?.r;
  expect(oldLate,JSON.stringify(oldLate)).toMatchObject({success:true,receipt_class:'late_observed_incomplete',through_date:lateThrough,selected_period_end:lateThrough,selected_period_start:start,
   period_side:'old',historically_certified:false,physical_balance_verified:false,reporting_ending:null,rows:[
    {kind:'close',daily_close_id:first,business_date:start,cash:0,card:null,bank:null,source_status:'recorded_consistent',fiscal_source:'immutable_late_archive_original'},
    {kind:'missing_close',daily_close_id:null,business_date:lateThrough,cash:null,card:null,bank:null,source_status:'missing',fiscal_source:'immutable_late_archive_original'}]});
  expect((await runAs(db,ids.users.owner,dayReport,[ids.branchA,start])).rows[0]?.r).toMatchObject({success:true,snapshot:true,fiscal_source:'immutable_late_archive_original',cash_after_outflows:0,historically_certified:false});
  expect((await runAs(db,ids.users.owner,dayReport,[ids.branchA,lateThrough])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_LATE_OLD_DAY_MISSING'});
  expect((await runAs(db,ids.users.owner,treasuryPeriod,[ids.branchA,lateNext,lateNext])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_LATE_NEW_OPENING_UNVERIFIED'});
  await db.query('SAVEPOINT mutate_current_close_not_archive');try{
   await db.query("UPDATE public.daily_closes SET report_snapshot=jsonb_set(report_snapshot,'{cash_after_outflows}','9999') WHERE id=$1",[first]);
   expect((await runAs(db,ids.users.owner,dayReport,[ids.branchA,start])).rows[0]?.r).toMatchObject({success:true,fiscal_source:'immutable_late_archive_original',cash_after_outflows:0});
  }finally{await db.query('ROLLBACK TO SAVEPOINT mutate_current_close_not_archive');await db.query('RELEASE SAVEPOINT mutate_current_close_not_archive');}
  await refused('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,ids.branchA,lateThrough],'FISCAL_PROSPECTIVE_PERIOD_FROZEN');
  await db.query('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,ids.branchA,lateNext]);
  // A following explicit period is separate from the late archive and
  // requires the exact predecessor and date adjacency. No receipt is replaced.
  const secondEnd='2021-01-31',secondNext='2021-02-01',secondId=randomUUID(),secondCapture=randomUUID();
  const secondClose=await saved(secondEnd,'2021-02-01T01:01:00+02:00','2021-01-31T07:00:00+02:00','2021-02-01T01:00:00+02:00');
  const secondDigest=(await db.query('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[secondClose])).rows[0].d;
  await db.query("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries,captured_at) VALUES($1,$2,$3,$4,$5,$6,$7,'2021-01-31T00:00:00Z')",[secondCapture,org,randomUUID(),ids.users.owner,secondEnd,{[ids.branchA]:0},{[ids.branchA]:{cutoff_at:'2021-02-01T01:00:00+02:00'}}]);
  const secondBounds={[ids.branchA]:{daily_close_id:secondClose,digest:secondDigest,window_end:'2021-02-01T01:00:00+02:00',confirmed_new_start:secondNext}};
  const secondInsert="INSERT INTO private.fiscal_prospective_receipt(id,organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings,period_start,receipt_scope,previous_receipt_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','{}',$9,$10,$11)";
  const secondArgs=[secondId,org,secondCapture,randomUUID(),ids.users.owner,secondEnd,{[ids.branchA]:0},secondBounds,lateNext,[ids.branchA],lateId];
  await refused(secondInsert,secondArgs,'FISCAL_MULTI_PERIOD_MODEL_NOT_READY');
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_multi_period_model_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$SELECT true$$");
  const gapArgs=[...secondArgs];gapArgs[8]='2021-01-01';await refused(secondInsert,gapArgs,'FISCAL_PERIOD_PREDECESSOR_OR_GAP');
  await db.query(secondInsert,secondArgs);
  expect((await db.query('SELECT id,receipt_class,period_start::text,through_date::text,previous_receipt_id FROM private.fiscal_prospective_receipt WHERE organization_id=$1 ORDER BY through_date',[org])).rows).toEqual([
   {id:lateId,receipt_class:'late_observed_incomplete',period_start:start,through_date:lateThrough,previous_receipt_id:null},
   {id:secondId,receipt_class:'pre_cutoff_prospective',period_start:lateNext,through_date:secondEnd,previous_receipt_id:lateId}]);
  expect((await db.query('SELECT id FROM private.fiscal_period_current_receipt($1)',[org])).rows[0].id).toBe(secondId);
  expect((await db.query('SELECT id FROM private.fiscal_receipt_for_branch_date($1,$2)',[ids.branchA,start])).rows[0].id).toBe(lateId);
  expect((await db.query('SELECT id FROM private.fiscal_receipt_for_branch_date($1,$2)',[ids.branchA,secondEnd])).rows[0].id).toBe(secondId);
  expect((await db.query('SELECT id FROM private.fiscal_receipt_for_branch_date($1,$2)',[ids.branchA,secondNext])).rows[0].id).toBe(secondId);
  expect((await db.query('SELECT id FROM private.fiscal_receipt_for_branch_date($1,$2)',[ids.branchA,'2020-12-28'])).rows[0].id).toBeNull();
  const priorPeriod=(await runAs(db,ids.users.owner,treasuryPeriod,[ids.branchA,start,lateThrough])).rows[0]?.r;
  expect(priorPeriod,JSON.stringify(priorPeriod)).toMatchObject({success:true,through_date:secondEnd,selected_period_end:lateThrough,receipt_class:'late_observed_incomplete',period_side:'old',
   rows:[{kind:'close',cash:0},{kind:'missing_close',cash:null}]});
  expect((await runAs(db,ids.users.owner,treasuryPeriod,[ids.branchA,lateThrough,lateNext])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_PERIOD_CROSS_CUTOFF'});
  expect((await runAs(db,ids.users.owner,dayReport,[ids.branchA,start])).rows[0]?.r).toMatchObject({success:true,fiscal_source:'immutable_late_archive_original',cash_after_outflows:0});
  expect((await runAs(db,ids.users.owner,dayReport,[ids.branchA,secondEnd])).rows[0]?.r).toMatchObject({success:true,fiscal_source:'immutable_receipt_pin',cash_after_outflows:0});
  expect((await runAs(db,ids.users.cashier_b,treasuryPeriod,[ids.branchA,start,lateThrough])).rows[0]?.r).toMatchObject({success:false,error:'FISCAL_TREASURY_ACCESS_REQUIRED'});
  await refused('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,ids.branchA,lateThrough],'FISCAL_PROSPECTIVE_PERIOD_FROZEN');
  await refused('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,ids.branchA,secondEnd],'FISCAL_PROSPECTIVE_PERIOD_FROZEN');
  await db.query('SELECT private.fiscal_assert_open_date($1,$2,$3)',[org,ids.branchA,secondNext]);
  // A following owner preparation must not be admitted by merely inserting
  // a structural receipt. This explicit synthetic registry boundary models
  // an actually committed predecessor only within the rolled-back fixture.
  const thirdEnd='2021-02-28',thirdPrepare='SELECT public.prepare_fiscal_late_observed_archive($1,$2,$3,$4) r';
  const thirdArgs=[ids.branchA,secondNext,thirdEnd,randomUUID()];
  expect((await db.query('SELECT private.fiscal_period_preparation_allowed($1,$2,$3,$4) allowed',[org,thirdEnd,[ids.branchA],secondNext])).rows[0].allowed).toBe(false);
  expect((await runAs(db,ids.users.owner,thirdPrepare,thirdArgs)).rows[0]?.r).toMatchObject({success:false});
  await db.query('SAVEPOINT explicit_committed_predecessor_fixture');try{
   await db.query('UPDATE private.fiscal_period_registry SET sealed_through=$2 WHERE branch_id=$1',[ids.branchA,secondEnd]);
   expect((await db.query('SELECT private.fiscal_period_preparation_allowed($1,$2,$3,$4) allowed',[org,thirdEnd,[ids.branchA],secondNext])).rows[0].allowed).toBe(true);
   expect((await db.query('SELECT private.fiscal_period_preparation_allowed($1,$2,$3,$4) allowed',[org,thirdEnd,[ids.branchA],lateNext])).rows[0].allowed).toBe(false);
   expect((await runAs(db,ids.users.owner,thirdPrepare,[ids.branchA,lateNext,thirdEnd,randomUUID()])).rows[0]?.r).toMatchObject({success:false});
   const third=(await runAsPersist(db,ids.users.owner,thirdPrepare,thirdArgs)).rows[0]?.r;
   expect(third,JSON.stringify(third)).toMatchObject({success:true,period_start:secondNext,through_date:thirdEnd,archive_class:'late_observed_saved_closes',pre_cutoff_capture:false,historically_certified:false,receipt_created:false,summary:{branch_count:1,expected_days:28,missing_saved_close:28}});
   expect((await runAs(db,ids.users.owner,dayReport,[ids.branchA,start])).rows[0]?.r).toMatchObject({success:true,fiscal_source:'immutable_late_archive_original',cash_after_outflows:0});
   expect((await db.query('SELECT count(*)::int n FROM private.fiscal_prospective_receipt WHERE organization_id=$1',[org])).rows[0].n).toBe(2);
  }finally{await db.query('ROLLBACK TO SAVEPOINT explicit_committed_predecessor_fixture');await db.query('RELEASE SAVEPOINT explicit_committed_predecessor_fixture');}
  await refused("UPDATE private.fiscal_prospective_receipt SET choices='{}' WHERE id=$1",[lateId],'FISCAL');
 });
});
