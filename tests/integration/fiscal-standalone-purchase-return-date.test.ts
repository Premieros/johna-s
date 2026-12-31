import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { activateApprovedRawFixture, installApprovedRawWriterFixture } from './approvedRawWriterFixture';

const dbUrl = getDbUrl();
const skip = !dbUrl || !['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname);

describe.skipIf(skip).each(['legacy','approved'] as const)('QA standalone purchase return date/identity (%s)', (engine) => {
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
  it('actual standalone partial returns alter old mirrors but preserve original journal and saved report; effective-date mismatch remains explicit',async()=>{
    const period=await setStart('00:00');
    const p=await oldPurchase('QA-RETURN-'+randomUUID()),original=await originalJournal(p);
    expect(await rawQty(rawAId)).toBe(1000);
    const saved=(await q<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
      VALUES($1,$2,'closed',$3,$3,$4) RETURNING id`,[branchId,oldDate,'2026-09-02T01:00:00Z',{success:true,business_day_mode:'fixed_time',window_start:'2026-09-01T06:00:00Z',window_end:'2026-09-02T01:00:00Z',cash_after_outflows:0,payment_methods:[],qa_supplier_due:100}]))[0].id;
    const snap=async()=>(await q("SELECT md5(to_jsonb(c)::text) hash FROM public.daily_closes c WHERE id=$1",[saved]))[0];
    const before=await snap(),oldRow=await returned(p);
    expect((await directReturn(p,.25,viewUserId)).success).toBe(false);
    expect((await directReturn(p,.25,otherBranchManageUserId)).success).toBe(false);
    expect(await returned(p)).toEqual(oldRow);
    const first=await directReturn(p,.25);expect(first).toMatchObject({success:true,purchase_id:p.id,fully_returned:false});
    expect(first.return_id).toBeUndefined();expect(first.journal_id).toBeUndefined();expect(first.operation_id).toBeUndefined();expect(Number(first.returned_amount)).toBe(25);
    expect(await rawQty(rawAId)).toBe(750);
    const prior=(await returnJournals(p));
    expect(prior).toHaveLength(1);expect(Number(prior[0].net)).toBe(0);expect(Number(prior[0].ap)).toBe(25);
    expect(prior[0].d).not.toBe(oldDate);
    const second=await directReturn(p,.75);expect(second).toMatchObject({success:true,purchase_id:p.id,fully_returned:true});
    expect(second.return_id).toBeUndefined();expect(second.journal_id).toBeUndefined();expect(second.operation_id).toBeUndefined();expect(Number(second.returned_amount)).toBe(75);
    expect(await rawQty(rawAId)).toBe(0);
    const final=await returned(p);expect([Number(final.amount),Number(final.qty),Number(final.paid),final.status]).toEqual([100,1,0,'returned']);
    const journals=await returnJournals(p);expect(journals).toHaveLength(2);
    expect(journals.map(j=>Number(j.ap)).sort((a,b)=>a-b)).toEqual([25,75]);
    expect(journals.every(j=>Number(j.net)===0&&j.d===prior[0].d)).toBe(true);
    const ledger=await q<{id:string;reference_id:string}>("SELECT id,reference_id FROM public.inventory_ledger WHERE branch_id=$1 AND reference_type='purchase_return' AND reference_id=$2 ORDER BY id",[branchId,p.id]);
    expect(ledger.length).toBeGreaterThanOrEqual(2);expect(ledger.every(x=>x.reference_id===p.id)).toBe(true);
    expect((await directReturn(p,.25)).success).toBe(false);
    expect(await returnJournals(p)).toEqual(journals);expect(await snap()).toEqual(before);expect(await originalJournal(p)).toEqual(original);
    // Return writer date must not be assumed to equal configured work date.
    // Choose a real fixed-time start yielding a different work date from the
    // first observed journal date (transaction now remains fixed).
    const different=await setStart(prior[0].d===period.calendar?'23:59:59.999999':'00:00');
    expect(different.d).not.toBe(prior[0].d);
    const p2=await oldPurchase('QA-OVERNIGHT-RETURN-'+randomUUID());
    const p2Original=await originalJournal(p2);
    expect(await directReturn(p2,1)).toMatchObject({success:true,fully_returned:true});
    const overnight=await returnJournals(p2);expect(overnight).toHaveLength(1);
    expect(overnight[0].d).toBe(prior[0].d);expect(overnight[0].d).not.toBe(different.d);
    expect(await originalJournal(p2)).toEqual(p2Original);expect(await snap()).toEqual(before);
    expect(await rawQty(rawAId)).toBe(0);

    // Rollback-only guard proof on exact current canonical standalone return.
    // Refuse misaligned current date instead of changing journal date.
    const sig='public.process_purchase_return(uuid,jsonb,text)';
    const definition=(await q<{d:string}>("SELECT pg_get_functiondef($1::regprocedure) d",[sig]))[0].d;
    const writer=(await q<{d:string}>("SELECT pg_get_functiondef('public._post_journal_entry(uuid,text,uuid,text,text,jsonb)'::regprocedure) d"))[0].d;
    expect(writer).toContain('CURRENT_DATE'); // not an inferred period date
    const validated='    -- ===== VALIDATION PHASE =====';
    expect(definition.split(validated)).toHaveLength(2);
    expect(definition.indexOf('BRANCH_MISMATCH')).toBeLessThan(definition.indexOf(validated));
    await client.query(definition.replace(validated,`    IF private.current_fixed_business_date(v_purchase.branch_id,now()) IS DISTINCT FROM CURRENT_DATE
      THEN RETURN jsonb_build_object('success',false,'error','QA_FISCAL_RETURN_DATE_UNVERIFIED'); END IF;
`+validated));
    const p3=await oldPurchase('QA-MISALIGNED-REFUSE-'+randomUUID());
    const oldP3=await returned(p3),originalP3=await originalJournal(p3),qtyP3=await rawQty(rawAId);
    const ledgerP3=await q("SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY id)::text) hash FROM public.inventory_ledger l WHERE branch_id=$1",[branchId]);
    const refused=await directReturn(p3,1);expect(refused).toMatchObject({success:false,error:'QA_FISCAL_RETURN_DATE_UNVERIFIED'});
    expect(await returned(p3)).toEqual(oldP3);expect(await rawQty(rawAId)).toBe(qtyP3);
    expect(await returnJournals(p3)).toEqual([]);expect(await originalJournal(p3)).toEqual(originalP3);expect(await snap()).toEqual(before);
    expect(await q("SELECT md5(jsonb_agg(to_jsonb(l) ORDER BY id)::text) hash FROM public.inventory_ledger l WHERE branch_id=$1",[branchId])).toEqual(ledgerP3);

  });
});