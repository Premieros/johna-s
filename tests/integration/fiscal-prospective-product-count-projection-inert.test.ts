import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl,openDb } from './db';
const dbUrl=getDbUrl();
const skip=!dbUrl||!['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname);
type Result={success:boolean;error?:string;detail?:string;stock_count_id?:string;journal_entry_id?:string;items_applied?:number;status?:string};
describe.skipIf(skip)('Jonas inactive prospective selected product count projection (rollback only)',()=>{
 let db:pg.Client;
 const org=randomUUID(),otherOrg=randomUUID(),branch=randomUUID(),otherBranch=randomUUID(),wh=randomUUID(),otherWh=randomUUID(),admin=randomUUID(),owner=randomUUID(),manager=randomUUID(),viewer=randomUUID(),otherManager=randomUUID(),product=randomUUID();
 const manageRole='qa_count_apply_'+randomUUID().slice(0,8),viewRole='qa_count_view_'+randomUUID().slice(0,8);
 const oldDate='2026-09-01',oldStamp='2026-09-01T09:30:00Z';
 let today:string;let receiptMode=false;
 const q=async<T=Record<string,unknown>>(sql:string,params:unknown[]=[]):Promise<T[]> => (await db.query(sql,params)).rows as T[];
 const asActor=async<T>(actor:string,run:()=>Promise<T>)=>{
  await q("SELECT set_config('app.user_id',$1,true)",[actor]);await db.query('SET LOCAL ROLE authenticated');
  try{return await run();}finally{await db.query('RESET ROLE').catch(()=>{});await db.query('RESET app.user_id').catch(()=>{});}
 };
 const action=async(name:'submit_stock_count'|'approve_stock_count'|'apply_stock_count',id:string,actor=admin)=>
  (await asActor(actor,()=>q<{r:Result}>(`SELECT public.${name}($1) r`,[id])))[0].r;
 async function approvedCount(quantity:number){
  if(receiptMode){
   const items=JSON.stringify([{product_id:product,counted_quantity:quantity}]),op=randomUUID();
   const create=()=>asActor(admin,()=>q<{r:Result}>("SELECT public.process_fiscal_count_document_action($1,'create',$2,$3,$4,NULL,'partial','synthetic current product count',$5::jsonb,NULL) r",[op,today,branch,wh,items]));
   const created=(await create())[0].r;expect(created,JSON.stringify(created)).toMatchObject({success:true,replay:false});
   const id=created.stock_count_id!;expect((await create())[0].r).toMatchObject({success:true,replay:true,stock_count_id:id});
   for(const operation of ['submit','approve']){
    const op=randomUUID();
    const run=()=>asActor(admin,()=>q<{r:Result}>("SELECT public.process_fiscal_count_document_action($1,$2,$3,NULL,NULL,$4,NULL,NULL,NULL,NULL) r",[op,operation,today,id]));
    const result=(await run())[0].r;expect(result,JSON.stringify(result)).toMatchObject({success:true,replay:false});
    expect((await run())[0].r).toMatchObject({success:true,replay:true});
   }
   return id;
  }
  const created=(await asActor(admin,()=>q<{r:Result}>("SELECT public.create_stock_count($1,$2,'partial','synthetic current product count',$3::jsonb) r",[branch,wh,JSON.stringify([{product_id:product,counted_quantity:quantity}])])))[0].r;
  expect(created.success).toBe(true);
  const id=created.stock_count_id!;expect(await action('submit_stock_count',id)).toMatchObject({success:true});
  expect(await action('approve_stock_count',id)).toMatchObject({success:true});return id;
 }
 const quantity=async()=>Number((await q<{n:string}>('SELECT quantity::text n FROM public.inventory WHERE product_id=$1 AND warehouse_id=$2',[product,wh]))[0].n);
 const revision=async()=>Number((await q<{n:string}>('SELECT evidence_revision::text n FROM private.fiscal_period_registry WHERE branch_id=$1',[branch]))[0].n);
 const state=async()=> (await q(`SELECT
 (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.stock_counts c WHERE branch_id=$1) counts,
 (SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY i.id)::text) FROM public.stock_count_items i JOIN public.stock_counts c ON c.id=i.stock_count_id WHERE c.branch_id=$1) items,
 (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY id)::text) FROM public.inventory_ledger l WHERE branch_id=$1) ledger,
 (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.inventory_batches b WHERE branch_id=$1) batches,
 (SELECT md5(jsonb_agg(to_jsonb(j) ORDER BY id)::text) FROM public.journal_entries j WHERE branch_id=$1) journals,
 (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$1) lines,
 (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.daily_closes c WHERE branch_id=$1) saved`,[branch]))[0];
 beforeAll(async()=>{
  db=openDb(dbUrl!);await db.connect();await db.query('BEGIN');await db.query("SET LOCAL TIME ZONE 'Africa/Cairo'");
  await db.query('ALTER TABLE public.users DISABLE TRIGGER trg_users_role_guard');
  await q("INSERT INTO public.organizations(id,name,slug) VALUES($1::uuid,'QA count org',$1::uuid::text),($2::uuid,'QA other org',$2::uuid::text)",[org,otherOrg]);
  await q("INSERT INTO public.branches(id,name,organization_id) VALUES($1,'QA count branch',$3),($2,'QA other branch',$4)",[branch,otherBranch,org,otherOrg]);
  await q("INSERT INTO public.warehouses(id,name,branch_id,is_active,is_default) VALUES($1,'QA WH',$3,true,true),($2,'QA other WH',$4,true,true)",[wh,otherWh,branch,otherBranch]);
  await q("INSERT INTO public.roles(role,name_ar,name_en,permissions,scope,is_active) VALUES($1,'QA Apply','QA Apply','[\"inventory.count.apply\"]'::jsonb,'branch',true),($2,'QA View','QA View','[\"inventory.view\"]'::jsonb,'branch',true)",[manageRole,viewRole]);
  await q("INSERT INTO public.users(id,email,full_name,role,branch_id,is_active) VALUES($1,$2,'QA admin','super_admin',$3,true),($4,$5,'QA manager',$6,$3,true),($7,$8,'QA viewer',$9,$3,true),($10,$11,'QA other',$6,$12,true)",[admin,admin+'@example.test',branch,manager,manager+'@example.test',manageRole,viewer,viewer+'@example.test',viewRole,otherManager,otherManager+'@example.test',otherBranch]);
  await q("INSERT INTO public.users(id,email,full_name,role,branch_id,is_active) VALUES($1,$2,'QA owner','owner',$3,true)",[owner,owner+'@example.test',branch]);
  await q("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role='owner'",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','inventory.view','inventory.ledger.view','warehouses.view','reports.costing'])]);
  await q("INSERT INTO public.organization_members(organization_id,user_id,membership_role,is_active) VALUES($1,$2,'owner',true),($1,$3,'owner',true)",[org,admin,owner]);
  await db.query('ALTER TABLE public.users ENABLE TRIGGER trg_users_role_guard');
  await q("INSERT INTO public.products(id,name,sku,barcode,sale_price,cost_price,branch_id,is_active) VALUES($1,'QA counted product',$2,$3,10,5,$4,true)",[product,'QA-P-'+randomUUID(),'QA-B-'+randomUUID(),branch]);
  await q("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) SELECT $1,'piece',1,10,5,true WHERE NOT EXISTS(SELECT 1 FROM public.product_units WHERE product_id=$1 AND is_base)",[product]);
  await q("INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$2,$3,5)",[product,wh,branch]);
  await q("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,source_type) VALUES($1,$2,$3,'QA-OPEN',5,5,'opening')",[product,wh,branch]);
  await q("UPDATE public.inventory_batches SET created_at=$2 WHERE product_id=$1 AND batch_number='QA-OPEN'",[product,oldStamp]);
  await q("SELECT public.ensure_chart_of_accounts($1)",[branch]);await q("SELECT public.seed_account_mappings($1)",[branch]);
  await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branch]);
  today=(await q<{d:string}>('SELECT private.current_fixed_business_date($1,now())::text d',[branch]))[0].d;
  await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$2::date::timestamp AT TIME ZONE 'Africa/Cairo') ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[branch,today]);
  await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)",[branch,org,oldDate,otherBranch,otherOrg]);
  expect((await q<{d:string}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[org,branch]))[0].d).toBe(today);
 });
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end().catch(()=>{});}});
 it('preserves inert ordinary apply, refuses old count, proves current one-time ledger/journal and rollback',async()=>{
  expect((await q<{ready:boolean}>('SELECT private.fiscal_product_count_apply_ready($1) ready',[org]))[0].ready).toBe(false);
  const old=await approvedCount(7);await q("UPDATE public.stock_counts SET created_at=$2,submitted_at=$2,approved_at=$2 WHERE id=$1",[old,oldStamp]);
  const before=await state();await db.query('SAVEPOINT old_baseline');
  try{expect(await action('apply_stock_count',old)).toMatchObject({success:true,items_applied:1});expect(await quantity()).toBe(7);}
  finally{await db.query('ROLLBACK TO SAVEPOINT old_baseline');await db.query('RELEASE SAVEPOINT old_baseline');}
  expect(await state()).toEqual(before);expect(await quantity()).toBe(5);
  // Isolated hard-false stage is made true only inside this rolled-back fixture.
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_stage_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  await db.query("CREATE OR REPLACE FUNCTION private.fiscal_product_count_apply_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT true $qa$");
  const request=randomUUID(),capture=randomUUID(),receipt=randomUUID();
  const through=(await q<{d:string}>('SELECT ($1::date-1)::text d',[today]))[0].d;
  const bounds=(await q<{start:Date;cutoff:Date}>("SELECT ($2::date::timestamp AT TIME ZONE 'Africa/Cairo') start,private.business_day_fixed_cutoff($1,$2) cutoff",[branch,through]))[0];
  const oldClose=(await q<{id:string}>("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4) RETURNING id",[branch,through,bounds.cutoff,{success:true,window_start:bounds.start,window_end:bounds.cutoff,cash_after_outflows:0}]))[0].id;
  const oldDigest=(await q<{d:string}>('SELECT md5(to_jsonb(c)::text) d FROM public.daily_closes c WHERE id=$1',[oldClose]))[0].d;
  const boundary={[branch]:{daily_close_id:oldClose,digest:oldDigest,window_start:bounds.start,window_end:bounds.cutoff,confirmed_new_start:today}};
  await q("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,org,request,owner,through,{[branch]:0},boundary]);
  await q("INSERT INTO private.fiscal_prospective_receipt(id,organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','{}')",[receipt,org,capture,request,owner,through,{[branch]:0},boundary]);
  receiptMode=true;
  async function proj(actor=owner,selectedBranch=branch,selectedWh=wh,selectedProduct=product){
   await q("SELECT set_config('app.user_id',$1,true)",[actor]);
   const value=(await q<{r:Record<string,unknown>}>('SELECT private.fiscal_prospective_product_count_projection($1,$2,$3,$4) r',[org,selectedBranch,selectedWh,selectedProduct]))[0].r;
   await q('RESET app.user_id');return value;
  }
  expect(await proj()).toMatchObject({success:false,error:'FISCAL_PRODUCT_OPENING_UNASSESSED'});
  expect(await proj(admin)).toMatchObject({success:false,error:'FISCAL_PRODUCT_REPORT_ACCESS_REQUIRED'});
  expect(await proj(manager)).toMatchObject({success:false,error:'FISCAL_PRODUCT_REPORT_ACCESS_REQUIRED'});
  expect(await proj(owner,otherBranch,otherWh)).toMatchObject({success:false,error:'FISCAL_PRODUCT_REPORT_ACCESS_REQUIRED'});
  expect(await proj(owner,branch,otherWh)).toMatchObject({success:false,error:'FISCAL_PRODUCT_REPORT_COORDINATE_UNVERIFIED'});
  await q(`INSERT INTO private.fiscal_prospective_product_opening_evidence(receipt_id,branch_id,warehouse_id,product_id,base_unit_id,old_lot_id,lot_at_cutoff,base_unit_at_cutoff)
  SELECT $1,b.branch_id,b.warehouse_id,b.product_id,u.id,b.id,to_jsonb(b),to_jsonb(u)
  FROM public.inventory_batches b JOIN public.product_units u ON u.product_id=b.product_id AND u.is_base
  WHERE b.branch_id=$2 AND b.warehouse_id=$3 AND b.product_id=$4 AND b.batch_number='QA-OPEN'`,[receipt,branch,wh,product]);
  const opening=await proj();
  expect(opening,JSON.stringify(opening)).toMatchObject({success:true,ready:false,historically_certified:false,selected_coordinate_only:true,new_opening_quantity:5,new_opening_value:25,new_count_increase:0,new_count_value:0,new_ending_quantity:5,new_ending_value:25,operational_current_quantity:5,old_observed_quantity:5,old_observed_value:25,old_boundary_digest:oldDigest});
  await db.query('SAVEPOINT immutable_opening');
  try{await expect(q("UPDATE private.fiscal_prospective_product_opening_evidence SET lot_at_cutoff='{}' WHERE receipt_id=$1",[receipt])).rejects.toThrow();}
  finally{await db.query('ROLLBACK TO SAVEPOINT immutable_opening');await db.query('RELEASE SAVEPOINT immutable_opening');}
  expect(await proj()).toEqual(opening);
  await db.query('SAVEPOINT workday_conflict');
  try{
   // The new direct settings fence refuses cutoff edits. A corrupted work-day state still must not be shown as valid.
   await q(`UPDATE public.business_day_state s SET business_date=$2,started_at=($2::date+(SELECT business_day_start FROM public.branch_settings WHERE branch_id=$1)) AT TIME ZONE 'Africa/Cairo' WHERE s.branch_id=$1`,[branch,through]);
   expect(await proj()).toMatchObject({success:false,error:'FISCAL_PRODUCT_REPORT_POSTING_DATE_CONFLICT'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT workday_conflict');await db.query('RELEASE SAVEPOINT workday_conflict');}
  expect(await proj()).toEqual(opening);
  const frozen=await state();
  expect(await action('apply_stock_count',old,viewer)).toMatchObject({success:false,error:'NOT_ALLOWED'});
  expect(await action('apply_stock_count',old,otherManager)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
  expect(await action('apply_stock_count',old,manager)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_COUNT_MEASUREMENT_DATE_UNKNOWN'});
  expect(await state()).toEqual(frozen);expect(await revision()).toBe(0);
  const current=await approvedCount(7);
  expect(await quantity()).toBe(5);
  await db.query('SAVEPOINT native_unbound_count');
  try{
   await db.query("CREATE OR REPLACE FUNCTION private.fiscal_product_count_apply_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa$ SELECT false $qa$");
   expect(await action('apply_stock_count',current,manager)).toMatchObject({success:false,error:'TRANSACTION_FAILED',detail:'FISCAL_UNBOUND_WRITER_AFTER_RECEIPT'});
   expect(await proj()).toEqual(opening);expect(await quantity()).toBe(5);expect(await revision()).toBe(3);
   // A malformed imported ledger row in this rollback-only fixture must
   // still fail the reader, even though the real writer now refuses it.
   await q("INSERT INTO public.inventory_ledger(branch_id,warehouse_id,product_id,batch_number,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,reference_id,reference_number,created_by) VALUES($1,$2,$3,'QA-UNBOUND',2,5,10,5,7,'adjustment','stock_count',$4,'QA-UNBOUND',$5)",[branch,wh,product,current,manager]);
   expect(await proj()).toMatchObject({success:false,error:'FISCAL_PRODUCT_REPORT_COUNT_SOURCE_UNVERIFIED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT native_unbound_count');await db.query('RELEASE SAVEPOINT native_unbound_count');}
  expect(await proj()).toEqual(opening);
  const applied=await action('apply_stock_count',current,manager);expect(applied).toMatchObject({success:true,items_applied:1});
  expect(await quantity()).toBe(7);expect(await revision()).toBe(4);
  const proof=(await q<{work_date:string;before:string;after:string;cost:string;journal_id:string}>("SELECT effective_date::text AS work_date,before_quantity::text AS before,counted_quantity::text AS after,unit_cost::text AS cost,journal_id::text FROM private.fiscal_product_count_apply_source WHERE stock_count_id=$1",[current]))[0];
  expect(proof.work_date).toBe(today);expect(Number(proof.before)).toBe(5);expect(Number(proof.after)).toBe(7);expect(Number(proof.cost)).toBe(5);expect(proof.journal_id).toBe(applied.journal_entry_id);
  const projected=await proj();
  expect(projected,JSON.stringify({projected,lots:await q("SELECT id,batch_number,quantity,unit_cost,source_type,source_id,created_at FROM public.inventory_batches WHERE product_id=$1",[product]),ledger:await q("SELECT id,batch_number,quantity,unit_cost,reference_type,reference_id FROM public.inventory_ledger WHERE product_id=$1",[product])})).toMatchObject({success:true,ready:false,old_observed_quantity:5,old_observed_value:25,old_lot_digest:opening.old_lot_digest,old_boundary_digest:oldDigest,new_opening_quantity:5,new_opening_value:25,new_count_increase:2,new_count_value:10,new_ending_quantity:7,new_ending_value:35,operational_current_quantity:7,stock_count_id:current,new_lot_id:expect.any(String),journal_id:applied.journal_entry_id});
  await db.query('SAVEPOINT unlinked_lot');
  try{
   await q("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,source_type) VALUES($1,$2,$3,'QA-UNLINKED',1,5,'opening')",[product,wh,branch]);
   expect(await proj()).toMatchObject({success:false,error:'FISCAL_PRODUCT_REPORT_LOT_SCOPE_UNSUPPORTED'});
  }finally{await db.query('ROLLBACK TO SAVEPOINT unlinked_lot');await db.query('RELEASE SAVEPOINT unlinked_lot');}
  expect(await proj()).toEqual(projected);
  expect(await action('apply_stock_count',current,manager)).toMatchObject({success:false,error:'COUNT_NOT_APPROVED',status:'applied'});
  expect(await revision()).toBe(4);expect(await quantity()).toBe(7);
  expect((await state()).saved).toBe(frozen.saved);
  const bad=await approvedCount(9);
  await q("UPDATE public.account_mappings SET semantic_key='qa_missing_stock_variance' WHERE branch_id=$1 AND semantic_key='stock_variance'",[branch]);
  const beforeBad=await state();
  const result=await action('apply_stock_count',bad,manager);expect(result.success).toBe(false);expect(result.detail).toContain('ACCOUNT_NOT_FOUND');
  expect(await state()).toEqual(beforeBad);expect(await quantity()).toBe(7);expect(await revision()).toBe(7);
  expect(await q('SELECT 1 FROM private.fiscal_product_count_apply_source WHERE stock_count_id=$1',[bad])).toHaveLength(0);
 });
});
