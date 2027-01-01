import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { attachRawComponentToUnit } from './componentTestFixtures';

const dbUrl = getDbUrl();
const skip = !dbUrl;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type SaleResult = {
  success?: boolean;
  error?: string;
  sale_id?: string;
  invoice_number?: string;
  idempotent_replay?: boolean;
  split?: boolean;
  payment_count?: number;
};

describe.skipIf(skip)('POS durable sale idempotency', () => {
  let admin: pg.Client;
  let sessionA: pg.Client;
  let sessionB: pg.Client;

  const orgId = randomUUID();
  const branchId = randomUUID();
  const warehouseId = randomUUID();
  const productId = randomUUID();
  const unitId = randomUUID();
  const cashierId = randomUUID();
  const secondCaptainId = randomUUID();
  let captainRaceOrderId = '';
  let shiftId = '';
  let rawId = '';
  let normalOperationKey = '';
  let normalSaleId = '';

  const items = JSON.stringify([{
    product_id: productId,
    unit_name: 'piece',
    quantity: 1,
    unit_price: 100,
    discount_amount: 0,
    bonus_quantity: 0,
    total: 100,
    modifier_option_ids: [],
  }]);

  async function beginAsCashier(client: pg.Client): Promise<void> {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [cashierId]);
    await client.query('SET LOCAL ROLE authenticated');
  }

  async function normalSale(
    client: pg.Client,
    operationKey: string,
    invoice: string,
    total = 100,
    linkedOrderId: string | null = null,
  ): Promise<SaleResult> {
    const result = await client.query(
      `SELECT public.process_sale_idempotent(
         p_client_operation_key := $1,
         p_invoice_number := $2,
         p_branch_id := $3,
         p_warehouse_id := $4,
         p_customer_id := NULL,
         p_salesperson_id := NULL,
         p_subtotal := $5,
         p_discount_amount := 0,
         p_discount_type := 'amount',
         p_tax_amount := 0,
         p_bonus_amount := 0,
         p_total := $5,
         p_paid_amount := $5,
         p_payment_method := 'cash',
         p_status := 'completed',
         p_items := $6::jsonb,
         p_shift_id := $7,
         p_order_type := 'takeaway',
         p_table_id := NULL,
         p_order_id := $8,
         p_guest_count := NULL
       ) AS r`,
      [operationKey, invoice, branchId, warehouseId, total, items, shiftId, linkedOrderId],
    );
    return (result.rows[0]?.r || {}) as SaleResult;
  }

  async function offlineReplay(
    client: pg.Client,
    operationKey: string,
    invoice: string,
    total = 100,
    linkedOrderId: string | null = null,
    reconcileOnly=false,
  ): Promise<SaleResult> {
    const result = await client.query(
      `SELECT public.process_offline_sale_idempotent(
         p_client_operation_key := $1,
         p_invoice_number := $2,
         p_branch_id := $3,
         p_warehouse_id := $4,
         p_customer_id := NULL,
         p_salesperson_id := NULL,
         p_subtotal := $5,
         p_discount_amount := 0,
         p_discount_type := 'amount',
         p_tax_amount := 0,
         p_bonus_amount := 0,
         p_total := $5,
         p_paid_amount := $5,
         p_payment_method := 'cash',
         p_status := 'completed',
         p_items := $6::jsonb,
         p_shift_id := $7,
         p_order_type := 'takeaway',
         p_table_id := NULL,
         p_order_id := $8,
         p_guest_count := NULL,
         p_reconcile_only := $9
       ) AS r`,
      [operationKey, invoice, branchId, warehouseId, total, items, shiftId, linkedOrderId,reconcileOnly],
    );
    return (result.rows[0]?.r || {}) as SaleResult;
  }

  async function splitSale(
    client: pg.Client,
    operationKey: string,
    invoice: string,
  ): Promise<SaleResult> {
    const payments = JSON.stringify([
      { payment_method: 'cash', amount: 40 },
      { payment_method: 'card', amount: 60 },
    ]);
    const result = await client.query(
      `SELECT public.process_sale_split_idempotent(
         p_client_operation_key := $1,
         p_invoice_number := $2,
         p_branch_id := $3,
         p_warehouse_id := $4,
         p_customer_id := NULL,
         p_salesperson_id := NULL,
         p_subtotal := 100,
         p_discount_amount := 0,
         p_discount_type := 'amount',
         p_tax_amount := 0,
         p_bonus_amount := 0,
         p_total := 100,
         p_payments := $5::jsonb,
         p_status := 'completed',
         p_items := $6::jsonb,
         p_shift_id := $7,
         p_order_type := 'takeaway',
         p_table_id := NULL,
         p_order_id := NULL,
         p_guest_count := NULL
       ) AS r`,
      [operationKey, invoice, branchId, warehouseId, payments, items, shiftId],
    );
    return (result.rows[0]?.r || {}) as SaleResult;
  }

  beforeAll(async () => {
    admin = openDb(dbUrl!);
    sessionA = openDb(dbUrl!);
    sessionB = openDb(dbUrl!);
    await Promise.all([admin.connect(), sessionA.connect(), sessionB.connect()]);

    await admin.query('BEGIN');
    try {
      await admin.query(`ALTER TABLE public.users DISABLE TRIGGER trg_users_role_guard`);
      await admin.query(
        `INSERT INTO public.organizations (id,name,slug) VALUES ($1,$2,$3)`,
        [orgId, 'Sale idempotency org', `sale-idempotency-${randomUUID().slice(0, 8)}`],
      );
      await admin.query(
        `INSERT INTO public.branches (id,name,organization_id) VALUES ($1,$2,$3)`,
        [branchId, 'Sale idempotency branch', orgId],
      );
      await admin.query(
        `INSERT INTO public.warehouses (id,name,branch_id,is_active,is_default)
         VALUES ($1,$2,$3,true,true)`,
        [warehouseId, 'Sale idempotency warehouse', branchId],
      );
      await admin.query(
        `INSERT INTO public.products (id,name,branch_id,sale_price,cost_price,is_active)
         VALUES ($1,$2,$3,100,50,true)`,
        [productId, 'Sale idempotency product', branchId],
      );
      await admin.query(
        `INSERT INTO public.inventory_units
         (id,code,name,unit_type,branch_id,cost_price,sale_price,is_active)
         VALUES ($1,$2,$3,'ready',$4,50,100,true)`,
        [unitId, `SIDEMP-${randomUUID()}`, 'Sale idempotency unit', branchId],
      );
      await admin.query(
        `INSERT INTO public.product_unit_links(product_id,unit_id,quantity)
         VALUES ($1,$2,1)`,
        [productId, unitId],
      );
      await admin.query(
        `INSERT INTO public.inventory_unit_batches(unit_id,branch_id,warehouse_id,quantity,unit_cost)
         VALUES ($1,$2,$3,100,50)`,
        [unitId, branchId, warehouseId],
      );
      rawId = await attachRawComponentToUnit(admin, unitId, branchId, warehouseId, 100, 50);
      await admin.query(
        `INSERT INTO public.users (id,email,full_name,role,branch_id,is_active)
         VALUES ($1,$2,$3,'cashier',$4,true)`,
        [cashierId, `sale-idempotency-${randomUUID()}@test.local`, 'Sale idempotency cashier', branchId],
      );
      await admin.query(
        `INSERT INTO public.organization_members(organization_id,user_id,membership_role,is_active)
         VALUES ($1,$2,'member',true)`,
        [orgId, cashierId],
      );
      await admin.query(`INSERT INTO public.users(id,email,full_name,role,branch_id,is_active) VALUES($1,$2,'Second captain','cashier',$3,true)`,[secondCaptainId,`captain-race-${randomUUID()}@test.local`,branchId]);
      await admin.query(`INSERT INTO public.organization_members(organization_id,user_id,membership_role,is_active) VALUES($1,$2,'member',true)`,[orgId,secondCaptainId]);
      const shift = await admin.query<{ id: string }>(
        `INSERT INTO public.shifts(branch_id,cashier_id,opening_amount,status)
         VALUES ($1,$2,0,'open') RETURNING id`,
        [branchId, cashierId],
      );
      shiftId = shift.rows[0].id;
      await admin.query(`SELECT public.ensure_chart_of_accounts($1)`, [branchId]);
      await admin.query(`SELECT public.seed_account_mappings($1)`, [branchId]);
      await admin.query(`UPDATE public.settings SET tax_enabled=false, tax_rate=0`);
      await admin.query(`ALTER TABLE public.users ENABLE TRIGGER trg_users_role_guard`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });

  afterAll(async () => {
    for (const client of [sessionA, sessionB]) {
      if (!client) continue;
      await client.query('ROLLBACK').catch(() => {});
    }

    if (admin) {
      if (captainRaceOrderId) {
        await admin.query(`DELETE FROM public.order_kitchen_inventory_events WHERE order_id=$1`,[captainRaceOrderId]).catch(()=>{});
        await admin.query(`DELETE FROM public.order_kitchen_sends WHERE order_id=$1`,[captainRaceOrderId]).catch(()=>{});
        await admin.query(`DELETE FROM public.order_items WHERE order_id=$1`,[captainRaceOrderId]).catch(()=>{});
        await admin.query(`DELETE FROM public.orders WHERE id=$1`,[captainRaceOrderId]).catch(()=>{});
      }
      await admin.query(`DELETE FROM public.organization_members WHERE organization_id=$1 AND user_id=$2`,[orgId,secondCaptainId]).catch(()=>{});
      await admin.query(`DELETE FROM public.users WHERE id=$1`,[secondCaptainId]).catch(()=>{});
      await admin.query(`DELETE FROM private.pos_sale_idempotency WHERE branch_id=$1`, [branchId]).catch(() => {});
      await admin.query(
        `DELETE FROM public.sale_payments WHERE sale_id IN (SELECT id FROM public.sales WHERE branch_id=$1)`,
        [branchId],
      ).catch(() => {});
      await admin.query(
        `DELETE FROM public.sale_items WHERE sale_id IN (SELECT id FROM public.sales WHERE branch_id=$1)`,
        [branchId],
      ).catch(() => {});
      await admin.query(`DELETE FROM public.shift_operations WHERE shift_id=$1`, [shiftId]).catch(() => {});
      await admin.query(
        `DELETE FROM public.journal_entry_lines WHERE journal_entry_id IN (SELECT id FROM public.journal_entries WHERE branch_id=$1)`,
        [branchId],
      ).catch(() => {});
      await admin.query(`DELETE FROM public.journal_entries WHERE branch_id=$1`, [branchId]).catch(() => {});
      await admin.query(`DELETE FROM public.sales WHERE branch_id=$1`, [branchId]).catch(() => {});
      await admin.query(`DELETE FROM public.shifts WHERE id=$1`, [shiftId]).catch(() => {});
      await admin.query(`DELETE FROM public.organization_members WHERE organization_id=$1 AND user_id=$2`, [orgId, cashierId]).catch(() => {});
      await admin.query(`DELETE FROM public.users WHERE id=$1`, [cashierId]).catch(() => {});
      await admin.query(`DELETE FROM public.inventory_unit_batches WHERE unit_id=$1`, [unitId]).catch(() => {});
      await admin.query(`DELETE FROM public.product_unit_links WHERE product_id=$1`, [productId]).catch(() => {});
      await admin.query(`DELETE FROM public.inventory_units WHERE id=$1`, [unitId]).catch(() => {});
      if (rawId) {
        await admin.query(`DELETE FROM public.raw_material_batches WHERE raw_material_id=$1`, [rawId]).catch(() => {});
        await admin.query(`DELETE FROM public.raw_materials WHERE id=$1`, [rawId]).catch(() => {});
      }
      await admin.query(`DELETE FROM public.products WHERE id=$1`, [productId]).catch(() => {});
      await admin.query(`DELETE FROM public.warehouses WHERE id=$1`, [warehouseId]).catch(() => {});
      await admin.query(`DELETE FROM public.branches WHERE id=$1`, [branchId]).catch(() => {});
      await admin.query(`DELETE FROM public.organizations WHERE id=$1`, [orgId]).catch(() => {});
    }

    await Promise.all(
      [sessionA, sessionB, admin].filter(Boolean).map((client) => client.end().catch(() => {})),
    );
  });

  it('serializes the same logical sale across two sessions and writes it exactly once', async () => {
    normalOperationKey = `sale:${randomUUID()}`;

    await beginAsCashier(sessionA);
    await beginAsCashier(sessionB);

    const first = await normalSale(
      sessionA,
      normalOperationKey,
      `IDEMP-A-${randomUUID().slice(0, 8)}`,
    );
    expect(first.success, JSON.stringify(first)).toBe(true);
    expect(first.idempotent_replay).toBe(false);
    normalSaleId = String(first.sale_id || '');
    expect(normalSaleId).toBeTruthy();

    let secondSettled = false;
    const secondPending = normalSale(
      sessionB,
      normalOperationKey,
      `IDEMP-B-${randomUUID().slice(0, 8)}`,
    ).then((result) => {
      secondSettled = true;
      return result;
    });

    await pause(100);
    expect(secondSettled).toBe(false);

    await sessionA.query('COMMIT');
    const second = await secondPending;
    await sessionB.query('COMMIT');

    expect(second.success, JSON.stringify(second)).toBe(true);
    expect(second.idempotent_replay).toBe(true);
    expect(second.sale_id).toBe(normalSaleId);
    expect(second.invoice_number).toBe(first.invoice_number);

    const counts = await admin.query<{
      sales: number;
      idempotency: number;
      journals: number;
      shift_ops: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM public.sales WHERE id=$1) AS sales,
         (SELECT count(*)::int FROM private.pos_sale_idempotency WHERE branch_id=$2 AND operation_key=$3) AS idempotency,
         (SELECT count(*)::int FROM public.journal_entries WHERE reference_type='sale' AND reference_id=$1) AS journals,
         (SELECT count(*)::int FROM public.shift_operations WHERE reference_type='sale' AND reference_id=$1) AS shift_ops`,
      [normalSaleId, branchId, normalOperationKey],
    );
    expect(counts.rows[0]).toEqual({
      sales: 1,
      idempotency: 1,
      journals: 1,
      shift_ops: 1,
    });
  });

  it('fails closed if the same operation key is reused with a different financial payload', async () => {
    await beginAsCashier(sessionA);
    const mismatch = await normalSale(
      sessionA,
      normalOperationKey,
      `IDEMP-MISMATCH-${randomUUID().slice(0, 8)}`,
      99,
    );
    await sessionA.query('COMMIT');

    expect(mismatch.success).toBe(false);
    expect(mismatch.error).toBe('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD');

    const count = await admin.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM public.sales WHERE branch_id=$1`,
      [branchId],
    );
    expect(count.rows[0].c).toBe(1);
  });

  it('replays a split-tender sale without duplicating tenders or shift operations', async () => {
    const operationKey = `sale:${randomUUID()}`;

    await beginAsCashier(sessionA);
    const first = await splitSale(
      sessionA,
      operationKey,
      `IDEMP-SPLIT-A-${randomUUID().slice(0, 8)}`,
    );
    await sessionA.query('COMMIT');

    expect(first.success, JSON.stringify(first)).toBe(true);
    expect(first.idempotent_replay).toBe(false);
    expect(first.split).toBe(true);
    const saleId = String(first.sale_id || '');
    expect(saleId).toBeTruthy();

    await beginAsCashier(sessionB);
    const replay = await splitSale(
      sessionB,
      operationKey,
      `IDEMP-SPLIT-B-${randomUUID().slice(0, 8)}`,
    );
    await sessionB.query('COMMIT');

    expect(replay.success, JSON.stringify(replay)).toBe(true);
    expect(replay.idempotent_replay).toBe(true);
    expect(replay.sale_id).toBe(saleId);
    expect(replay.invoice_number).toBe(first.invoice_number);

    const payments = await admin.query<{ c: number; total: string }>(
      `SELECT count(*)::int AS c, COALESCE(sum(amount),0)::text AS total
       FROM public.sale_payments WHERE sale_id=$1`,
      [saleId],
    );
    expect(payments.rows[0].c).toBe(2);
    expect(Number(payments.rows[0].total)).toBe(100);

    const shiftOps = await admin.query<{ c: number; total: string }>(
      `SELECT count(*)::int AS c, COALESCE(sum(amount),0)::text AS total
       FROM public.shift_operations
       WHERE reference_type='sale' AND reference_id=$1`,
      [saleId],
    );
    expect(shiftOps.rows[0].c).toBe(2);
    expect(Number(shiftOps.rows[0].total)).toBe(100);
  });

  for (const split of [false,true]) {
    it(`holds the explicit shift open until ${split?'split':'normal'} payment finishes`,async()=>{
      await beginAsCashier(sessionA);
      await sessionB.query('BEGIN');
      let closing:Promise<unknown> | null=null;
      try {
        const paid=split ? await splitSale(sessionA,`lock:${randomUUID()}`,`LOCK-${randomUUID()}`) : await normalSale(sessionA,`lock:${randomUUID()}`,`LOCK-${randomUUID()}`);
        expect(paid.success,JSON.stringify(paid)).toBe(true);
        let closed=false;
        closing=sessionB.query(`UPDATE public.shifts SET status='closed' WHERE id=$1`,[shiftId]).then(()=>{closed=true;});
        await pause(60);
        expect(closed).toBe(false);
        await sessionA.query('ROLLBACK');
        await closing;
      } finally {
        await sessionA.query('ROLLBACK').catch(()=>{});
        if(closing) await closing;
        await sessionB.query('ROLLBACK');
      }
    });
  }
  it('captures the captain only after a simultaneous operator transfer commits',async()=>{
    await beginAsCashier(sessionA);
    const created=await sessionA.query(`SELECT public.create_order($1,'takeaway',NULL,NULL,NULL,NULL,$2::jsonb,100,0,'amount',0,100,$3) r`,[branchId,items,cashierId]);
    expect(created.rows[0].r.success,JSON.stringify(created.rows[0].r)).toBe(true);
    captainRaceOrderId=created.rows[0].r.order_id;
    const sent=await sessionA.query(`SELECT public.send_to_kitchen($1,NULL) r`,[captainRaceOrderId]);
    expect(sent.rows[0].r.success,JSON.stringify(sent.rows[0].r)).toBe(true);
    await sessionA.query('COMMIT');
    await admin.query('BEGIN');
    await admin.query(`UPDATE public.orders SET cashier_id=$1 WHERE id=$2`,[secondCaptainId,captainRaceOrderId]);
    await beginAsCashier(sessionB);
    let pending:Promise<SaleResult> | null=null;
    try {
      let finished=false;
      pending=normalSale(sessionB,`owner:${randomUUID()}`,`OWNER-${randomUUID()}`,100,captainRaceOrderId).then(r=>{finished=true;return r;});
      await pause(60);expect(finished).toBe(false);
      await admin.query('COMMIT');
      const paid=await pending;
      expect(paid.success,JSON.stringify(paid)).toBe(true);
      const row=await sessionB.query(`SELECT cashier_id FROM public.sales WHERE id=$1`,[paid.sale_id]);
      expect(row.rows[0].cashier_id).toBe(secondCaptainId);
    } finally {
      await admin.query('ROLLBACK').catch(()=>{});
      if(pending) await pending;
      await sessionB.query('ROLLBACK');
    }
  });
  it('explicit offline replay refuses a new regular-number sale across a prospective receipt and reads only the exact existing cashier-owned operation',async ctx=>{
    if(!dbUrl||!['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname))return ctx.skip();
    const signature='public.process_offline_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer,boolean)';
    expect((await admin.query("SELECT has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('authenticated',$1,'EXECUTE') authorized,has_function_privilege('service_role',$1,'EXECUTE') service",[signature])).rows[0]).toEqual({anon:false,authorized:true,service:false});
    // Ordinary no-receipt behavior remains the native canonical sale, rolled back here.
    await beginAsCashier(sessionA);
    try{
      const ordinary=await offlineReplay(sessionA,`offline:${randomUUID()}`,`REGULAR-${randomUUID()}`);
      expect(ordinary.success,JSON.stringify(ordinary)).toBe(true);
    }finally{await sessionA.query('ROLLBACK');}
    const before=(await admin.query("SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) digest FROM public.sales x WHERE branch_id=$1",[branchId])).rows[0].digest;
    await admin.query('BEGIN');
    try{
      // A disposable structural receipt for guard testing, not an owner's actual seal.
      const cap=(await admin.query("INSERT INTO private.fiscal_prospective_capture(organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,CURRENT_DATE-1,'{}','{}') RETURNING id",[orgId,randomUUID(),cashierId])).rows[0].id;
      await admin.query("INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,CURRENT_DATE-1,'{}','{}','{}','{}')",[orgId,cap,randomUUID(),cashierId]);
      await admin.query("SELECT set_config('app.user_id',$1,true)",[cashierId]);
      await admin.query('SET LOCAL ROLE authenticated');
      const unbound=await offlineReplay(admin,`offline:${randomUUID()}`,`REGULAR-${randomUUID()}`);
      expect(unbound).toMatchObject({success:false,error:'FISCAL_OFFLINE_ORIGINAL_DATE_REQUIRED'});
      const readOnly=await offlineReplay(admin,`offline:${randomUUID()}`,`REGULAR-${randomUUID()}`,100,null,true);
      expect(readOnly).toMatchObject({success:false,error:'FISCAL_OFFLINE_ORIGINAL_DATE_REQUIRED'});
      const replay=await offlineReplay(admin,normalOperationKey,'REGULAR-DISPLAY-RETRY',100,null,true);
      expect(replay,JSON.stringify(replay)).toMatchObject({success:true,sale_id:normalSaleId,idempotent_replay:true,reconciled:true});
      expect(await offlineReplay(admin,normalOperationKey,'REGULAR-DISPLAY-RETRY',101,null,true)).toMatchObject({success:false,error:'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD'});
      await admin.query("SELECT set_config('app.user_id',$1,true)",[secondCaptainId]);
      expect(await offlineReplay(admin,normalOperationKey,'REGULAR-DISPLAY-RETRY',100,null,true)).toMatchObject({success:false,error:'IDEMPOTENCY_KEY_OWNER_MISMATCH'});
      await admin.query('RESET ROLE');
      expect((await admin.query("SELECT md5(jsonb_agg(to_jsonb(x) ORDER BY id)::text) digest FROM public.sales x WHERE branch_id=$1",[branchId])).rows[0].digest).toBe(before);
    }finally{await admin.query('ROLLBACK');}
  });

});
