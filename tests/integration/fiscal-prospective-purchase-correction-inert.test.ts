import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { activateApprovedRawFixture, installApprovedRawWriterFixture } from './approvedRawWriterFixture';

const dbUrl = getDbUrl();
const skip = !dbUrl || !['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname);

describe.skipIf(skip).each(['legacy','approved'] as const)('QA prospective correction guard, rollback-only (%s)', (engine) => {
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
  it('uses actual original-date correction path, shared registry guard, immutable old snapshot and same-day valid correction',async()=>{
    const oldId=await purchase('QA-OLD-'+randomUUID());
    // Same synthetic original-date fixture used by existing canonical correction test.
    await q("UPDATE public.purchases SET created_at=$2 WHERE id=$1",[oldId,oldStamp]);
    await q("UPDATE public.purchase_items SET created_at=$2 WHERE purchase_id=$1",[oldId,oldStamp]);
    await q("UPDATE public.inventory_ledger SET created_at=$2 WHERE reference_type='purchase' AND reference_id=$1",[oldId,oldStamp]);
    await q("UPDATE public.raw_material_batches SET created_at=$2 WHERE source_type='purchase' AND source_id=$1",[oldId,oldStamp]);
    await q("UPDATE public.inventory_batches SET created_at=$2 WHERE source_type='purchase' AND source_id=$1",[oldId,oldStamp]);
    await q("UPDATE public.journal_entry_lines l SET created_at=$2 WHERE journal_entry_id IN (SELECT id FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=$1)",[oldId,oldStamp]);
    await q("UPDATE public.journal_entries SET created_at=$2,entry_date=$3 WHERE reference_type='purchase' AND reference_id=$1",[oldId,oldStamp,oldDate]);
    const sig="public.update_purchase_invoice(uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,jsonb)";
    const d=(await q<{definition:string}>("SELECT pg_get_functiondef($1::regprocedure) definition",[sig]))[0].definition;
    const lockMarker="  SELECT *\n  INTO v_purchase\n  FROM public.purchases\n  WHERE id = p_purchase_id\n  FOR UPDATE;";
    const sourceMarker="  v_original_entry_date := COALESCE(\n    v_original_entry_date,\n    (v_original_created_at AT TIME ZONE 'Africa/Cairo')::date\n  );";
    expect(d.split(lockMarker)).toHaveLength(2);expect(d.split(sourceMarker)).toHaveLength(2);
    expect(d.indexOf("PURCHASE_EDIT_STATUS_NOT_ALLOWED")).toBeLessThan(d.indexOf(lockMarker));
    expect(d.indexOf(sourceMarker)).toBeLessThan(d.indexOf('v_return := public.process_purchase_return('));
    const before=await state();
    // Actual unchanged baseline: historic date correction succeeds before prospective protection.
    await client.query('SAVEPOINT baseline_correction');
    try {
      const result=await correction(oldId,userId);expect(result[0].r).toMatchObject({success:true});
      expect((await q<{d:string}>("SELECT DISTINCT entry_date::text d FROM public.journal_entries WHERE reference_id=$1 AND reference_type='purchase'",[result[0].r.purchase_id])).map(x=>x.d)).toEqual([oldDate]);
      expect(await state()).not.toEqual(before);
    }finally{await client.query('ROLLBACK TO SAVEPOINT baseline_correction');await client.query('RELEASE SAVEPOINT baseline_correction');}
    expect(await state()).toEqual(before);
    // Synthetic private metadata, not a trusted owner confirmation. The #749
    // separate actual receipt test proves that transaction independently.
    await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)",[branchId,orgId,oldDate,otherBranchId,otherOrgId]);
    // Overlay is rollback-only test feasibility, never installed by migrations.
    // Common ordered registry lock before any invoice row lock, then recheck
    // original journal date and receipt boundary before reversal.
    const patched=d.replace("  v_purchase public.purchases%ROWTYPE;","  v_purchase public.purchases%ROWTYPE;\n  qa_org uuid; qa_branch uuid; qa_locked jsonb;")
      .replace(lockMarker,`  qa_branch:=v_purchase.branch_id;
  SELECT organization_id INTO qa_org FROM public.branches WHERE id=qa_branch;
  qa_locked:=private.fiscal_scope_revisions(qa_org,ARRAY[v_purchase.branch_id]);
  IF qa_locked IS NULL THEN RAISE EXCEPTION 'QA_CORRECTION_SCOPE_UNKNOWN'; END IF;
`+lockMarker)
      .replace(sourceMarker,`  IF v_purchase.branch_id IS DISTINCT FROM qa_branch THEN RAISE EXCEPTION 'QA_CORRECTION_SCOPE_CHANGED'; END IF;
  IF v_original_entry_date IS NULL AND EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.organization_id=qa_org)
  THEN RAISE EXCEPTION 'QA_CORRECTION_ORIGINAL_DATE_UNKNOWN'; END IF;
`+sourceMarker+`
  PERFORM private.fiscal_assert_open_date(qa_org,v_purchase.branch_id,v_original_entry_date);
  IF EXISTS(SELECT 1 FROM private.fiscal_prospective_receipt r WHERE r.organization_id=qa_org
      AND r.final_boundaries ? v_purchase.branch_id::text
      AND v_original_created_at < (r.final_boundaries->v_purchase.branch_id::text->>'window_end')::timestamptz)
  THEN RAISE EXCEPTION 'FISCAL_PROSPECTIVE_PERIOD_FROZEN'; END IF;`);
    await client.query(patched);
    const request=randomUUID(),capture=randomUUID(),receipt=randomUUID(),boundary={[branchId]:{window_end:'2026-09-02T01:00:00Z'}};
    await q("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,orgId,request,userId,oldDate,{[branchId]:0},boundary]);
    await q("INSERT INTO private.fiscal_prospective_receipt(id,organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'{}','{}')",[receipt,orgId,capture,request,userId,oldDate,{[branchId]:0},boundary]);
    await q("INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4)",[branchId,oldDate,'2026-09-02T01:00:00Z',{success:true,business_day_mode:'fixed_time',window_start:'2026-09-01T06:00:00Z',window_end:'2026-09-02T01:00:00Z',cash_after_outflows:0,payment_methods:[]}]);
    const frozen=await state(),qty=await rawQty(rawAId);
    expect((await correction(oldId,viewUserId))[0].r).toMatchObject({success:false,error:'NOT_ALLOWED'});
    expect((await correction(oldId,otherBranchManageUserId))[0].r).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
    await client.query('SAVEPOINT refused_old');
    try{await expect(correction(oldId,manageUserId)).rejects.toThrow(/FISCAL_PROSPECTIVE_PERIOD_FROZEN/);}
    finally{await client.query('ROLLBACK TO SAVEPOINT refused_old');await client.query('RELEASE SAVEPOINT refused_old');}
    expect(await state()).toEqual(frozen);expect(await rawQty(rawAId)).toBe(qty);
    const newer=await purchase('QA-NEW-'+randomUUID());
    const afterPurchase=await rawQty(rawAId);
    const result=await correction(newer,manageUserId);expect(result[0].r).toMatchObject({success:true});
    expect(await rawQty(rawAId)).toBe(afterPurchase+1000);
    expect((await state()).saved).toBe(frozen.saved);expect((await state()).other).toBe(frozen.other);
  });
});