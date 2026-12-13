import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { canImpersonate, runAsPersist, seedRlsFixture, type RlsIds } from './rls';

const dbUrl = getDbUrl();
describe.skipIf(!dbUrl)('movement actor labels: permission and tenant isolation', () => {
  let client: pg.Client;
  let ids: RlsIds;
  let impersonation = false;
  let expenseA: string;
  let expenseB: string;
  beforeAll(async () => {
    client = openDb(dbUrl!);
    await client.connect();
    await client.query('BEGIN');
    ids = await seedRlsFixture(client);
    impersonation = await canImpersonate(client);
    await client.query("UPDATE public.roles SET permissions = (COALESCE(permissions,'[]'::jsonb) - 'users.view' - 'users.manage') || '[\"expenses.view\",\"shifts.view\"]'::jsonb WHERE role='cashier'");
    const a = await client.query<{id:string}>(`INSERT INTO public.expenses(category, description, amount, branch_id, expense_date, payment_method, created_by)
      VALUES ('other','actor-label-test',1,$1,CURRENT_DATE,'cash',$2) RETURNING id`, [ids.branchA, ids.users.branch_manager]);
    expenseA = a.rows[0].id;
    const b = await client.query<{id:string}>(`INSERT INTO public.expenses(category, description, amount, branch_id, expense_date, payment_method, created_by)
      VALUES ('other','actor-label-test',1,$1,CURRENT_DATE,'cash',$2) RETURNING id`, [ids.branchB, ids.users.cashier_b]);
    expenseB = b.rows[0].id;
  });
  afterAll(async () => {
    if (client) { await client.query('ROLLBACK').catch(() => {}); await client.end(); }
  });
  it('shows an accessible expense actor without users.view and never leaks a different organization', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const permission = await runAsPersist(client, ids.users.cashier, "SELECT public.can_permission('users.view') AS permitted");
    expect(permission.rows[0].permitted).toBe(false);
    const visible = await runAsPersist(client, ids.users.cashier, "SELECT * FROM public.get_movement_actor_labels('expenses',$1::text[])", [[expenseA, expenseB]]);
    expect(visible.error).toBeFalsy();
    expect(visible.rows).toHaveLength(1);
    expect(visible.rows[0].row_id).toBe(expenseA);
    const actor = await client.query<{full_name:string}>('SELECT full_name FROM public.users WHERE id=$1',[ids.users.branch_manager]);
    expect(visible.rows[0].actors).toEqual({created_by:actor.rows[0].full_name,voided_by:null});
  });
  it('allows shift actor labels only for visible authorized branches', async (ctx) => {
    if (!impersonation) return ctx.skip();
    const visible = await runAsPersist(client, ids.users.cashier, "SELECT * FROM public.get_movement_actor_labels('shifts',$1::text[])", [[ids.shiftA, ids.shiftB]]);
    expect(visible.error).toBeFalsy();
    expect(visible.rows).toEqual([{row_id:ids.shiftA,actors:{cashier_id:'Cashier A'}}]);
  });
  it('rejects arbitrary sources, malformed IDs, oversized batches and anonymous execution', async (ctx) => {
    if (!impersonation) return ctx.skip();
    for (const [source, keys] of [['users',[ids.users.branch_manager]],['expenses',['bad']],['expenses',Array(101).fill(expenseA)]] as [string,string[]][]) {
      const result = await runAsPersist(client, ids.users.cashier, "SELECT * FROM public.get_movement_actor_labels($1,$2::text[])", [source,keys]);
      expect(result.error).toBeFalsy();
      expect(result.rows).toEqual([]);
    }
    const anon = await client.query("SELECT has_function_privilege('anon','public.get_movement_actor_labels(text,text[])','EXECUTE') AS allowed");
    expect(anon.rows[0].allowed).toBe(false);
  });
});
