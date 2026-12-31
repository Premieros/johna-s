import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { activateApprovedRawFixture, installApprovedRawWriterFixture } from './approvedRawWriterFixture';

const dbUrl = getDbUrl();
const skip = !dbUrl || !['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname);

describe.skipIf(skip).each(['legacy','approved'] as const)('native inactive trusted return routing (%s)', (engine) => {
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
    await client.query("INSERT INTO public.organizations(id,name,slug) VALUES($1::uuid,'QA correction org',$1::uuid::text),($2::uuid,'QA unrelated org',$2::uuid::text)",[orgId,otherOrgId]);
    await client.query("INSERT INTO public.branches(id,name,organization_id) VALUES($1,'QA correction branch',$3),($2,'QA sibling branch',$4)",[branchId,otherBranchId,orgId,otherOrgId]);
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


  async function purchase(number:string){
    const r=await asAdmin(()=>q<{r:{success:boolean;purchase_id?:string}}>(
      "SELECT public.process_purchase($1,$2,$3,$4,100,0,0,100,100,'cash','completed',NULL,$5::jsonb) r",
      [number,supplierId,branchId,warehouseId,JSON.stringify([{raw_material_id:rawAId,unit_name:'kg',quantity:1,unit_cost:100}])]));
    expect(r[0].r).toMatchObject({success:true});return r[0].r.purchase_id!;
  }
  async function correction(id:string,actor:string){
    return asUser(actor,()=>q<{r:{success:boolean;purchase_id?:string;error?:string}}>(`SELECT public.update_purchase_invoice(
      $1,$2,$3,200,0,0,200,200,'cash','QA correction',$4::jsonb) r`,
      [id,supplierId,warehouseId,JSON.stringify([{raw_material_id:rawAId,unit_name:'kg',quantity:2,unit_cost:100}])]));
  }
  async function state(){
    return (await q(`SELECT
      (SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY id)::text) FROM public.purchases p WHERE branch_id=$1) purchases,
      (SELECT md5(jsonb_agg(to_jsonb(i) ORDER BY i.id)::text) FROM public.purchase_items i JOIN public.purchases p ON p.id=i.purchase_id WHERE p.branch_id=$1) items,
      (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY id)::text) FROM public.inventory_ledger l WHERE branch_id=$1) ledger,
      (SELECT md5(jsonb_agg(to_jsonb(j) ORDER BY id)::text) FROM public.journal_entries j WHERE branch_id=$1) journals,
      (SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY l.id)::text) FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$1) lines,
      (SELECT md5(jsonb_agg(to_jsonb(b) ORDER BY id)::text) FROM public.raw_material_batches b WHERE branch_id=$1) batches,
      (SELECT md5(jsonb_agg(to_jsonb(a) ORDER BY id)::text) FROM public.audit_log a WHERE branch_id=$1) audit,
      (SELECT md5(jsonb_agg(to_jsonb(c) ORDER BY id)::text) FROM public.daily_closes c WHERE branch_id=$1) saved,
      (SELECT md5(jsonb_agg(to_jsonb(p) ORDER BY id)::text) FROM public.purchases p WHERE branch_id=$2) other`,[branchId,otherBranchId]))[0];
  }

  async function direct(id:string,actor=manageUserId){
    return (await asUser(actor,()=>q<{r:{success:boolean;error?:string;detail?:string;fully_returned?:boolean}}>("SELECT public.process_purchase_return($1,NULL,'QA direct return') r",[id])))[0].r;
  }
  async function oldPurchase(){
    const id=await purchase('QA-FROZEN-'+randomUUID());
    await q("UPDATE public.purchases SET created_at=$2 WHERE id=$1",[id,oldStamp]);
    await q("UPDATE public.purchase_items SET created_at=$2 WHERE purchase_id=$1",[id,oldStamp]);
    await q("UPDATE public.inventory_ledger SET created_at=$2 WHERE reference_type='purchase' AND reference_id=$1",[id,oldStamp]);
    await q("UPDATE public.raw_material_batches SET created_at=$2 WHERE source_type='purchase' AND source_id=$1",[id,oldStamp]);
    await q("UPDATE public.inventory_batches SET created_at=$2 WHERE source_type='purchase' AND source_id=$1",[id,oldStamp]);
    await q("UPDATE public.journal_entry_lines l SET created_at=$2 WHERE journal_entry_id IN (SELECT id FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=$1)",[id,oldStamp]);
    await q("UPDATE public.journal_entries SET created_at=$2,entry_date=$3 WHERE reference_type='purchase' AND reference_id=$1",[id,oldStamp,oldDate]);
    return id;
  }
  async function counter(){
    return (await q(`SELECT
      (SELECT evidence_revision::int FROM private.fiscal_period_registry WHERE branch_id=$1) revision,
      (SELECT count(*)::int FROM private.fiscal_purchase_correction_source WHERE branch_id=$1) corrections,
      (SELECT count(*)::int FROM private.fiscal_standalone_return_receipt WHERE branch_id=$1 ) return_receipts,
      (SELECT count(*)::int FROM private.fiscal_standalone_return_admission a JOIN private.fiscal_standalone_return_receipt r USING(operation_id) WHERE r.branch_id=$1) admissions`,[branchId]))[0];
  }
  it('inactive legacy behavior; active pre-receipt return revision once and rollback; post-receipt no-ID refusal and trusted correction-only leaf',async()=>{
    expect((await q("SELECT private.fiscal_standalone_return_route_source_current() ok"))[0]).toEqual({ok:true});
    for(const signature of ['private.fiscal_standalone_return_route_source_current()','private.fiscal_standalone_return_routing_active(uuid)',
     'private.fiscal_standalone_return_legacy_enter(uuid,uuid)','private.fiscal_standalone_return_legacy_touch(uuid,numeric,jsonb)',
     'private.fiscal_standalone_return_leaf(uuid,jsonb,text)']){
     expect((await q("SELECT has_function_privilege('authenticated',$1,'EXECUTE') auth,has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('service_role',$1,'EXECUTE') service",[signature]))[0]).toEqual({auth:false,anon:false,service:false});
    }
    expect((await q("SELECT private.fiscal_standalone_return_routing_active($1) active",[branchId]))[0]).toEqual({active:false});
    const legacy=await purchase('QA-INACTIVE-'+randomUUID());
    expect(await direct(legacy)).toMatchObject({success:true,fully_returned:true});expect(await rawQty(rawAId)).toBe(0);
    await client.query("SET LOCAL TIME ZONE 'Africa/Cairo'");
    await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time','00:00','00:00') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode=EXCLUDED.business_day_mode,business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branchId]);
    const day=(await q<{d:string}>('SELECT private.current_fixed_business_date($1,now())::text d',[branchId]))[0].d;
    await q("INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,$2::date::timestamp AT TIME ZONE 'Africa/Cairo') ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at",[branchId,day]);
    expect((await q<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[orgId,branchId]))[0].d).toBe(day);
    await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)",[branchId,orgId,oldDate,otherBranchId,otherOrgId]);
    const toggle=async(fn:string,on:boolean)=>q("CREATE OR REPLACE FUNCTION private."+fn+"(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT "+(on?'true':'false')+" $$");
    await toggle('fiscal_stage_ready',true);await toggle('fiscal_standalone_return_ready',true);
    const pre=await purchase('QA-PRE-RECEIPT-'+randomUUID());
    expect(await direct(pre)).toMatchObject({success:true,fully_returned:true});
    expect(await rawQty(rawAId)).toBe(0);expect(await counter()).toEqual({revision:1,corrections:0,return_receipts:0,admissions:0});
    // Native canonical helper failure after the old item mirror write must
    // be atomic on active pre-receipt legacy route. Disposable fault only.
    await client.query('SAVEPOINT legacy_fault_fixture');
    try{
      const failing=await purchase('QA-PRE-FAIL-'+randomUUID()),before=await state(),qty=await rawQty(rawAId);
      const helper=(await q<{d:string}>("SELECT pg_get_functiondef('public._raw_remove_fifo(uuid,uuid,numeric,text,text,uuid,text,uuid)'::regprocedure) d"))[0].d;
      const altered=helper.replace(/AS \$function\$[\s\S]*?\$function\$/,()=> "AS $function$ BEGIN RETURN jsonb_build_object('success',false,'error','QA_LEGACY_RETURN_FAILURE'); END; $function$");
      expect(altered).not.toBe(helper);await client.query(altered);
      const refused=await direct(failing);expect(refused,JSON.stringify(refused)).toMatchObject({success:false});
      expect(await state()).toEqual(before);expect(await rawQty(rawAId)).toBe(qty);
      expect(await counter()).toEqual({revision:1,corrections:0,return_receipts:0,admissions:0});
    }finally{await client.query('ROLLBACK TO SAVEPOINT legacy_fault_fixture');await client.query('RELEASE SAVEPOINT legacy_fault_fixture');}
    // Pre-receipt trusted correction must use leaf, not double-touch direct route.
    await toggle('fiscal_purchase_correction_ready',true);
    await client.query('SAVEPOINT pre_correction_fixture');
    try{
      const p=await purchase('QA-PRE-CORRECTION-'+randomUUID()),qty=await rawQty(rawAId);
      expect((await correction(p,manageUserId))[0].r).toMatchObject({success:true});
      expect(await rawQty(rawAId)).toBe(qty+1000);expect(await counter()).toEqual({revision:2,corrections:1,return_receipts:0,admissions:0});
    }finally{await client.query('ROLLBACK TO SAVEPOINT pre_correction_fixture');await client.query('RELEASE SAVEPOINT pre_correction_fixture');}
    await toggle('fiscal_purchase_correction_ready',false);
    const older=await oldPurchase(),newer=await purchase('QA-POST-CORRECTION-'+randomUUID());
    const request=randomUUID(),capture=randomUUID(),boundary={[branchId]:{window_end:'2026-09-02T01:00:00Z'}};
    await q("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,orgId,request,userId,oldDate,{[branchId]:1},boundary]);
    await q("INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,'{}','{}')",[orgId,capture,request,userId,oldDate,{[branchId]:1},boundary]);
    await q("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4)",[branchId,oldDate,'2026-09-02T01:00:00Z',{success:true,business_day_mode:'fixed_time',window_start:'2026-09-01T06:00:00Z',window_end:'2026-09-02T01:00:00Z',cash_after_outflows:0,payment_methods:[]}]);
    const frozen=await state(),qty=await rawQty(rawAId);
    expect(await direct(older,viewUserId)).toMatchObject({success:false,error:'NOT_ALLOWED'});
    expect(await direct(older,otherBranchManageUserId)).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
    for(const p of [older,newer])expect(await direct(p)).toMatchObject({success:false,error:'FISCAL_RETURN_OPERATION_ID_REQUIRED'});
    await client.query('SAVEPOINT not_ready_correction');
    try{await expect(correction(newer,manageUserId)).rejects.toThrow(/FISCAL_PURCHASE_CORRECTION_NOT_READY/);}
    finally{await client.query('ROLLBACK TO SAVEPOINT not_ready_correction');await client.query('RELEASE SAVEPOINT not_ready_correction');}
    expect(await state()).toEqual(frozen);expect(await rawQty(rawAId)).toBe(qty);
    expect(await counter()).toEqual({revision:1,corrections:0,return_receipts:0,admissions:0});
    await toggle('fiscal_purchase_correction_ready',true);
    await client.query('SAVEPOINT old_correction');
    try{await expect(correction(older,manageUserId)).rejects.toThrow(/FISCAL_PROSPECTIVE_PERIOD_FROZEN/);}
    finally{await client.query('ROLLBACK TO SAVEPOINT old_correction');await client.query('RELEASE SAVEPOINT old_correction');}
    expect(await state()).toEqual(frozen);expect(await rawQty(rawAId)).toBe(qty);
    const result=await correction(newer,manageUserId);expect(result[0].r).toMatchObject({success:true});
    expect(await rawQty(rawAId)).toBe(qty+1000);expect(await counter()).toEqual({revision:2,corrections:1,return_receipts:0,admissions:0});
    expect((await q("SELECT previous_purchase_id,replacement_purchase_id,effective_date::text d FROM private.fiscal_purchase_correction_source WHERE previous_purchase_id=$1",[newer]))[0]).toMatchObject({previous_purchase_id:newer,replacement_purchase_id:result[0].r.purchase_id,d:day});
    expect((await state()).saved).toBe(frozen.saved);expect((await state()).other).toBe(frozen.other);
    expect((await q("SELECT private.fiscal_standalone_return_route_source_current() ok"))[0]).toEqual({ok:true});
  });
});