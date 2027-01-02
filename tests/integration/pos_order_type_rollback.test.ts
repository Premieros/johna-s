import {peelOnlineFixture,replayOnlineFixture} from './fiscalOnlineRollbackFixture';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';

const url = getDbUrl();
const local = !!url && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
const read = (path: string) => readFileSync(path, 'utf8');
const migration = read('supabase/migrations/20261025185720_pos_order_type_capabilities.sql');
const inverse = read('scripts/rollback/pos_order_type_permissions_20261025.sql');
const discountHandoff = read('supabase/migrations/20261028111145_discount_handoff_authority.sql');
const discountHandoffInverse = read('scripts/rollback/discount_handoff_authority_20261028.sql');
const readInitplans = read('supabase/migrations/20261112183157_pos_read_permission_initplans.sql');
const readInitplansInverse = read('scripts/rollback/pos_read_permission_initplans_20261112.sql');
const editStageInverse=read('scripts/rollback/fiscal_order_edit_binding_20261231.sql');
const editStageForward=read('supabase/migrations/20270101020100_fiscal_order_edit_inert.sql').match(/DO \$bind\$[\s\S]*?END \$bind\$;/)?.[0];
const linkedStageInverse=read('scripts/rollback/fiscal_linked_sale_binding_20261231.sql');
const linkedStageForward=read('supabase/migrations/20270101015800_fiscal_linked_sale_inert.sql').match(/DO \$bind\$[\s\S]*?END \$bind\$;/)?.[0];
const sendStageInverse=read('scripts/rollback/fiscal_order_send_binding_20261231.sql');
const sendStageForward=read('supabase/migrations/20270101015100_fiscal_order_send_inert.sql').match(/DO \$bind\$[\s\S]*?END \$bind\$;/)?.[0];
const offlineStageInverse=read('scripts/rollback/fiscal_offline_checkout_admission_inert.sql');
const offlineStageForward=read('supabase/migrations/20270101022700_fiscal_backoffice_canonical_admission_inert.sql').match(/DO \$offline\$[\s\S]*?END \$offline\$;/)?.[0];
const splitStageInverse=read('scripts/rollback/fiscal_split_checkout_binding_20261231.sql');
const splitStageForward=read('supabase/migrations/20270101012500_fiscal_split_checkout_inert.sql').match(/DO \$split_binding\$[\s\S]*?END \$split_binding\$;/)?.[0];
const stageInverse=read('scripts/rollback/fiscal_cash_checkout_binding_20261231.sql');
const stageForward=read('supabase/migrations/20270101012300_fiscal_cash_checkout_inert.sql').match(/DO \$patch\$[\s\S]*?END \$patch\$;/)?.[0];
const baseline = JSON.parse(read('scripts/db/candidates/pos_order_type_permissions_baseline.json')) as {functions: Array<{signature: string; body_md5: string}>};
const roles = JSON.parse(read('scripts/db/candidates/pos_order_type_role_conversion.json')) as Array<{role: string; before: string[]; after: string[]}>;
const originals = [...JSON.parse(read('scripts/db/candidates/pos_order_type_original_print_target_defs.json')), ...JSON.parse(read('scripts/db/candidates/pos_order_type_original_order_defs.json'))] as Array<{proname: string; definition: string}>;
const inTransaction = (sql: string) => sql.replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');

