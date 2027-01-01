import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { activateApprovedRawFixture, installApprovedRawWriterFixture } from './approvedRawWriterFixture';

const dbUrl = getDbUrl();
const skip = !dbUrl || !['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname);

describe.skipIf(skip).each(['legacy','approved'] as const)('native inactive finished product fresh purchase receipt (%s)', (engine) => {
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
  const productId=randomUUID();
  let baseUnitId:string, otherUnitId:string;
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


  async function productQty():Promise<number>{
    return Number((await q<{n:string}>("SELECT COALESCE(sum(quantity),0)::text n FROM public.inventory WHERE product_id=$1 AND branch_id=$2 AND warehouse_id=$3",[productId,branchId,warehouseId]))[0].n);
  }

  beforeAll(async () => {
    client = openDb(dbUrl!);
    await client.connect();
    await client.query('BEGIN');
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
    await q("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active,product_type) VALUES($1,'QA ready finished product',$2,0,20,true,'ready')",[productId,branchId]);
    const bases=await q<{id:string}>("SELECT id FROM public.product_units WHERE product_id=$1 AND is_base",[productId]);
    baseUnitId=bases.length?bases[0].id:(await q<{id:string}>("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) VALUES($1,'piece',1,20,10,true) RETURNING id",[productId]))[0].id;
    otherUnitId=(await q<{id:string}>("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) VALUES($1,'box',12,240,120,false) RETURNING id",[productId]))[0].id;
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


  async function setStart(start:string){
    await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time',$2::time,'23:59:59') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode='fixed_time',business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branchId,start]);
    return (await q<{d:string;calendar:string}>("SELECT private.current_fixed_business_date($1,now())::text d,(now() AT TIME ZONE 'Africa/Cairo')::date::text calendar",[branchId]))[0];
  }


  async function stateFor(start:string){
    const d=await setStart(start);
    await q(`INSERT INTO public.business_day_state(branch_id,business_date,started_at)
     VALUES($1,$2,($2::date::timestamp+$3::time) AT TIME ZONE 'Africa/Cairo')
     ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[branchId,d.d,start]);
    return (await q<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[orgId,branchId]))[0].d;
  }


  type R={success:boolean;error?:string;replay?:boolean;purchase_id?:string;journal_id?:string;ledger_ids?:string[];batch_ids?:string[];stock_transaction_ids?:string[];committed_revision?:number;result?:unknown};
  async function issue(key:string|null,invoice:string,date:string,qty=2,method='cash',actor=manageUserId,account:string|null=method==='cash'?treasuryId:null,unit=baseUnitId){
    await q("SELECT set_config('app.user_id',$1,true)",[actor]);
    try{return (await q<{r:R}>("SELECT private.fiscal_execute_fresh_product_purchase($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,10,$11) r",
      [key,branchId,date,supplierId,warehouseId,account,invoice,productId,unit,qty,method]))[0].r;}
    finally{await q('RESET app.user_id').catch(()=>{});}
  }
  async function legacy(invoice:string){
    const unit=(await q<{unit_name:string}>("SELECT unit_name FROM public.product_units WHERE id=$1",[baseUnitId]))[0].unit_name;
    return (await asAdmin(()=>q<{r:R}>("SELECT public.process_purchase($1,$2,$3,$4,10,0,0,10,10,'cash','completed',NULL,$5::jsonb) r",
      [invoice,supplierId,branchId,warehouseId,JSON.stringify([{product_id:productId,unit_name:unit,quantity:1,unit_cost:10}])])))[0].r;
  }
  async function closing(date:string) {
    return (await q<{r:{cash_purchases:number;cash_after_outflows:number;cash_purchase_details:{purchase_id:string;cash_outflow:number}[]}}>(
      "SELECT public._build_day_closing_report($1,$2) r",[branchId,date]))[0].r;
  }
  async function cashBalance(){
    return Number((await q<{b:string}>("SELECT (x->>'balance') b FROM jsonb_array_elements(public.get_treasury_balances($1)) x WHERE x->>'id'=$2",[branchId,treasuryId]))[0].b);
  }
  async function payable(){
    return Number((await q<{n:string}>("SELECT COALESCE(sum(l.credit-l.debit),0)::text n FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$1 AND l.account_id=public.resolve_account_key($1,'ap')",[branchId]))[0].n);
  }
  async function snapshot(){
    return (await q(`SELECT
      (SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY id)::text) FROM public.purchases p WHERE branch_id=$1) purchases,
      (SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY i.id)::text) FROM public.purchase_items i JOIN public.purchases p ON p.id=i.purchase_id WHERE p.branch_id=$1) items,
      (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY id)::text) FROM public.inventory_ledger l WHERE branch_id=$1) ledger,
      (SELECT md5(jsonb_agg(to_jsonb(j) ORDER BY id)::text) FROM public.journal_entries j WHERE branch_id=$1) journals,
      (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$1) lines,
      (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.inventory_batches b WHERE branch_id=$1) batches,
      (SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY id)::text) FROM public.inventory i WHERE branch_id=$1) inventory,
      (SELECT md5(jsonb_agg(to_jsonb(s) ORDER BY id)::text) FROM public.stock_transactions s WHERE branch_id=$1) stock,
      (SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY id)::text) FROM public.products p WHERE branch_id=$1) products,
      (SELECT md5(jsonb_agg(to_jsonb(r) ORDER BY operation_id)::text) FROM private.fiscal_fresh_purchase_receipt r WHERE branch_id=$1) receipts,
      (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.daily_closes c WHERE branch_id=$1) closes,
      (SELECT evidence_revision FROM private.fiscal_period_registry WHERE branch_id=$1) revision`, [branchId]))[0];
  }
  it('cash and credit base-unit product purchases have exact separate effects, replay, rollback and immutable prior close',async()=>{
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
    for(const s of [leaf,'private.fiscal_execute_fresh_product_purchase(uuid,uuid,date,uuid,uuid,uuid,text,uuid,uuid,numeric,numeric,text)','private.fiscal_fresh_product_purchase_ready(uuid)'])
      expect((await q("SELECT has_function_privilege('authenticated',$1,'EXECUTE') auth,has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('service_role',$1,'EXECUTE') service",[s]))[0]).toEqual({auth:false,anon:false,service:false});
    const id1='QA-LEGACY-'+randomUUID(),id2='QA-LEGACY-'+randomUUID();
    expect(await issue(randomUUID(),id1,calendar)).toMatchObject({success:false,error:'FISCAL_FRESH_PRODUCT_PURCHASE_NOT_READY'});
    const a=await legacy(id1),b=await legacy(id2);expect(a.success).toBe(true);expect(b.success).toBe(true);expect(a.purchase_id).not.toBe(b.purchase_id);
    const qty=await productQty();expect(qty).toBe(2);
    const oldClosing=await closing(calendar), oldCash=await cashBalance(),oldAP=await payable();
    expect(oldClosing.cash_purchases).toBe(20);
    const oldClose=(await q<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
      VALUES($1,$2,'closed','2026-09-02T01:00:00Z','2026-09-02T01:00:00Z',$3) RETURNING id`,[branchId,oldDate,{success:true,business_day_mode:'fixed_time',window_start:'2026-09-01T06:00:00Z',window_end:'2026-09-02T01:00:00Z',cash_after_outflows:0,payment_methods:[]}]))[0].id;
    const oldDigest=async()=>(await q("SELECT md5(to_jsonb(c)::text) digest FROM public.daily_closes c WHERE id=$1",[oldClose]))[0];
    const originalClose=await oldDigest();
    await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)",[branchId,orgId,oldDate,otherBranchId,otherOrgId]);
    for(const fn of ['fiscal_stage_ready','fiscal_fresh_purchase_ready','fiscal_fresh_product_purchase_ready'])await q("CREATE OR REPLACE FUNCTION private."+fn+"(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
    const k=randomUUID(),n='QA-INTENT-'+randomUUID(),initial=await snapshot();
    expect(await issue(null,n,calendar)).toMatchObject({success:false,error:'FISCAL_PURCHASE_INTENT_REQUIRED'});
    expect(await issue(k,n,calendar,2,'cash',viewUserId)).toMatchObject({success:false,error:'NOT_ALLOWED'});
    expect(await issue(k,n,calendar,2,'cash',otherBranchManageUserId)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
    expect(await issue(k,n,calendar,2,'cash',manageUserId,bankId)).toMatchObject({success:false,error:'FISCAL_CASH_FUNDING_SOURCE_UNVERIFIED'});
    expect(await issue(k,n,calendar,2,'cash',manageUserId,otherTreasuryId)).toMatchObject({success:false,error:'FISCAL_CASH_FUNDING_SOURCE_UNVERIFIED'});
    expect(await issue(k,n,calendar,2,'cash',manageUserId,treasuryId,otherUnitId)).toMatchObject({success:false,error:'FISCAL_PRODUCT_BASE_UNIT_UNVERIFIED'});
    expect(await issue(k,n,calendar,2,'credit',manageUserId,treasuryId)).toMatchObject({success:false,error:'FISCAL_PURCHASE_INPUT_UNSUPPORTED'});
    expect(await issue(k,id1,calendar)).toMatchObject({success:false,error:'FISCAL_PURCHASE_SOURCE_UNSUPPORTED'});
    expect(await snapshot()).toEqual(initial);
    const first=await issue(k,n,calendar);expect(first).toMatchObject({success:true,replay:false,committed_revision:1,funding_treasury_id:treasuryId,funding_account_id:cashAccountId});
    expect(first.purchase_id).toBeTruthy();expect(first.journal_id).toBeTruthy();expect(first.ledger_ids).toHaveLength(1);expect(first.batch_ids).toHaveLength(1);expect(first.stock_transaction_ids).toHaveLength(1);
    expect(await productQty()).toBe(qty+2);
    const newClosing=await closing(calendar);
    expect(newClosing.cash_purchases-oldClosing.cash_purchases).toBe(20);
    expect(newClosing.cash_after_outflows-oldClosing.cash_after_outflows).toBe(-20);
    expect(newClosing.cash_purchase_details.filter(x=>x.purchase_id===first.purchase_id)).toMatchObject([{purchase_id:first.purchase_id,cash_outflow:20}]);
    expect(await cashBalance()).toBe(oldCash-20);expect(await payable()).toBe(oldAP);
    const afterCash=await snapshot();expect(await issue(k,n,calendar)).toEqual({...first,replay:true});
    expect(await issue(k,n,calendar,2,'credit')).toMatchObject({success:false,error:'FISCAL_PURCHASE_OPERATION_CONFLICT'});
    await q("SELECT set_config('app.user_id',$1,true)",[manageUserId]);
    try{
      expect((await q<{r:R}>("SELECT private.fiscal_execute_fresh_purchase($1,$2,$3,$4,$5,$6,$7,2,10) r",[k,branchId,calendar,supplierId,warehouseId,n,rawAId]))[0].r)
        .toMatchObject({success:false,error:'FISCAL_PURCHASE_OPERATION_CONFLICT'});
    }finally{await q('RESET app.user_id');}
    expect(await issue(k,n,calendar,3)).toMatchObject({success:false,error:'FISCAL_PURCHASE_OPERATION_CONFLICT'});
    expect(await snapshot()).toEqual(afterCash);
    const ck=randomUUID(),cn='QA-CREDIT-'+randomUUID(),credit=await issue(ck,cn,calendar,3,'credit');
    expect(credit).toMatchObject({success:true,replay:false,committed_revision:2,funding_treasury_id:null,funding_account_id:null});
    expect(credit.batch_ids).toHaveLength(1);expect(credit.stock_transaction_ids).toHaveLength(1);
    expect(await productQty()).toBe(qty+5);
    expect(await closing(calendar)).toEqual(newClosing);expect(await cashBalance()).toBe(oldCash-20);expect(await payable()).toBe(oldAP+30);
    const after=await snapshot();expect(await issue(ck,cn,calendar,3,'credit')).toEqual({...credit,replay:true});
    await client.query('SAVEPOINT immutable_receipt');
    try{await expect(q("UPDATE private.fiscal_fresh_purchase_receipt SET product_batch_ids='[]' WHERE operation_id=$1",[ck])).rejects.toThrow();}
    finally{await client.query('ROLLBACK TO SAVEPOINT immutable_receipt');await client.query('RELEASE SAVEPOINT immutable_receipt');}
    expect(await snapshot()).toEqual(after);expect(await oldDigest()).toEqual(originalClose);
    for(const method of ['credit','cash']){
      await client.query('SAVEPOINT failed_receipt');
      try{
        await q(`CREATE FUNCTION private.qa_fresh_purchase_failure() RETURNS trigger LANGUAGE plpgsql AS $f$
          BEGIN RAISE EXCEPTION 'QA_FRESH_PURCHASE_RECEIPT_FAILURE'; END $f$;
          CREATE TRIGGER qa_purchase_receipt_failure BEFORE INSERT ON private.fiscal_fresh_purchase_receipt FOR EACH ROW EXECUTE FUNCTION private.qa_fresh_purchase_failure();`);
        await expect(issue(randomUUID(),'QA-ROLLBACK-'+randomUUID(),calendar,2,method)).rejects.toThrow(/QA_FRESH_PURCHASE_RECEIPT_FAILURE/);
      }finally{await client.query('ROLLBACK TO SAVEPOINT failed_receipt');await client.query('RELEASE SAVEPOINT failed_receipt');}
      expect(await snapshot()).toEqual(after);
    }
    expect(await cashBalance()).toBe(oldCash-20);expect(await payable()).toBe(oldAP+30);expect(await closing(calendar)).toEqual(newClosing);
    // Actual authenticated receipt-era batch entry, in an isolated rollback
    // fixture. Legacy single-line results and the original closure are untouched.
    await client.query('SAVEPOINT product_batch_receipt_fixture');
    try{
      const secondProduct=randomUUID();
      await q("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active,product_type) VALUES($1,'QA second ready product',$2,0,14,true,'ready')",[secondProduct,branchId]);
      const secondBases=await q<{id:string}>("SELECT id FROM public.product_units WHERE product_id=$1 AND is_base",[secondProduct]);
      const secondUnit=secondBases.length?secondBases[0].id:(await q<{id:string}>("INSERT INTO public.product_units(product_id,unit_name,conversion_factor,sale_price,cost_price,is_base) VALUES($1,'piece',1,14,7,true) RETURNING id",[secondProduct]))[0].id;
      const items=[{product_id:productId,unit_id:baseUnitId,quantity:2,unit_cost:10},{product_id:secondProduct,unit_id:secondUnit,quantity:3,unit_cost:7}];
      async function authenticated<T>(who:string,fn:()=>Promise<T>){
        await q("SELECT set_config('app.user_id',$1,true)",[who]);await q('SET LOCAL ROLE authenticated');
        try{return await fn();}finally{await q('RESET ROLE').catch(()=>{});await q('RESET app.user_id').catch(()=>{});}
      }
      const admission=async(who=manageUserId,products=[productId,secondProduct],method='cash')=>(await authenticated(who,()=>q<{r:R}>("SELECT public.get_fiscal_product_purchase_batch_admission($1,$2,$3) r",[branchId,products,method])))[0].r;
      const batch=async(key:string,invoice:string,method='cash',lines=items,who=manageUserId,account:string|null=method==='cash'?treasuryId:null)=>(await authenticated(who,()=>q<{r:R}>("SELECT public.process_fiscal_product_purchase_batch($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) r",[key,branchId,calendar,supplierId,warehouseId,account,invoice,JSON.stringify(lines),method])))[0].r;
      expect(await admission()).toMatchObject({success:true,mode:'legacy'});
      const terminalBounds={[branchId]:{daily_close_id:oldClose,digest:(originalClose as {digest:string}).digest,window_end:'2026-09-02T01:00:00Z',confirmed_new_start:'2026-09-02'}};
      const cap=(await q<{id:string}>("INSERT INTO private.fiscal_prospective_capture(organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",[orgId,randomUUID(),userId,oldDate,{[branchId]:2},{[branchId]:{cutoff_at:'2026-09-02T01:00:00Z'}}]))[0].id;
      await q("INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,'{}','{}')",[orgId,cap,randomUUID(),userId,oldDate,{[branchId]:2},terminalBounds]);
      const unchanged=await snapshot();const bk=randomUUID(),bn='QA-BATCH-'+randomUUID();
      expect(await admission()).toMatchObject({success:true,mode:'fiscal',ready:false,error:'FISCAL_FRESH_PRODUCT_BATCH_NOT_READY'});
      expect(await batch(bk,bn)).toMatchObject({success:false,error:'FISCAL_FRESH_PRODUCT_BATCH_NOT_READY'});
      expect(await snapshot()).toEqual(unchanged);
      await q("CREATE OR REPLACE FUNCTION private.fiscal_fresh_product_batch_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
      expect(await admission()).toMatchObject({success:true,mode:'fiscal',ready:true,business_date:calendar,eligible_cash_account_id:treasuryId,items:expect.arrayContaining([expect.objectContaining({product_id:productId,unit_id:baseUnitId}),expect.objectContaining({product_id:secondProduct,unit_id:secondUnit})])});
      expect(await admission(viewUserId)).toMatchObject({success:false,error:'NOT_ALLOWED'});
      expect(await admission(otherBranchManageUserId)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
      expect(await batch(bk,bn,'cash',[items[0],items[0]])).toMatchObject({success:false,error:'FISCAL_PURCHASE_INPUT_UNSUPPORTED'});
      expect(await batch(bk,bn,'cash',[{...items[0],unit_id:otherUnitId},items[1]])).toMatchObject({success:false,error:'FISCAL_PRODUCT_BASE_UNIT_UNVERIFIED'});
      expect(await batch(bk,bn,'cash',items,manageUserId,bankId)).toMatchObject({success:false,error:'FISCAL_CASH_FUNDING_SOURCE_UNVERIFIED'});
      expect(await snapshot()).toEqual(unchanged);
      const firstBefore=await productQty(),beforeAP=await payable(),beforeBatchClosing=await closing(calendar);
      const posted=await batch(bk,bn);
      expect(posted,JSON.stringify(posted)).toMatchObject({success:true,replay:false,committed_revision:3});
      expect(posted.batch_ids).toHaveLength(2);expect(posted.ledger_ids).toHaveLength(2);expect(posted.stock_transaction_ids).toHaveLength(2);
      expect(await productQty()).toBe(firstBefore+2);
      expect(Number((await q<{n:string}>("SELECT COALESCE(sum(quantity),0)::text n FROM public.inventory WHERE product_id=$1 AND branch_id=$2 AND warehouse_id=$3",[secondProduct,branchId,warehouseId]))[0].n)).toBe(3);
      expect(await payable()).toBe(beforeAP);
      const afterBatchClosing=await closing(calendar);expect(afterBatchClosing.cash_purchases-beforeBatchClosing.cash_purchases).toBe(41);
      expect(afterBatchClosing.cash_after_outflows-beforeBatchClosing.cash_after_outflows).toBe(-41);
      expect(afterBatchClosing.cash_purchase_details.filter(x=>x.purchase_id===posted.purchase_id)).toMatchObject([{purchase_id:posted.purchase_id,cash_outflow:41}]);
      const selectedCashLot=(await q<{id:string}>("SELECT id FROM public.inventory_batches WHERE source_type='purchase' AND source_id=$1 AND product_id=$2",[posted.purchase_id,secondProduct]))[0].id;
      const cashProof=(await q<{r:R}>("SELECT private.fiscal_selected_product_batch_source($1,$2,$3,clock_timestamp(),$4) r",[branchId,posted.purchase_id,selectedCashLot,calendar]))[0].r;
      expect(cashProof,JSON.stringify(cashProof)).toMatchObject({success:true,operation_id:bk,invoice_total:41,item_count:2,payment_method:'cash',funding_account:cashAccountId,physical_count_verified:false});
      const document=(await q<{n:number;total:string}>("SELECT count(*)::int n,sum(total)::numeric total FROM public.purchase_items WHERE purchase_id=$1",[posted.purchase_id]))[0];expect(document.n).toBe(2);expect(Number(document.total)).toBe(41);
      const postedState=await snapshot();expect(await batch(bk,bn,'cash',[...items].reverse())).toEqual({...posted,replay:true});
      expect(await batch(bk,bn,'cash',[{...items[0],quantity:4},items[1]])).toMatchObject({success:false,error:'FISCAL_PURCHASE_OPERATION_CONFLICT'});
      expect(await snapshot()).toEqual(postedState);
      const creditBatch=await batch(randomUUID(),'QA-BATCH-CREDIT-'+randomUUID(),'credit');
      expect(creditBatch,JSON.stringify(creditBatch)).toMatchObject({success:true,replay:false,committed_revision:4});
      expect(await payable()).toBe(beforeAP+41);expect(await closing(calendar)).toEqual(afterBatchClosing);expect(await oldDigest()).toEqual(originalClose);
      const afterBatch=await snapshot();
      await client.query('SAVEPOINT batch_failure');try{
        await q("CREATE FUNCTION private.qa_batch_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'QA_BATCH_RECEIPT_FAILURE'; END $f$; CREATE TRIGGER qa_batch_receipt_failure BEFORE INSERT ON private.fiscal_fresh_purchase_receipt FOR EACH ROW EXECUTE FUNCTION private.qa_batch_receipt_failure();");
        await expect(batch(randomUUID(),'QA-BATCH-FAIL-'+randomUUID())).rejects.toThrow(/QA_BATCH_RECEIPT_FAILURE/);
      }finally{await client.query('ROLLBACK TO SAVEPOINT batch_failure');await client.query('RELEASE SAVEPOINT batch_failure');}
      expect(await snapshot()).toEqual(afterBatch);
    }finally{await client.query('ROLLBACK TO SAVEPOINT product_batch_receipt_fixture');await client.query('RELEASE SAVEPOINT product_batch_receipt_fixture');}
    const mismatch=await stateFor(calendar===(await setStart('00:00')).calendar?'23:59:59.999999':'00:00');
    expect(mismatch).not.toBe(calendar);
    expect(await issue(randomUUID(),'QA-WRONG-DATE-'+randomUUID(),calendar)).toMatchObject({success:false,error:'FISCAL_PURCHASE_DATE_UNVERIFIED'});
    expect(await snapshot()).toEqual(after);expect(await oldDigest()).toEqual(originalClose);expect(await definition(sig)).toBe(original);expect(await definition(corr)).toBe(correction);
  });
});
