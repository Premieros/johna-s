import {configureReceiptFixtureState,alternateReceiptFixtureStart} from './fiscalReceiptWorkdayFixture';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { activateApprovedRawFixture, installApprovedRawWriterFixture } from './approvedRawWriterFixture';

const dbUrl = getDbUrl();
const skip = !dbUrl || !['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname);

describe.skipIf(skip).each(['legacy','approved'] as const)('native inactive selected cash purchase receipt (%s)', (engine) => {
  let client: pg.Client;
  const branchId = randomUUID();
  const warehouseId = randomUUID();
  const otherBranchId = randomUUID();
  const otherWarehouseId = randomUUID();
  const userId = randomUUID();
  const manageUserId = randomUUID();
  const viewUserId = randomUUID();
  const otherBranchManageUserId = randomUUID();
  const supplierId = randomUUID();
  const gramUnitId = randomUUID();
  const rawAId = randomUUID();
  const rawBId = randomUUID();
  let treasuryId:string, bankId:string, otherTreasuryId:string, cashAccountId:string;
  const orgId=randomUUID(),otherOrgId=randomUUID();
  const oldDate='2026-09-01';
  const manageRole = `qa_purchase_manage_${randomUUID().slice(0, 8)}`;
  const viewRole = `qa_purchase_view_${randomUUID().slice(0, 8)}`;

  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
    (await client.query(sql, params)).rows as T[];

  async function asAdmin<T>(fn: () => Promise<T>): Promise<T> {
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
    await client.query(`SET LOCAL ROLE service_role`);
    try { return await fn(); }
    finally {
      await client.query('RESET ROLE').catch(() => {});
      await client.query('RESET app.user_id').catch(() => {});
    }
  }


  async function rawQty(rawId: string): Promise<number> {
    const rows = await q<{ quantity: string }>(
      `SELECT COALESCE(quantity,0)::text AS quantity
       FROM public.raw_material_warehouse_inventory
       WHERE raw_material_id=$1 AND branch_id=$2 AND warehouse_id=$3`,
      [rawId, branchId, warehouseId],
    );
    return rows.length ? Number(rows[0].quantity) : 0;
  }

  beforeAll(async () => {
    client = openDb(dbUrl!);
    await client.connect();
    await client.query("BEGIN; SET LOCAL timezone='UTC'");
    if (engine === 'approved') await installApprovedRawWriterFixture(client, dbUrl!);
    await client.query(`ALTER TABLE public.users DISABLE TRIGGER trg_users_role_guard`);
    await client.query("INSERT INTO public.organizations(id,name,slug) VALUES($1::uuid,'QA return org',$1::uuid::text),($2::uuid,'QA unrelated org',$2::uuid::text)",[orgId,otherOrgId]);
    await client.query("INSERT INTO public.branches(id,name,organization_id) VALUES($1,'QA return branch',$3),($2,'QA unrelated branch',$4)",[branchId,otherBranchId,orgId,otherOrgId]);
    await client.query(
      `INSERT INTO auth.users (id,email,role,aud,instance_id,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
       VALUES ($1,$2,'authenticated','authenticated',gen_random_uuid(),'{}'::jsonb,'{}'::jsonb,now(),now())`,
      [userId, `purchase-edit-${userId}@example.test`],
    );
    await client.query(
      `INSERT INTO public.users (id,email,full_name,role,branch_id,is_active)
       VALUES ($1,$2,'Purchase Edit Super Admin','super_admin',$3,true)`,
      [userId, `purchase-edit-${userId}@example.test`, branchId],
    );
    await client.query(
      `INSERT INTO public.roles (role,name_ar,name_en,permissions,scope,is_active) VALUES
       ($1,'إدارة تعديل المشتريات','Purchase correction manager','["purchases.manage"]'::jsonb,'branch',true),
       ($2,'عرض المشتريات','Purchase viewer','["purchases.view"]'::jsonb,'branch',true)`,
      [manageRole, viewRole],
    );
    await client.query(
      `INSERT INTO public.users (id,email,full_name,role,branch_id,is_active) VALUES
       ($1,$2,'Permission Purchase Manager',$3,$4,true),
       ($5,$6,'Purchase Viewer',$7,$4,true),
       ($8,$9,'Other Branch Purchase Manager',$3,$10,true)`,
      [
        manageUserId, `${manageUserId}@example.test`, manageRole, branchId,
        viewUserId, `${viewUserId}@example.test`, viewRole,
        otherBranchManageUserId, `${otherBranchManageUserId}@example.test`, otherBranchId,
      ],
    );
    await client.query(`INSERT INTO public.warehouses (id,name,branch_id,is_active) VALUES ($1,'Purchase Edit WH',$2,true)`, [warehouseId, branchId]);
    await client.query(`INSERT INTO public.warehouses (id,name,branch_id,is_active) VALUES ($1,'Other WH',$2,true)`, [otherWarehouseId, otherBranchId]);
    await client.query(`INSERT INTO public.suppliers (id,name,branch_id) VALUES ($1,'Purchase Edit Supplier',$2)`, [supplierId, branchId]);
    await client.query(`INSERT INTO public.units (id,code,name,symbol,is_active) VALUES ($1,$2,'Gram','جم',true)`, [gramUnitId, `G-${randomUUID()}`]);
    await client.query(
      `INSERT INTO public.raw_materials (id,code,name,unit_id,min_stock,default_cost,is_active,branch_id)
       VALUES ($1,$2,'Purchase Edit Raw A',$3,0,0,true,$4),($5,$6,'Purchase Edit Raw B',$3,0,0,true,$4)`,
      [rawAId, `RM-A-${randomUUID()}`, gramUnitId, branchId, rawBId, `RM-B-${randomUUID()}`],
    );
    await client.query(`SELECT public.ensure_chart_of_accounts($1)`, [branchId]);
    await client.query(`SELECT public.seed_account_mappings($1)`, [branchId]);
    await client.query(`SELECT public.ensure_chart_of_accounts($1)`, [otherBranchId]);
    await client.query(`SELECT public.seed_account_mappings($1)`, [otherBranchId]);
    await client.query(`SELECT public.seed_treasury_accounts($1)`, [branchId]);
    await client.query(`SELECT public.seed_treasury_accounts($1)`, [otherBranchId]);
    treasuryId=(await q<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND kind='branch_cash' AND is_primary",[branchId]))[0].id;
    bankId=(await q<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND kind='bank'",[branchId]))[0].id;
    otherTreasuryId=(await q<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND kind='branch_cash' AND is_primary",[otherBranchId]))[0].id;
    cashAccountId=(await q<{account_id:string}>("SELECT account_id FROM public.treasury_accounts WHERE id=$1",[treasuryId]))[0].account_id;
    await client.query(`UPDATE public.settings SET tax_enabled=false`);
    if (engine === 'approved') {
      await activateApprovedRawFixture(client, branchId, warehouseId, rawAId);
      await activateApprovedRawFixture(client, branchId, warehouseId, rawBId);
    }
  });

  afterAll(async () => {
    await client.query('ROLLBACK').catch(() => {});
    await client.end().catch(() => {});
  });




  async function stateFor(start:string){return configureReceiptFixtureState(client,orgId,branchId,start);}

  type R={success:boolean;error?:string;replay?:boolean;purchase_id?:string;journal_id?:string;ledger_ids?:string[];batch_ids?:string[];committed_revision?:number;result?:unknown};
  async function issue(key:string|null,invoice:string,date:string,qty=2,actor=manageUserId,account=treasuryId){
    await q("SELECT set_config('app.user_id',$1,true)",[actor]);
    try{return (await q<{r:R}>("SELECT private.fiscal_execute_fresh_cash_purchase($1,$2,$3,$4,$5,$6,$7,$8,$9,10) r",
      [key,branchId,date,supplierId,warehouseId,account,invoice,rawAId,qty]))[0].r;}
    finally{await q('RESET app.user_id').catch(()=>{});}
  }
  async function legacy(invoice:string){
    return (await asAdmin(()=>q<{r:R}>("SELECT public.process_purchase($1,$2,$3,$4,10,0,0,10,10,'cash','completed',NULL,$5::jsonb) r",
      [invoice,supplierId,branchId,warehouseId,JSON.stringify([{raw_material_id:rawAId,unit_name:'جم',quantity:1,unit_cost:10}])])))[0].r;
  }
  async function closing(date:string) {
    return (await q<{r:{cash_purchases:number;cash_after_outflows:number;cash_purchase_details:{purchase_id:string;cash_outflow:number}[]}}>(
      "SELECT public._build_day_closing_report($1,$2) r",[branchId,date]))[0].r;
  }
  async function cashBalance(){
    return Number((await q<{b:string}>("SELECT (x->>'balance') b FROM jsonb_array_elements(public.get_treasury_balances($1)) x WHERE x->>'id'=$2",[branchId,treasuryId]))[0].b);
  }
  async function snapshot(){
    return (await q(`SELECT
      (SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY id)::text) FROM public.purchases p WHERE branch_id=$1) purchases,
      (SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY i.id)::text) FROM public.purchase_items i JOIN public.purchases p ON p.id=i.purchase_id WHERE p.branch_id=$1) items,
      (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY id)::text) FROM public.inventory_ledger l WHERE branch_id=$1) ledger,
      (SELECT md5(jsonb_agg(to_jsonb(j) ORDER BY id)::text) FROM public.journal_entries j WHERE branch_id=$1) journals,
      (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$1) lines,
      (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.raw_material_batches b WHERE branch_id=$1) batches,
      (SELECT md5(jsonb_agg(to_jsonb(r) ORDER BY operation_id)::text) FROM private.fiscal_fresh_purchase_receipt r WHERE branch_id=$1) receipts,
      (SELECT evidence_revision FROM private.fiscal_period_registry WHERE branch_id=$1) revision`, [branchId]))[0];
  }
  it('cash selection is explicit and exact once in current close, journal, stock, shared receipt and rollback',async()=>{
    const calendar=(await q<{d:string}>('SELECT CURRENT_DATE::text d'))[0].d;
    const day=await stateFor('00:00');
    if(day!==calendar)expect(await stateFor('23:59:59.999999')).toBe(calendar);
    const sig='public.process_purchase(text,uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,text,jsonb)';
    const leaf='private.fiscal_fresh_purchase_leaf(text,uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,text,jsonb)';
    const corr='public.update_purchase_invoice(uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,jsonb)';
    const definition=async(s:string)=>(await q<{d:string}>("SELECT pg_get_functiondef($1::regprocedure) d",[s]))[0].d;
    const original=await definition(sig),correction=await definition(corr);
    expect((await definition(leaf)).replace('CREATE OR REPLACE FUNCTION private.fiscal_fresh_purchase_leaf(','CREATE OR REPLACE FUNCTION public.process_purchase(').replace("IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN","PERFORM private.fiscal_purchase_legacy_admission(p_branch_id);\n    IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN")).toBe(original);
    expect((await q<{ok:boolean}>('SELECT private.fiscal_fresh_purchase_source_current() ok'))[0].ok).toBe(true);
    expect(correction).toContain('public.process_purchase(');
    for(const s of [leaf,'private.fiscal_execute_fresh_cash_purchase(uuid,uuid,date,uuid,uuid,uuid,text,uuid,numeric,numeric)','private.fiscal_fresh_cash_purchase_ready(uuid)'])
      expect((await q("SELECT has_function_privilege('authenticated',$1,'EXECUTE') auth,has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('service_role',$1,'EXECUTE') service",[s]))[0]).toEqual({auth:false,anon:false,service:false});
    const id1='QA-LEGACY-'+randomUUID(),id2='QA-LEGACY-'+randomUUID();
    expect(await issue(randomUUID(),id1,calendar)).toMatchObject({success:false,error:'FISCAL_FRESH_CASH_PURCHASE_NOT_READY'});
    const a=await legacy(id1),b=await legacy(id2);expect(a.success).toBe(true);expect(b.success).toBe(true);expect(a.purchase_id).not.toBe(b.purchase_id);
    const qty=await rawQty(rawAId);expect(qty).toBeGreaterThan(0);
    const oldClosing=await closing(calendar), oldCash=await cashBalance();
    expect(oldClosing.cash_purchases).toBe(20);
    await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)",[branchId,orgId,oldDate,otherBranchId,otherOrgId]);
    for(const fn of ['fiscal_stage_ready','fiscal_fresh_purchase_ready','fiscal_fresh_cash_purchase_ready'])await q("CREATE OR REPLACE FUNCTION private."+fn+"(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
    const k=randomUUID(),n='QA-INTENT-'+randomUUID(),initial=await snapshot();
    expect(await issue(null,n,calendar)).toMatchObject({success:false,error:'FISCAL_PURCHASE_INTENT_REQUIRED'});
    expect(await issue(k,n,calendar,2,viewUserId)).toMatchObject({success:false,error:'NOT_ALLOWED'});
    expect(await issue(k,n,calendar,2,otherBranchManageUserId)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
    expect(await issue(k,n,calendar,2,manageUserId,bankId)).toMatchObject({success:false,error:'FISCAL_CASH_FUNDING_SOURCE_UNVERIFIED'});
    expect(await issue(k,n,calendar,2,manageUserId,otherTreasuryId)).toMatchObject({success:false,error:'FISCAL_CASH_FUNDING_SOURCE_UNVERIFIED'});
    expect(await issue(k,id1,calendar)).toMatchObject({success:false,error:'FISCAL_PURCHASE_SOURCE_UNSUPPORTED'});
    expect(await snapshot()).toEqual(initial);
    const first=await issue(k,n,calendar);expect(first).toMatchObject({success:true,replay:false,committed_revision:1});
    expect(first.purchase_id).toBeTruthy();expect(first.journal_id).toBeTruthy();expect(first.ledger_ids?.length).toBeGreaterThan(0);
    expect(await rawQty(rawAId)).toBe(qty+2);
    expect(first).toMatchObject({funding_treasury_id:treasuryId,funding_account_id:cashAccountId});
    const newClosing=await closing(calendar);
    expect(newClosing.cash_purchases-oldClosing.cash_purchases).toBe(20);
    expect(newClosing.cash_after_outflows-oldClosing.cash_after_outflows).toBe(-20);
    expect(newClosing.cash_purchase_details.filter(x=>x.purchase_id===first.purchase_id)).toMatchObject([{purchase_id:first.purchase_id,cash_outflow:20}]);
    expect(await cashBalance()).toBe(oldCash-20);
    const after=await snapshot();expect(await issue(k,n,calendar)).toEqual({...first,replay:true});
    await client.query('SAVEPOINT immutable_receipt');
    try{await expect(q("UPDATE private.fiscal_fresh_purchase_receipt SET funding_treasury_id=$2 WHERE operation_id=$1",[k,bankId])).rejects.toThrow();}
    finally{await client.query('ROLLBACK TO SAVEPOINT immutable_receipt');await client.query('RELEASE SAVEPOINT immutable_receipt');}
    expect(await snapshot()).toEqual(after);
    await q("SELECT set_config('app.user_id',$1,true)",[manageUserId]);
    try{
      expect((await q<{r:R}>("SELECT private.fiscal_execute_fresh_purchase($1,$2,$3,$4,$5,$6,$7,2,10) r",[k,branchId,calendar,supplierId,warehouseId,n,rawAId]))[0].r)
        .toMatchObject({success:false,error:'FISCAL_PURCHASE_OPERATION_CONFLICT'});
    }finally{await q('RESET app.user_id');}
    expect(await issue(k,n,calendar,3)).toMatchObject({success:false,error:'FISCAL_PURCHASE_OPERATION_CONFLICT'});
    expect(await issue(k,n,calendar,2,userId)).toMatchObject({success:false,error:'FISCAL_PURCHASE_OPERATION_CONFLICT'});
    expect(await snapshot()).toEqual(after);expect(await closing(calendar)).toEqual(newClosing);expect(await cashBalance()).toBe(oldCash-20);
    await client.query('SAVEPOINT failed_receipt');
    try{
      await q(`CREATE FUNCTION private.qa_fresh_purchase_failure() RETURNS trigger LANGUAGE plpgsql AS $f$
        BEGIN RAISE EXCEPTION 'QA_FRESH_PURCHASE_RECEIPT_FAILURE'; END $f$;
        CREATE TRIGGER qa_purchase_receipt_failure BEFORE INSERT ON private.fiscal_fresh_purchase_receipt FOR EACH ROW EXECUTE FUNCTION private.qa_fresh_purchase_failure();`);
      await expect(issue(randomUUID(),'QA-ROLLBACK-'+randomUUID(),calendar)).rejects.toThrow(/QA_FRESH_PURCHASE_RECEIPT_FAILURE/);
    }finally{await client.query('ROLLBACK TO SAVEPOINT failed_receipt');await client.query('RELEASE SAVEPOINT failed_receipt');}
    expect(await snapshot()).toEqual(after);expect(await cashBalance()).toBe(oldCash-20);expect(await closing(calendar)).toEqual(newClosing);
    await client.query('SAVEPOINT raw_batch_receipt_fixture');
    try{
      const oldClose=(await q<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
       VALUES($1,$2,'closed','2026-09-02T01:00:00Z','2026-09-02T01:00:00Z',$3) RETURNING id`,[branchId,oldDate,{success:true,business_day_mode:'fixed_time',window_start:'2026-09-01T06:00:00Z',window_end:'2026-09-02T01:00:00Z',cash_after_outflows:0,payment_methods:[]}]))[0].id;
      const oldDigest=async()=>(await q<{digest:string}>("SELECT md5(to_jsonb(c)::text) digest FROM public.daily_closes c WHERE id=$1",[oldClose]))[0].digest;
      const originalClose=await oldDigest();
      const mixedProduct=randomUUID();
      await q("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active,product_type) VALUES($1,'QA mixed ready product',$2,0,12,true,'ready')",[mixedProduct,branchId]);
      await q("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) SELECT $1,'piece',1,12,7,true WHERE NOT EXISTS(SELECT 1 FROM public.product_units WHERE product_id=$1 AND is_base)",[mixedProduct]);
      const mixedUnit=(await q<{id:string}>("SELECT id FROM public.product_units WHERE product_id=$1 AND is_base",[mixedProduct]))[0].id;
      const items=[{raw_material_id:rawAId,unit_id:gramUnitId,quantity:2,unit_cost:10},{raw_material_id:rawBId,unit_id:gramUnitId,quantity:3,unit_cost:8}];
      async function authenticated<T>(who:string,fn:()=>Promise<T>){
        await q("SELECT set_config('app.user_id',$1,true)",[who]);await q('SET LOCAL ROLE authenticated');
        try{return await fn();}finally{await q('RESET ROLE').catch(()=>{});await q('RESET app.user_id').catch(()=>{});}
      }
      const admission=async(who=manageUserId,rawIds=[rawAId,rawBId],method='cash')=>(await authenticated(who,()=>q<{r:R}>("SELECT public.get_fiscal_raw_purchase_batch_admission($1,$2,$3) r",[branchId,rawIds,method])))[0].r;
      const batch=async(key:string,invoice:string,method='cash',lines=items,who=manageUserId,account:string|null=method==='cash'?treasuryId:null)=>(await authenticated(who,()=>q<{r:R}>("SELECT public.process_fiscal_raw_purchase_batch($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) r",[key,branchId,calendar,supplierId,warehouseId,account,invoice,JSON.stringify(lines),method])))[0].r;
      expect(await admission()).toMatchObject({success:true,mode:'legacy'});
      expect((await authenticated(manageUserId,()=>q<{r:R}>("SELECT public.get_fiscal_mixed_purchase_batch_admission($1,$2,$3,$4) r",[branchId,[mixedProduct],[rawAId],'cash'])))[0].r).toMatchObject({success:true,mode:'legacy'});
      const cap=(await q<{id:string}>("INSERT INTO private.fiscal_prospective_capture(organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",[orgId,randomUUID(),userId,oldDate,{[branchId]:1},{[branchId]:{cutoff_at:'2026-09-02T01:00:00Z'}}]))[0].id;
      await q("INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,'{}','{}')",[orgId,cap,randomUUID(),userId,oldDate,{[branchId]:1},{[branchId]:{daily_close_id:oldClose,digest:originalClose,window_end:'2026-09-02T01:00:00Z',confirmed_new_start:'2026-09-02'}}]);
      const unchanged=await snapshot(),bk=randomUUID(),bn='QA-RAW-BATCH-'+randomUUID();
      expect(await admission()).toMatchObject({success:true,mode:'fiscal',ready:false,error:'FISCAL_FRESH_RAW_BATCH_NOT_READY'});
      expect(await batch(bk,bn)).toMatchObject({success:false,error:'FISCAL_FRESH_RAW_BATCH_NOT_READY'});
      expect(await snapshot()).toEqual(unchanged);
      await q("CREATE OR REPLACE FUNCTION private.fiscal_fresh_raw_batch_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
      expect(await admission()).toMatchObject({success:true,mode:'fiscal',ready:true,business_date:calendar,eligible_cash_account_id:treasuryId,items:expect.arrayContaining([expect.objectContaining({raw_material_id:rawAId,unit_id:gramUnitId}),expect.objectContaining({raw_material_id:rawBId,unit_id:gramUnitId})])});
      expect(await admission(viewUserId)).toMatchObject({success:false,error:'NOT_ALLOWED'});expect(await admission(otherBranchManageUserId)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
      expect(await batch(bk,bn,'cash',[items[0],items[0]])).toMatchObject({success:false,error:'FISCAL_PURCHASE_INPUT_UNSUPPORTED'});
      expect(await batch(bk,bn,'cash',[{...items[0],unit_id:randomUUID()},items[1]])).toMatchObject({success:false,error:'FISCAL_RAW_PURCHASE_UNIT_UNVERIFIED'});
      expect(await batch(bk,bn,'cash',items,manageUserId,bankId)).toMatchObject({success:false,error:'FISCAL_CASH_FUNDING_SOURCE_UNVERIFIED'});
      expect(await snapshot()).toEqual(unchanged);
      const beforeA=await rawQty(rawAId),beforeB=await rawQty(rawBId),beforeBatchClosing=await closing(calendar);
      const payable=async()=>Number((await q<{n:string}>("SELECT COALESCE(sum(l.credit-l.debit),0)::text n FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$1 AND l.account_id=public.resolve_account_key($1,'ap')",[branchId]))[0].n);
      const beforeAP=await payable();
      const posted=await batch(bk,bn);
      expect(posted,JSON.stringify(posted)).toMatchObject({success:true,replay:false,committed_revision:2});expect(posted.batch_ids).toHaveLength(2);expect(posted.ledger_ids).toHaveLength(2);
      expect(await rawQty(rawAId)).toBe(beforeA+2);expect(await rawQty(rawBId)).toBe(beforeB+3);
      const batchClosing=await closing(calendar);expect(batchClosing.cash_purchases-beforeBatchClosing.cash_purchases).toBe(44);expect(batchClosing.cash_after_outflows-beforeBatchClosing.cash_after_outflows).toBe(-44);
      expect(batchClosing.cash_purchase_details.filter(x=>x.purchase_id===posted.purchase_id)).toMatchObject([{purchase_id:posted.purchase_id,cash_outflow:44}]);expect(await payable()).toBe(beforeAP);
      const privateReceipt=(await q("SELECT raw_batch_ids,raw_price_manifest FROM private.fiscal_fresh_purchase_receipt WHERE operation_id=$1",[bk]))[0];
      expect(privateReceipt).toMatchObject({raw_batch_ids:posted.batch_ids,raw_price_manifest:expect.arrayContaining([expect.objectContaining({raw_material_id:rawAId,unit_cost:10,source_digest:expect.any(String)}),expect.objectContaining({raw_material_id:rawBId,unit_cost:8,source_digest:expect.any(String)})])});
      const selectedRawCashLot=(await q<{id:string}>("SELECT id FROM public.raw_material_batches WHERE source_type='purchase' AND source_id=$1 AND raw_material_id=$2",[posted.purchase_id,rawBId]))[0].id;
      const rawCashProof=(await q<{r:R}>("SELECT private.fiscal_selected_raw_batch_source($1,$2,$3,clock_timestamp(),$4) r",[branchId,posted.purchase_id,selectedRawCashLot,calendar]))[0].r;
      expect(rawCashProof,JSON.stringify(rawCashProof)).toMatchObject({success:true,operation_id:bk,invoice_total:44,item_count:2,payment_method:'cash',funding_account:cashAccountId,physical_count_verified:false});
      const originalWindow=(await q("SELECT r.work_date::text work_date,j.entry_date::text entry_date,p.created_at>=r.window_start AND p.created_at<r.window_end AND j.created_at>=r.window_start AND j.created_at<r.window_end bounded,r.original_journal_digest=private.fiscal_purchase_original_journal_digest(j.id) exact FROM private.fiscal_fresh_purchase_receipt r JOIN public.purchases p ON p.id=r.purchase_id JOIN public.journal_entries j ON j.id=r.journal_id WHERE r.operation_id=$1",[bk]))[0];
      expect(originalWindow).toEqual({work_date:calendar,entry_date:calendar,bounded:true,exact:true});
      // A changed original journal is not accepted just because its amount and date still match.
      await client.query('SAVEPOINT journal_identity_changed');try{
       await q("UPDATE public.journal_entries SET description=description||' QA altered source' WHERE id=$1",[posted.journal_id]);
       expect((await q<{r:R}>("SELECT private.fiscal_selected_raw_batch_source($1,$2,$3,clock_timestamp(),$4) r",[branchId,posted.purchase_id,selectedRawCashLot,calendar]))[0].r).toMatchObject({success:false,error:'FISCAL_SELECTED_RAW_BATCH_JOURNAL_UNKNOWN'});
      }finally{await client.query('ROLLBACK TO SAVEPOINT journal_identity_changed');await client.query('RELEASE SAVEPOINT journal_identity_changed');}

      const postedState=await snapshot();expect(await batch(bk,bn,'cash',[...items].reverse())).toEqual({...posted,replay:true});expect(await batch(bk,bn,'cash',[{...items[0],quantity:4},items[1]])).toMatchObject({success:false,error:'FISCAL_PURCHASE_OPERATION_CONFLICT'});expect(await snapshot()).toEqual(postedState);
      const credit=await batch(randomUUID(),'QA-RAW-BATCH-CREDIT-'+randomUUID(),'credit');
      expect(credit,JSON.stringify(credit)).toMatchObject({success:true,replay:false,committed_revision:3});expect(await payable()).toBe(beforeAP+44);expect(await closing(calendar)).toEqual(batchClosing);expect(await oldDigest()).toBe(originalClose);
      const afterBatch=await snapshot();
      await client.query('SAVEPOINT raw_batch_failure');try{
       await q("CREATE FUNCTION private.qa_raw_batch_failure() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'QA_RAW_BATCH_RECEIPT_FAILURE'; END $f$; CREATE TRIGGER qa_raw_batch_failure BEFORE INSERT ON private.fiscal_fresh_purchase_receipt FOR EACH ROW EXECUTE FUNCTION private.qa_raw_batch_failure();");
       await expect(batch(randomUUID(),'QA-RAW-BATCH-FAIL-'+randomUUID())).rejects.toThrow(/QA_RAW_BATCH_RECEIPT_FAILURE/);
      }finally{await client.query('ROLLBACK TO SAVEPOINT raw_batch_failure');await client.query('RELEASE SAVEPOINT raw_batch_failure');}
      expect(await snapshot()).toEqual(afterBatch);
      const mixed=[{product_id:mixedProduct,unit_id:mixedUnit,quantity:2,unit_cost:6},{raw_material_id:rawAId,unit_id:gramUnitId,quantity:3,unit_cost:10}];
      const mixedAdmission=async(who=manageUserId,products=[mixedProduct],raws=[rawAId],method='cash')=>(await authenticated(who,()=>q<{r:R}>("SELECT public.get_fiscal_mixed_purchase_batch_admission($1,$2,$3,$4) r",[branchId,products,raws,method])))[0].r;
      const mixedPost=async(key:string,invoice:string,method='cash',lines=mixed,who=manageUserId,account:string|null=method==='cash'?treasuryId:null)=>(await authenticated(who,()=>q<{r:R}>("SELECT public.process_fiscal_mixed_purchase_batch($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) r",[key,branchId,calendar,supplierId,warehouseId,account,invoice,JSON.stringify(lines),method])))[0].r;
      const productQty=async()=>Number((await q<{n:string}>("SELECT COALESCE(sum(quantity),0)::text n FROM public.inventory WHERE branch_id=$1 AND warehouse_id=$2 AND product_id=$3",[branchId,warehouseId,mixedProduct]))[0].n);
      const mixedState=async()=>({base:await snapshot(),product:await productQty(),productLots:(await q<{n:string}>("SELECT md5(COALESCE(jsonb_agg(to_jsonb(b) ORDER BY b.id)::text,'[]')) n FROM public.inventory_batches b WHERE product_id=$1",[mixedProduct]))[0].n});
      const initialMixed=await mixedState(),mk=randomUUID(),mn='QA-MIXED-'+randomUUID();
      expect(await mixedAdmission()).toMatchObject({success:true,mode:'fiscal',ready:false,error:'FISCAL_FRESH_MIXED_BATCH_NOT_READY'});
      expect(await mixedPost(mk,mn)).toMatchObject({success:false,error:'FISCAL_FRESH_MIXED_BATCH_NOT_READY'});
      await q("CREATE OR REPLACE FUNCTION private.fiscal_fresh_mixed_batch_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
      expect(await mixedAdmission()).toMatchObject({success:true,mode:'fiscal',ready:true,business_date:calendar,eligible_cash_account_id:treasuryId,items:expect.arrayContaining([expect.objectContaining({product_id:mixedProduct,unit_id:mixedUnit}),expect.objectContaining({raw_material_id:rawAId,unit_id:gramUnitId})])});
      expect(await mixedAdmission(viewUserId)).toMatchObject({success:false,error:'NOT_ALLOWED'});expect(await mixedAdmission(otherBranchManageUserId)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
      expect(await mixedPost(mk,mn,'cash',[mixed[0],mixed[0]])).toMatchObject({success:false,error:'FISCAL_PURCHASE_INPUT_UNSUPPORTED'});
      expect(await mixedPost(mk,mn,'cash',[{...mixed[0],unit_id:randomUUID()},mixed[1]])).toMatchObject({success:false,error:'FISCAL_PRODUCT_BASE_UNIT_UNVERIFIED'});
      expect(await mixedPost(mk,mn,'cash',mixed,manageUserId,bankId)).toMatchObject({success:false,error:'FISCAL_CASH_FUNDING_SOURCE_UNVERIFIED'});
      expect(await mixedState()).toEqual(initialMixed);
      const beforeMixedRaw=await rawQty(rawAId),beforeMixedProduct=await productQty(),beforeMixedAP=await payable(),beforeMixedClose=await closing(calendar);
      const mixedCash=await mixedPost(mk,mn);expect(mixedCash,JSON.stringify(mixedCash)).toMatchObject({success:true,replay:false,committed_revision:4,raw_batch_ids:[expect.any(String)],product_batch_ids:[expect.any(String)],stock_transaction_ids:[expect.any(String)]});expect(mixedCash.ledger_ids).toHaveLength(2);
      expect(await rawQty(rawAId)).toBe(beforeMixedRaw+3);expect(await productQty()).toBe(beforeMixedProduct+2);
      const mixedClose=await closing(calendar);expect(mixedClose.cash_purchases-beforeMixedClose.cash_purchases).toBe(42);expect(mixedClose.cash_after_outflows-beforeMixedClose.cash_after_outflows).toBe(-42);
      expect(mixedClose.cash_purchase_details.filter(x=>x.purchase_id===mixedCash.purchase_id)).toMatchObject([{purchase_id:mixedCash.purchase_id,cash_outflow:42}]);expect(await payable()).toBe(beforeMixedAP);
      const journal=(await q("SELECT a.code,l.debit::text debit,l.credit::text credit FROM public.journal_entry_lines l JOIN public.chart_of_accounts a ON a.id=l.account_id WHERE l.journal_entry_id=$1 ORDER BY a.code",[mixedCash.journal_id]));
      expect(journal.map(x=>({code:x.code,debit:Number(x.debit),credit:Number(x.credit)}))).toEqual([{code:'1000',debit:0,credit:42},{code:'1200',debit:12,credit:0},{code:'1210',debit:30,credit:0}]);
      const mixedCashRawLot=(await q<{id:string}>("SELECT id FROM public.raw_material_batches WHERE source_type='purchase' AND source_id=$1 AND raw_material_id=$2",[mixedCash.purchase_id,rawAId]))[0].id;
      const mixedCashProductLot=(await q<{id:string}>("SELECT id FROM public.inventory_batches WHERE source_type='purchase' AND source_id=$1 AND product_id=$2",[mixedCash.purchase_id,mixedProduct]))[0].id;
      for(const [lot,kind,total] of [[mixedCashRawLot,'raw',30],[mixedCashProductLot,'product',12]] as const){
       const proof=(await q<{r:R}>("SELECT private.fiscal_selected_mixed_batch_source($1,$2,$3,$4,clock_timestamp(),$5) r",[branchId,mixedCash.purchase_id,lot,kind,calendar]))[0].r;
       expect(proof,JSON.stringify(proof)).toMatchObject({success:true,operation_id:mk,invoice_total:42,selected_category_total:total,mixed_purchase:true,item_count:2,payment_method:'cash',funding_account:cashAccountId,physical_count_verified:false});
      }
      const afterMixedCash=await mixedState();expect(await mixedPost(mk,mn,'cash',[...mixed].reverse())).toEqual({...mixedCash,replay:true});expect(await mixedPost(mk,mn,'cash',[{...mixed[0],quantity:4},mixed[1]])).toMatchObject({success:false,error:'FISCAL_PURCHASE_OPERATION_CONFLICT'});expect(await mixedState()).toEqual(afterMixedCash);
      const mixedCredit=await mixedPost(randomUUID(),'QA-MIXED-CREDIT-'+randomUUID(),'credit');expect(mixedCredit,JSON.stringify(mixedCredit)).toMatchObject({success:true,replay:false,committed_revision:5});expect(await payable()).toBe(beforeMixedAP+42);expect(await closing(calendar)).toEqual(mixedClose);expect(await oldDigest()).toBe(originalClose);
      const afterMixedCredit=await mixedState();await client.query('SAVEPOINT mixed_batch_failure');try{
       await q("CREATE FUNCTION private.qa_mixed_failure() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'QA_MIXED_RECEIPT_FAILURE'; END $f$; CREATE TRIGGER qa_mixed_failure BEFORE INSERT ON private.fiscal_fresh_purchase_receipt FOR EACH ROW EXECUTE FUNCTION private.qa_mixed_failure();");
       await expect(mixedPost(randomUUID(),'QA-MIXED-FAIL-'+randomUUID())).rejects.toThrow(/QA_MIXED_RECEIPT_FAILURE/);
      }finally{await client.query('ROLLBACK TO SAVEPOINT mixed_batch_failure');await client.query('RELEASE SAVEPOINT mixed_batch_failure');}
      expect(await mixedState()).toEqual(afterMixedCredit);
    }finally{await client.query('ROLLBACK TO SAVEPOINT raw_batch_receipt_fixture');await client.query('RELEASE SAVEPOINT raw_batch_receipt_fixture');}
    const mismatch=await stateFor(await alternateReceiptFixtureStart(client,branchId));
    expect(mismatch).not.toBe(calendar);
    expect(await issue(randomUUID(),'QA-WRONG-DATE-'+randomUUID(),calendar)).toMatchObject({success:false,error:'FISCAL_PURCHASE_DATE_UNVERIFIED'});
    expect(await snapshot()).toEqual(after);expect(await definition(sig)).toBe(original);expect(await definition(corr)).toBe(correction);
  });
});