describe.skipIf(!local)('production-specific order-type rollback rehearsal — owned localhost only', () => {
  let db: pg.Client;
  beforeAll(async () => { db = openDb(url!); await db.connect(); await db.query('BEGIN'); });
  afterAll(async () => { if (db) { await db.query('ROLLBACK').catch(() => {}); await db.end(); } });
  it('restores exact captured function digests and permissions, then reapplies without touching business rows', async () => {
    const policyDigests = () => db.query<{polname: string; digest: string}>(`SELECT polname,md5(pg_get_expr(polqual,polrelid)) digest FROM pg_policy
      WHERE (polrelid='public.order_items'::regclass AND polname='auth_select_order_items')
      OR (polrelid='public.order_kitchen_sends'::regclass AND polname='auth_select_order_kitchen_sends') ORDER BY polname`);
    const currentPolicies = (await policyDigests()).rows;
    const saleBindings=()=>db.query("SELECT p.proname,pg_get_functiondef(p.oid) definition,p.prosecdef,p.proowner,p.proacl,p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN ('process_sale','process_sale_idempotent','process_sale_split','process_sale_split_idempotent','send_to_kitchen','update_order') OR (n.nspname='private' AND p.proname IN ('fiscal_order_send_enter','fiscal_linked_sale_enter','fiscal_linked_sale_touch')) ORDER BY p.proname");
    const currentSaleBindings=(await saleBindings()).rows;expect(currentSaleBindings).toHaveLength(9);
    await peelOnlineFixture(db);
    await db.query(inTransaction(offlineStageInverse));
    await db.query(inTransaction(editStageInverse));
    await db.query(inTransaction(linkedStageInverse));
    await db.query(inTransaction(sendStageInverse));
    await db.query(inTransaction(splitStageInverse));
    await db.query(inTransaction(stageInverse));
    // Peel the newer equivalent read-policy optimization before rehearsing the
    // historical exact policy guards. Never relax the historical drift checks.
    await db.query(inTransaction(readInitplansInverse));
    // Peel the later dependent repair before rehearsing the historical snapshot.
    // Keep the exact original digest assertions; reapply in forward order below.
    await db.query(inTransaction(discountHandoffInverse));
    // The migration chain formats the print function differently from production.
    // Rehearse its exact captured variant, in this rollback-only local transaction.
    for (const original of originals) {
      let definition = original.definition;
      const patches = migration.matchAll(/pg_get_functiondef\('([^']+)'::regprocedure\); v_old text:=\$old\$([\s\S]*?)\$old\$;[\s\S]*?EXECUTE replace\(v_def,v_old,\$new\$([\s\S]*?)\$new\$\);/g);
      for (const patch of patches) {
        if (patch[1].startsWith(`public.${original.proname}(`)) {
          expect(definition.includes(patch[2])).toBe(true);
          definition = definition.split(patch[2]).join(patch[3]);
        }
      }
      await db.query(definition);
    }
    for (const role of roles) {
      await db.query(`INSERT INTO public.roles(role,name_ar,name_en,permissions,scope,is_active) VALUES($1,$1,$1,$2::jsonb,'global',true)
        ON CONFLICT(role) DO UPDATE SET permissions=excluded.permissions`, [role.role, JSON.stringify(role.after)]);
    }
    await db.query(inTransaction(inverse));
    const definitions = await db.query<{signature: string; body_md5: string}>(`SELECT p.oid::regprocedure::text signature,md5(p.prosrc) body_md5 FROM pg_proc p WHERE p.oid=ANY($1::regprocedure[]) ORDER BY 1`, [baseline.functions.map(row => `public.${row.signature}`)]);
    expect(Object.fromEntries(definitions.rows.map(row => [row.signature, row.body_md5]))).toEqual(Object.fromEntries(baseline.functions.map(row => [row.signature, row.body_md5])));
    for (const role of roles) {
      const restored = await db.query('SELECT permissions FROM public.roles WHERE role=$1', [role.role]);
      expect(restored.rows[0].permissions).toEqual(role.before);
    }
    await db.query(inTransaction(migration));
    for (const role of roles) {
      const converted = await db.query('SELECT permissions FROM public.roles WHERE role=$1', [role.role]);
      expect(converted.rows[0].permissions).toEqual(role.after);
    }
    await db.query(inTransaction(discountHandoff));
    await db.query(inTransaction(readInitplans));
    if(!stageForward)throw new Error('Exact staged checkout forward binding not found');
    await db.query(stageForward);
    if(!splitStageForward)throw new Error('Exact staged split checkout forward binding not found');
    await db.query(splitStageForward);
    if(!sendStageForward)throw new Error('Exact staged kitchen send forward binding not found');
    await db.query(sendStageForward);
    if(!linkedStageForward)throw new Error('Exact staged linked sale forward binding not found');
    await db.query(linkedStageForward);
    if(!editStageForward)throw new Error('Exact staged order edit forward binding not found');
    await db.query(editStageForward);
    if(!offlineStageForward)throw new Error('Exact dated offline admission forward binding not found');
    await db.query(offlineStageForward);
    await replayOnlineFixture(db);
    expect((await saleBindings()).rows).toEqual(currentSaleBindings);
    expect((await policyDigests()).rows).toEqual(currentPolicies);
  });
});
