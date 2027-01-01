import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { activateApprovedRawFixture, installApprovedRawWriterFixture } from './approvedRawWriterFixture';

const dbUrl = getDbUrl();
const skip = !dbUrl || !['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname);

describe.skipIf(skip).each(['legacy','approved'] as const)('native inactive standalone return receipt (%s)', (engine) => {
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
  const orgId=randomUUID(),otherOrgId=randomUUID();
  const oldStamp='2026-09-01T09:30:00Z',oldDate='2026-09-01';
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

  async function asUser<T>(actorId: string, fn: () => Promise<T>): Promise<T> {
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [actorId]);
    await client.query(`SET LOCAL ROLE authenticated`);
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


  type ReturnResult={success:boolean;purchase_id?:string;returned_amount?:number;fully_returned?:boolean;error?:string;detail?:string;return_id?:string;journal_id?:string;operation_id?:string};
  async function oldPurchase(number:string){
    const result=await asAdmin(()=>q<{r:{success:boolean;purchase_id?:string}}>(
      "SELECT public.process_purchase($1,$2,$3,$4,100,0,0,100,0,'credit','completed',NULL,$5::jsonb) r",
      [number,supplierId,branchId,warehouseId,JSON.stringify([{raw_material_id:rawAId,unit_name:'kg',quantity:1,unit_cost:100}])]));
    expect(result[0].r).toMatchObject({success:true});const id=result[0].r.purchase_id!;
    // Existing canonical test pattern: establish synthetic previously recorded purchase date.
    await q("UPDATE public.purchases SET created_at=$2 WHERE id=$1",[id,oldStamp]);
    await q("UPDATE public.purchase_items SET created_at=$2 WHERE purchase_id=$1",[id,oldStamp]);
    await q("UPDATE public.inventory_ledger SET created_at=$2 WHERE reference_type='purchase' AND reference_id=$1",[id,oldStamp]);
    await q("UPDATE public.raw_material_batches SET created_at=$2 WHERE source_type='purchase' AND source_id=$1",[id,oldStamp]);
    await q("UPDATE public.inventory_batches SET created_at=$2 WHERE source_type='purchase' AND source_id=$1",[id,oldStamp]);
    await q("UPDATE public.journal_entry_lines SET created_at=$2 WHERE journal_entry_id IN (SELECT id FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=$1)",[id,oldStamp]);
    await q("UPDATE public.journal_entries SET created_at=$2,entry_date=$3 WHERE reference_type='purchase' AND reference_id=$1",[id,oldStamp,oldDate]);
    const item=(await q<{id:string}>("SELECT id FROM public.purchase_items WHERE purchase_id=$1",[id]))[0].id;
    return {id,item,number};
  }
  async function directReturn(p:{id:string;item:string},quantity:number,actor=manageUserId){
    return (await asUser(actor,()=>q<{r:ReturnResult}>("SELECT public.process_purchase_return($1,$2::jsonb,$3) r",
      [p.id,JSON.stringify([{purchase_item_id:p.item,quantity}]),'QA standalone return'])))[0].r;
  }
  async function returned(p:{id:string;item:string}){
    return (await q<{amount:string;qty:string;paid:string;status:string}>(`SELECT p.returned_amount::text amount,i.returned_quantity::text qty,p.paid_amount::text paid,p.status
       FROM public.purchases p JOIN public.purchase_items i ON i.purchase_id=p.id WHERE p.id=$1 AND i.id=$2`,[p.id,p.item]))[0];
  }
  async function originalJournal(p:{id:string}){
    return (await q("SELECT jsonb_agg(to_jsonb(j) ORDER BY id) original FROM public.journal_entries j WHERE reference_type='purchase' AND reference_id=$1",[p.id]))[0];
  }
  async function returnJournals(p:{number:string}){
    return q<{id:string;d:string;reference_id:string|null;net:string;ap:string}>(`SELECT j.id,j.entry_date::text d,j.reference_id,
      ROUND(SUM(l.debit-l.credit),2)::text net,
      ROUND(COALESCE(SUM(l.debit-l.credit) FILTER(WHERE l.account_id=public.resolve_account_key($1,'ap')),0),2)::text ap
      FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
      WHERE j.branch_id=$1 AND j.reference_type='purchase_return' AND j.reference_number=$2
      GROUP BY j.id,j.entry_date,j.reference_id ORDER BY j.id`,[branchId,p.number]);
  }
  async function setStart(start:string){
    await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time',$2::time,'23:59:59') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode='fixed_time',business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branchId,start]);
    return (await q<{d:string;calendar:string}>("SELECT private.current_fixed_business_date($1,now())::text d,(now() AT TIME ZONE 'Africa/Cairo')::date::text calendar",[branchId]))[0];
  }


  type Receipt={success:boolean;error?:string;replay?:boolean;operation_id?:string;journal_id?:string;ledger_ids?:string[];committed_revision?:number;result?:ReturnResult};
  async function issue(p:{id:string;item:string},key:string|null,quantity:number,actor=manageUserId){
    await q("SELECT set_config('app.user_id',$1,true)",[actor]);
    try{return (await q<{r:Receipt}>("SELECT private.fiscal_execute_standalone_return($1,$2,$3::jsonb,'QA receipt') r",
     [key,p.id,JSON.stringify([{purchase_item_id:p.item,quantity}])]))[0].r;}
    finally{await q('RESET app.user_id').catch(()=>{});}
  }
  async function stateFor(start:string){
    const d=await setStart(start);
    await q(`INSERT INTO public.business_day_state(branch_id,business_date,started_at)
     VALUES($1,$2,($2::date::timestamp+$3::time) AT TIME ZONE 'Africa/Cairo')
     ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[branchId,d.d,start]);
    return (await q<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[orgId,branchId]))[0].d;
  }
  async function rev(){return Number((await q<{n:string}>('SELECT evidence_revision::text n FROM private.fiscal_period_registry WHERE branch_id=$1',[branchId]))[0].n);}
  async function receiptCount(){return (await q<{n:number}>('SELECT count(*)::int n FROM private.fiscal_standalone_return_receipt WHERE branch_id=$1',[branchId]))[0].n;}
  it('actual inactive migration keeps legacy leaf unchanged and isolated receipt exact under owned synthetic stage',async()=>{
    const calendar=(await q<{d:string}>('SELECT CURRENT_DATE::text d'))[0].d;
    const day=await stateFor('00:00');
    if(day!==calendar)expect(await stateFor('23:59:59.999999')).toBe(calendar);
    const publicSig='public.process_purchase_return(uuid,jsonb,text)',leafSig='private.fiscal_standalone_return_leaf(uuid,jsonb,text)';
    const definition=async(sig:string)=>(await q<{d:string}>("SELECT pg_get_functiondef($1::regprocedure) d",[sig]))[0].d;
    const originalDef=await definition(publicSig),cloneDef=await definition(leafSig);
    // Exact pinned original private leaf remains unchanged; public now has only the verified inactive routing transformation.
    expect((await q("SELECT md5(pg_get_functiondef($1::regprocedure)) d",[leafSig]))[0].d).toBe('0b17abba231d69be106b6c255c189565');
    expect(cloneDef.replace("CREATE OR REPLACE FUNCTION private.fiscal_standalone_return_leaf(","CREATE OR REPLACE FUNCTION public.process_purchase_return(")).not.toBe(originalDef);
    expect((await q('SELECT private.fiscal_standalone_return_route_source_current() ok'))[0]).toEqual({ok:true});
    for(const sig of [leafSig,'private.fiscal_execute_standalone_return(uuid,uuid,jsonb,text)','private.fiscal_standalone_return_ready(uuid)']){
      expect((await q("SELECT has_function_privilege('authenticated',$1,'EXECUTE') auth,has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('service_role',$1,'EXECUTE') service",[sig]))[0]).toEqual({auth:false,anon:false,service:false});
    }
    expect((await q("SELECT has_table_privilege('authenticated','private.fiscal_standalone_return_receipt','SELECT') auth,has_table_privilege('anon','private.fiscal_standalone_return_receipt','INSERT') anon,has_table_privilege('service_role','private.fiscal_standalone_return_receipt','SELECT') service"))[0]).toEqual({auth:false,anon:false,service:false});
    const legacy=await oldPurchase('QA-LEGACY-INACTIVE-'+randomUUID());
    expect(await issue(legacy,randomUUID(),1)).toMatchObject({success:false,error:'FISCAL_STANDALONE_RETURN_NOT_READY'});
    expect(await directReturn(legacy,1)).toMatchObject({success:true,fully_returned:true});
    expect(await rawQty(rawAId)).toBe(0);expect(await receiptCount()).toBe(0);
    expect(await definition(publicSig)).toBe(originalDef);
    const p=await oldPurchase('QA-RECEIPT-'+randomUUID()),origin=await originalJournal(p);
    const saved=(await q<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
      VALUES($1,$2,'closed',$3,$3,$4) RETURNING id`,[branchId,oldDate,'2026-09-02T01:00:00Z',{success:true,business_day_mode:'fixed_time',window_start:'2026-09-01T06:00:00Z',window_end:'2026-09-02T01:00:00Z',cash_after_outflows:0,payment_methods:[],qa_supplier_due:100}]))[0].id;
    const snapshot=async()=>(await q("SELECT md5(to_jsonb(c)::text) hash FROM public.daily_closes c WHERE id=$1",[saved]))[0];
    const oldSnapshot=await snapshot();
    await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)",[branchId,orgId,oldDate,otherBranchId,otherOrgId]);
    const capture=randomUUID(),request=randomUUID();
    const boundary={[branchId]:{window_end:'2026-09-02T01:00:00Z'}};
    await q("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,orgId,request,userId,oldDate,{[branchId]:0},boundary]);
    await q("INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,'{}','{}')",[orgId,capture,request,userId,oldDate,{[branchId]:0},boundary]);
    // Owned synthetic test only: activate both readiness gates transaction-locally.
    for(const fn of ['fiscal_stage_ready','fiscal_standalone_return_ready'])await q("CREATE OR REPLACE FUNCTION private."+fn+"(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT true $$");
    const key1=randomUUID(),key2=randomUUID(),before=await returned(p);
    expect(await issue(p,null,.25)).toMatchObject({success:false,error:'FISCAL_RETURN_OPERATION_ID_REQUIRED'});
    expect(await issue(p,key1,.25,viewUserId)).toMatchObject({success:false,error:'NOT_ALLOWED'});
    expect(await issue(p,key1,.25,otherBranchManageUserId)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
    expect(await returned(p)).toEqual(before);expect(await rev()).toBe(0);
    const first=await issue(p,key1,.25);expect(first).toMatchObject({success:true,replay:false,operation_id:key1,committed_revision:1});
    expect(first.journal_id).toBeTruthy();expect(first.ledger_ids?.length).toBeGreaterThan(0);
    expect(await rawQty(rawAId)).toBe(750);expect(await rev()).toBe(1);
    const mirrors=await returned(p),journals=await returnJournals(p);
    expect(await issue(p,key1,.25)).toEqual({...first,replay:true});
    expect(await issue(p,key1,.75)).toMatchObject({success:false,error:'FISCAL_RETURN_OPERATION_CONFLICT'});
    expect(await issue(p,key1,.25,userId)).toMatchObject({success:false,error:'FISCAL_RETURN_OPERATION_CONFLICT'});
    expect(await returned(p)).toEqual(mirrors);expect(await returnJournals(p)).toEqual(journals);expect(await rev()).toBe(1);
    const second=await issue(p,key2,.25);expect(second).toMatchObject({success:true,replay:false,operation_id:key2,committed_revision:2});
    expect(second.journal_id).not.toBe(first.journal_id);expect(second.ledger_ids?.every(x=>!first.ledger_ids?.includes(x))).toBe(true);
    expect(await rawQty(rawAId)).toBe(500);
    expect((await returnJournals(p)).map(j=>Number(j.ap)).sort()).toEqual([25,25]);expect(await receiptCount()).toBe(2);expect(await rev()).toBe(2);
    expect(await originalJournal(p)).toEqual(origin);expect(await snapshot()).toEqual(oldSnapshot);
    await client.query('SAVEPOINT immutable_receipt');
    try{await expect(q("UPDATE private.fiscal_standalone_return_receipt SET request='{}' WHERE operation_id=$1",[key1])).rejects.toThrow();}
    finally{await client.query('ROLLBACK TO SAVEPOINT immutable_receipt');await client.query('RELEASE SAVEPOINT immutable_receipt');}
    const beforeFailure=await returned(p),journalsBeforeFailure=await returnJournals(p);
    await client.query('SAVEPOINT failed_receipt');
    try{
      await q(`CREATE FUNCTION private.qa_fiscal_standalone_return_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS $f$
        BEGIN RAISE EXCEPTION 'QA_RETURN_RECEIPT_INSERT_FAILURE'; END $f$;
        CREATE TRIGGER qa_return_receipt_failure BEFORE INSERT ON private.fiscal_standalone_return_receipt FOR EACH ROW EXECUTE FUNCTION private.qa_fiscal_standalone_return_receipt_failure();`);
      await expect(issue(p,randomUUID(),.25)).rejects.toThrow(/QA_RETURN_RECEIPT_INSERT_FAILURE/);
    }finally{await client.query('ROLLBACK TO SAVEPOINT failed_receipt');await client.query('RELEASE SAVEPOINT failed_receipt');}
    expect(await returned(p)).toEqual(beforeFailure);expect(await returnJournals(p)).toEqual(journalsBeforeFailure);expect(await rawQty(rawAId)).toBe(500);expect(await rev()).toBe(2);expect(await receiptCount()).toBe(2);
    expect(await snapshot()).toEqual(oldSnapshot);
    const mismatchStart=(await q<{d:string}>("SELECT private.current_fixed_business_date($1,now())::text d",[branchId]))[0].d===calendar?'23:59:59.999999':'00:00';
    await client.query('SAVEPOINT direct_config_refused');
    try{await expect(stateFor(mismatchStart)).rejects.toThrow(/FISCAL_BUSINESS_DAY_CONFIG_VERSION_REQUIRED/);}
    finally{await client.query('ROLLBACK TO SAVEPOINT direct_config_refused');await client.query('RELEASE SAVEPOINT direct_config_refused');}
    // Disposable corruption fixture only: the direct trigger stays installed,
    // and the native writer must independently reject a contradictory date.
    await client.query('ALTER TABLE public.branch_settings DISABLE TRIGGER fiscal_direct_business_settings_guard');
    const mismatch=await stateFor(mismatchStart);
    await client.query('ALTER TABLE public.branch_settings ENABLE TRIGGER fiscal_direct_business_settings_guard');
    expect(mismatch).not.toBe(calendar);
    expect(await issue(p,randomUUID(),.25)).toMatchObject({success:false,error:'FISCAL_RETURN_DATE_UNVERIFIED'});
    expect(await returned(p)).toEqual(beforeFailure);expect(await rawQty(rawAId)).toBe(500);
    expect(await receiptCount()).toBe(2);expect(await rev()).toBe(2);expect(await definition(publicSig)).toBe(originalDef);
    expect(await originalJournal(p)).toEqual(origin);expect(await snapshot()).toEqual(oldSnapshot);
  });
});