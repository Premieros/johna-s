import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';

const dbUrl = getDbUrl();
const skip = !dbUrl || !['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname);

type RpcResult = { success?: boolean; error?: string; detail?: string; stock_count_id?: string; items_applied?: number };

describe.skipIf(skip)('QA fiscal raw-only stock count scope and atomic revision (local only)', () => {
  let client: pg.Client;
  const branchA = randomUUID();
  const branchB = randomUUID();
  const warehouseA = randomUUID();
  const userA = randomUUID();
  const role = `qa_stock_count_${randomUUID().slice(0, 8)}`;
  const rawA = randomUUID();
  const rawB = randomUUID();
  const productA = randomUUID();

  async function revision(branch: string): Promise<number> {
    return Number((await client.query<{revision:string}>('SELECT revision FROM private.qa_fiscal_raw_count_revision WHERE branch_id=$1',[branch])).rows[0].revision);
  }

  async function asUser<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
    await client.query('SET LOCAL ROLE authenticated');
    try {
      return await fn();
    } finally {
      await client.query('RESET ROLE').catch(() => {});
      await client.query('RESET app.user_id').catch(() => {});
    }
  }

  async function createCount(items: Record<string, unknown>[]): Promise<RpcResult> {
    return asUser(userA, async () => {
      const result = await client.query<{ result: RpcResult }>(
        `SELECT public.create_stock_count($1,$2,'cycle','qa', $3::jsonb) AS result`,
        [branchA, warehouseA, JSON.stringify(items)],
      );
      return result.rows[0].result;
    });
  }

  async function applyCount(stockCountId: string): Promise<RpcResult> {
    return asUser(userA, async () => {
      const result = await client.query<{ result: RpcResult }>(
        `SELECT public.apply_stock_count($1) AS result`,
        [stockCountId],
      );
      return result.rows[0].result;
    });
  }

  beforeAll(async () => {
    client = openDb(dbUrl!);
    await client.connect();
    await client.query('BEGIN');

    await client.query(
      `INSERT INTO public.branches(id,name) VALUES ($1,'Count A'),($2,'Count B')`,
      [branchA, branchB],
    );
    await client.query(
      `INSERT INTO public.roles(role,name_ar,name_en,permissions,scope,is_active)
       VALUES ($1,'جرد اختبار','Stock count QA','["inventory.count.create","inventory.count.approve","inventory.count.reject","inventory.count.apply"]'::jsonb,'global',true)`,
      [role],
    );
    await client.query(`ALTER TABLE public.users DISABLE TRIGGER trg_users_role_guard`);
    await client.query(
      `INSERT INTO public.users(id,email,full_name,role,branch_id,is_active)
       VALUES ($1,$2,'Stock Count QA',$3,$4,true)`,
      [userA, `${randomUUID()}@test.local`, role, branchA],
    );
    await client.query(`ALTER TABLE public.users ENABLE TRIGGER trg_users_role_guard`);
    await client.query(
      `INSERT INTO public.warehouses(id,name,branch_id,is_active) VALUES ($1,'Count WH',$2,true)`,
      [warehouseA, branchA],
    );
    await client.query(
      `INSERT INTO public.raw_materials(id,code,name,branch_id,default_cost,is_active) VALUES
       ($1,$3,'Raw A',$5,4,true),($2,$4,'Raw B',$6,9,true)`,
      [rawA, rawB, `RAW-A-${randomUUID()}`, `RAW-B-${randomUUID()}`, branchA, branchB],
    );
    await client.query(
      `INSERT INTO public.raw_material_inventory(raw_material_id,branch_id,quantity,avg_cost) VALUES ($1,$2,10,4)`,
      [rawA, branchA],
    );
    await client.query(
      `INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type)
       VALUES ($1,$2,$3,'COUNT-RAW-QA',10,4,'opening')`,
      [rawA, branchA, warehouseA],
    );
    // Opening quantity must have matching provenance for historical counts.
    await client.query(`INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,entry_type,reference_type)
      VALUES($1,$2,$3,10,4,40,'adjustment','opening')`,[rawA,branchA,warehouseA]);
    await client.query(
      `INSERT INTO public.products(id,name,sku,barcode,sale_price,cost_price,branch_id,is_active)
       VALUES ($1,'Count Product','COUNT-P','COUNT-P',10,5,$2,true)`,
      [productA, branchA],
    );
    await client.query(
      `INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES ($1,$2,$3,5)`,
      [productA, warehouseA, branchA],
    );
    await client.query(
      `INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,source_type)
       VALUES ($1,$2,$3,'COUNT-PRODUCT-QA',5,5,'opening')`,
      [productA, warehouseA, branchA],
    );
    // QA-only scope revision: entire fixture and the temporary definition roll back.
    await client.query(`
      CREATE TABLE private.qa_fiscal_raw_count_revision(branch_id uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 0 CHECK(revision<2));
      REVOKE ALL ON TABLE private.qa_fiscal_raw_count_revision FROM PUBLIC,anon,authenticated,service_role;
    `);
    await client.query('INSERT INTO private.qa_fiscal_raw_count_revision(branch_id) VALUES($1),($2)',[branchA,branchB]);
    const definition=(await client.query<{definition:string}>("SELECT pg_get_functiondef('public.apply_stock_count(uuid)'::regprocedure) definition")).rows[0].definition;
    const declaration='DECLARE\n  v_count public.stock_counts%ROWTYPE;';
    const firstRead='SELECT *\n      INTO v_count\n      FROM public.stock_counts\n      WHERE id = p_stock_count_id\n      FOR UPDATE;';
    const nativeAuth="IF NOT public.user_may_access_branch(v_count.branch_id) THEN\n      RETURN jsonb_build_object('success', false, 'error', 'BRANCH_MISMATCH');\n    END IF;";
    const delegate='RETURN private.apply_raw_stock_count_last_price(p_stock_count_id);';
    for(const marker of [declaration,firstRead,nativeAuth,delegate])expect(definition.split(marker).length,marker).toBe(2);
    await client.query(definition
      .replace(declaration,declaration+'\n  v_qa_branch uuid;\n  v_qa_result jsonb;')
      .replace(firstRead,`SELECT branch_id INTO v_qa_branch FROM public.stock_counts WHERE id=p_stock_count_id;
      IF v_qa_branch IS NOT NULL AND public.can_permission('inventory.count.apply') AND public.user_may_access_branch(v_qa_branch) THEN
        PERFORM 1 FROM private.qa_fiscal_raw_count_revision WHERE branch_id=v_qa_branch FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'QA_COUNT_SCOPE_ABSENT'; END IF;
      END IF;
      `+firstRead)
      .replace(nativeAuth,nativeAuth+"\n    IF v_qa_branch IS DISTINCT FROM v_count.branch_id THEN RAISE EXCEPTION 'QA_COUNT_SCOPE_CHANGED'; END IF;")
      .replace(delegate,`v_qa_result := private.apply_raw_stock_count_last_price(p_stock_count_id);
      IF COALESCE((v_qa_result->>'success')::boolean,false) THEN
        UPDATE private.qa_fiscal_raw_count_revision SET revision=revision+1 WHERE branch_id=v_count.branch_id;
        IF NOT FOUND THEN RAISE EXCEPTION 'QA_COUNT_SCOPE_ABSENT'; END IF;
      END IF;
      RETURN v_qa_result;`));
  });

  afterAll(async () => {
    if (!client) return;
    await client.query('ROLLBACK').catch(() => {});
    await client.end().catch(() => {});
  });

  it('uses exact backend permissions for approve, reject, and apply', async () => {
    const defs = await client.query<{ name: string; definition: string }>(
      `SELECT p.proname AS name, pg_get_functiondef(p.oid) AS definition
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid=p.pronamespace
       WHERE n.nspname='public'
         AND p.proname IN ('approve_stock_count','reject_stock_count','apply_stock_count')`,
    );
    const byName = new Map(defs.rows.map((row) => [row.name, row.definition]));
    expect(byName.get('approve_stock_count')).toContain('inventory.count.approve');
    expect(byName.get('reject_stock_count')).toContain('inventory.count.reject');
    expect(byName.get('reject_stock_count')).not.toContain('inventory.count.approve');
    expect(byName.get('apply_stock_count')).toContain('inventory.count.apply');
    expect(byName.get('apply_stock_count')).not.toContain('inventory.count.approve');
  });

  it('creates and applies a raw-material count once', async () => {
    const created = await createCount([{ raw_material_id: rawA, counted_quantity: 7, reason: 'physical count' }]);
    expect(created.success).toBe(true);
    expect(created.stock_count_id).toBeTruthy();

    const item = await client.query<{
      product_id: string | null;
      raw_material_id: string | null;
      system_quantity: string;
      counted_quantity: string;
    }>(
      `SELECT product_id,raw_material_id,system_quantity,counted_quantity
       FROM public.stock_count_items WHERE stock_count_id=$1`,
      [created.stock_count_id],
    );
    expect(item.rows[0]).toMatchObject({ product_id: null, raw_material_id: rawA });
    expect(Number(item.rows[0].system_quantity)).toBe(10);
    expect(Number(item.rows[0].counted_quantity)).toBe(7);

    await client.query(`UPDATE public.stock_counts SET status='approved' WHERE id=$1`, [created.stock_count_id]);
    expect(await revision(branchA)).toBe(0);
    expect(await revision(branchB)).toBe(0);
    const applied = await applyCount(created.stock_count_id!);
    expect(applied).toMatchObject({ success: true, items_applied: 1 });
    expect(await revision(branchA)).toBe(1);
    expect(await revision(branchB)).toBe(0);

    const balance = await client.query<{ quantity: string }>(
      `SELECT quantity FROM public.raw_material_inventory WHERE raw_material_id=$1 AND branch_id=$2`,
      [rawA, branchA],
    );
    expect(Number(balance.rows[0].quantity)).toBe(7);

    const retry = await applyCount(created.stock_count_id!);
    expect(retry).toMatchObject({ success: false, error: 'COUNT_NOT_APPROVED' });
    expect(await revision(branchA)).toBe(1);
    const balanceAfterRetry = await client.query<{ quantity: string }>(
      `SELECT quantity FROM public.raw_material_inventory WHERE raw_material_id=$1 AND branch_id=$2`,
      [rawA, branchA],
    );
    expect(Number(balanceAfterRetry.rows[0].quantity)).toBe(7);
  });

  it('rolls back a second raw-only count completely if the final revision cannot advance', async () => {
    const created=await createCount([{raw_material_id:rawA,counted_quantity:8,reason:'QA count correction'}]);
    expect(created.success).toBe(true);
    await client.query("UPDATE public.stock_counts SET status='approved' WHERE id=$1",[created.stock_count_id]);
    const failed=await applyCount(created.stock_count_id!);
    expect(failed).toMatchObject({success:false,error:'TRANSACTION_FAILED'});
    expect(failed.detail).toContain('qa_fiscal_raw_count_revision_revision_check');
    expect(await revision(branchA)).toBe(1);
    expect(await revision(branchB)).toBe(0);
    expect(Number((await client.query<{quantity:string}>('SELECT quantity FROM public.raw_material_inventory WHERE raw_material_id=$1 AND branch_id=$2',[rawA,branchA])).rows[0].quantity)).toBe(7);
    expect((await client.query<{status:string;applied_at:string|null}>('SELECT status,applied_at FROM public.stock_counts WHERE id=$1',[created.stock_count_id])).rows[0]).toEqual({status:'approved',applied_at:null});
    for(const table of ['inventory_ledger','journal_entries']) {
      const count=(await client.query<{n:number}>(`SELECT count(*)::int n FROM public.${table} WHERE reference_id=$1`,[created.stock_count_id])).rows[0].n;
      expect(count,table).toBe(0);
    }
  });
});
