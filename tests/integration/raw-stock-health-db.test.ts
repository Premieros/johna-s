import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = getDbUrl();
let enabled = false;
try { enabled = process.env.CI === 'true' && ['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname); } catch { /* no isolated CI DB */ }
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const expand = (sql: string) => sql.replace(/@([0-9]+)/g, (_, n) => `'${uid(Number(n))}'`);
type Payload = { branch_id: string; from: string; to: string; rows: { id: string; on_hand: number; net_issued: number; cover_days: number | null }[] };
const migration = readFileSync('supabase/migrations/20261203170000_raw_stock_health_readonly.sql', 'utf8');

// The fixture owns an isolated scratch DB; canonical and production schemas are never replaced.
describe.skipIf(!enabled)('raw stock health SQL', () => {
const database = 'qa_raw_health_' + randomUUID().replace(/-/g, '');
let control: pg.Client, db: pg.Client;
let created = false;
beforeAll(async () => {
  control = openDb(url);
  await control.connect();
  expect((await control.query('SELECT auth.is_ci_stub() AS stub')).rows[0].stub).toBe(true);
  await control.query('CREATE DATABASE "' + database + '"');
  created = true;
  const target = new URL(url);
  target.pathname = '/' + database;
  db = openDb(target.toString());
  await db.connect();
  await db.query(expand(`
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT @1::uuid $$;
    CREATE FUNCTION public.history_business_date() RETURNS date LANGUAGE sql AS $$ SELECT date '2026-12-03' $$;
    CREATE FUNCTION public.user_may_access_branch(uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT $1=@10::uuid $$;
    CREATE FUNCTION public.can_permission(text) RETURNS boolean LANGUAGE sql AS $$
      SELECT $1 = ANY(coalesce(string_to_array(current_setting('app.permissions',true),','),ARRAY[]::text[]))
    $$;
    CREATE TABLE public.inventory_ledger(branch_id uuid,raw_material_id uuid,quantity numeric,entry_type text,reference_type text,created_at timestamptz);
    CREATE INDEX idx_inventory_ledger_branch_created_at ON public.inventory_ledger(branch_id,created_at DESC);
    CREATE TABLE public.raw_material_inventory(raw_material_id uuid,branch_id uuid,quantity numeric);
    CREATE TABLE public.raw_materials(id uuid,branch_id uuid,name text,code text,unit_id uuid);
    CREATE TABLE public.measurement_units(id uuid,symbol text,code text,name text);
    GRANT USAGE ON SCHEMA auth TO authenticated;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
    ALTER TABLE public.inventory_ledger ENABLE ROW LEVEL SECURITY;
    CREATE POLICY head_branch ON public.inventory_ledger FOR SELECT TO authenticated USING (public.user_may_access_branch(branch_id));
    CREATE POLICY reference_fence ON public.inventory_ledger AS RESTRICTIVE FOR SELECT TO authenticated USING (quantity <> -777);
    INSERT INTO public.measurement_units VALUES (@40,'kg','KG','kilograms');
    INSERT INTO public.raw_materials VALUES (@20,@10,'Flour','FL',@40),(@21,@10,'Rice','RI',@40),
      (@22,@10,'Beans','BN',@40),(@23,@10,'Sugar','SU',@40),(@24,@10,'Milk','ML',@40),(@25,@11,'Foreign','F',@40);
    INSERT INTO public.raw_material_inventory VALUES (@20,@10,24),(@21,@10,15),(@22,@10,0),(@23,@10,-3),(@24,@10,12),(@25,@11,8);
    INSERT INTO public.inventory_ledger VALUES
      (@10,@20,-900,'sale','sale','2026-11-02 21:59:59Z'),
      (@10,@20,-8,'sale','sale','2026-11-02 22:00Z'),
      (@10,@20,-5,'kitchen_send','kitchen_send','2026-11-10 11:00Z'),
      (@10,@20,-4,'production','production','2026-11-10 11:00Z'),
      (@10,@20,2,'kitchen_void','kitchen_send','2026-11-12 11:00Z'),
      (@10,@20,3,'refund','refund','2026-11-16 11:00Z'),
      (@10,@20,-777,'sale','sale','2026-11-16 11:00Z'),
      (@10,@20,-99,'sale','sale','2026-12-02 22:00Z'),
      (@10,@21,-5,'waste','waste','2026-11-10 11:00Z'),
      (@10,@21,-11,'transfer','transfer','2026-11-10 11:00Z'),
      (@10,@21,2,'refund','refund','2026-11-10 11:00Z'),
      (@10,@23,-2,'sale','sale','2026-11-10 11:00Z'),
      (@10,@24,-2,'sale','sale','2026-11-10 11:00Z'),
      (@10,@24,2,'refund','sale','2026-11-10 11:00Z'),
      (@11,@25,-2,'sale','sale','2026-11-10 11:00Z');
  `));
  await db.query(migration);
  await db.query("SET ROLE authenticated; SET app.permissions='inventory.view,inventory.ledger.view,history.unlimited'");
}, 20000);

afterAll(async () => {
  if (db) await db.end();
  if (created && control) await control.query('DROP DATABASE "' + database + '"');
  if (control) await control.end();
});
const report = async (mode = 'cover', offset = 0, branch = uid(10)) =>
  (await db.query<{ payload: Payload }>('SELECT public.get_raw_stock_health($1,$2,$3) AS payload',[branch,mode,offset])).rows[0].payload;

  it('uses exact Cairo bounds and recorded signed usage; negative stock is real but has zero days of cover', async () => {
    const result = await report();
    expect(result).toMatchObject({ branch_id: uid(10), from: '2026-11-03', to: '2026-12-02' });
    expect(result.rows).toEqual([
      expect.objectContaining({ id: uid(23), on_hand: -3, net_issued: 2, cover_days: 0 }),
      expect.objectContaining({ id: uid(20), on_hand: 24, net_issued: 12, cover_days: 60, unit: 'kg' }),
    ]);
    expect((await report('cover', 1)).rows).toEqual(result.rows.slice(1));
  });

  it('shows positive raw stock with no recorded issues, not a fully reversed issue or zero on hand', async () => {
    expect((await report('idle')).rows).toEqual([expect.objectContaining({ id: uid(21), on_hand: 15, net_issued: 0, cover_days: null })]);
  });

  it('uses the existing branch/time index at representative fixture volume', async () => {
    await db.query('RESET ROLE');
    await db.query(expand(`
      INSERT INTO inventory_ledger
      SELECT CASE WHEN n % 20 = 0 THEN @10::uuid ELSE md5(((n % 20)+20)::text)::uuid END,
        @20,-1,'sale','sale', '2026-10-01'::timestamptz + (n % 120) * interval '1 day'
      FROM generate_series(1,400000) n;
      ANALYZE inventory_ledger;
      SET ROLE authenticated;
    `));
    const read = migration.match(/SELECT l.raw_material_id, l.quantity, l.entry_type, l.reference_type[\s\S]*?LIMIT 100001/)?.[0];
    if (!read) throw new Error('bounded ledger read changed');
    const range = read.replace(/p_branch_id/g, '$1::uuid').replace(/v_from/g, '$2::date').replace(/v_today/g, '$3::date');
    const plan = (await db.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + range, [uid(10),'2026-11-03','2026-12-03'])).rows[0]['QUERY PLAN'];
    expect(JSON.stringify(plan)).toContain('idx_inventory_ledger_branch_created_at');
    expect(plan[0].Plan['Actual Rows']).toBeGreaterThan(1000);
    console.info('Raw stock health branch/time plan:', JSON.stringify({ actualRows: plan[0].Plan['Actual Rows'], executionMs: plan[0]['Execution Time'] }));
  });

  it('rejects null/wrong scope, oversized offsets and either missing history or ledger permission; never grants anonymous execute', async () => {
    await expect(report('cover', 0, uid(11))).rejects.toMatchObject({ code: '42501' });
    await expect(db.query("SELECT public.get_raw_stock_health(NULL,'cover',0)")).rejects.toMatchObject({ code: '42501' });
    await expect(report('cover', 5001)).rejects.toMatchObject({ code: '22023' });
    for (const permissions of ['inventory.view,inventory.ledger.view','inventory.view,history.unlimited']) {
      await db.query("SELECT set_config('app.permissions',$1,false)",[permissions]);
      await expect(report()).rejects.toMatchObject({ code: '42501' });
    }
    await db.query('RESET ROLE');
    expect((await db.query(`SELECT p.prosecdef definer,
      has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated_execute,
      EXISTS(SELECT FROM aclexplode(p.proacl) x WHERE x.grantee=0 AND x.privilege_type='EXECUTE') public_execute
      FROM pg_proc p WHERE p.oid='public.get_raw_stock_health(uuid,text,integer)'::regprocedure`)).rows[0])
      .toEqual({ definer: false, authenticated_execute: true, public_execute: false });
    await db.query('SET ROLE anon');
    await expect(report()).rejects.toThrow('permission denied for function');
    await db.query("RESET ROLE; SET ROLE authenticated; SET app.permissions='inventory.view,inventory.ledger.view,history.unlimited'");
  });

  it('fails closed when the branch input exceeds the bounded ledger window', async () => {
    await db.query(expand(`
      RESET ROLE;
      INSERT INTO public.inventory_ledger SELECT @10,NULL,1,'transfer','transfer','2026-11-15 12:00Z' FROM generate_series(1,100001);
      SET ROLE authenticated;
    `));
    await expect(report()).rejects.toThrow('RAW_STOCK_HEALTH_VOLUME_LIMIT');
  });
});
