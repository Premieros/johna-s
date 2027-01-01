import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';

const dbUrl = getDbUrl();

describe.skipIf(!dbUrl)('SECURITY DEFINER search_path closure', () => {
  let client: pg.Client;
  beforeAll(async () => { client = openDb(dbUrl!); await client.connect(); });
  afterAll(async () => { if (client) await client.end().catch(() => {}); });

  it('has no authenticated-executable Production SECURITY DEFINER function with an unapproved legacy search_path', async () => {
    const result = await client.query<{ signature: string }>(`
      SELECT p.oid::regprocedure::text AS signature
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.prosecdef
        AND p.proname NOT LIKE 'ci\\_%' ESCAPE '\\'
        AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
        AND NOT (
          COALESCE(p.proconfig, ARRAY[]::text[])
          @> ARRAY['search_path=public, pg_temp']
        )
      ORDER BY 1
    `);
    // These exact new functions intentionally retain the stricter catalog-only
    // lookup path, with all application relations and privileged calls qualified.
    // This is not an exemption for unqualified or arbitrary new definitions.
    const catalogOnly = new Map([
      ['process_offline_sale_idempotent(text,text,uuid,uuid,uuid,uuid,numeric,numeric,text,numeric,numeric,numeric,numeric,text,text,jsonb,uuid,text,uuid,uuid,integer,boolean)',{name:'process_offline_sale_idempotent',migration:'20270101032000_fiscal_explicit_offline_replay_admission_inert.sql'}],
      ['next_fiscal_pos_sale_number(uuid,uuid,uuid)',{name:'next_fiscal_pos_sale_number',migration:'20270101032200_fiscal_online_sale_receipt_movement_inert.sql'}],
    ]);
    const legacy = result.rows.filter(row=>!catalogOnly.has(row.signature));
    expect(legacy, 'legacy SECURITY DEFINER functions: '+legacy.map(row=>row.signature).join(', ')).toEqual([]);
    for(const [signature,definition] of catalogOnly){
      const {rows}=await client.query("SELECT p.prosrc,p.proconfig,p.prosecdef,has_function_privilege('anon',p.oid,'EXECUTE') anon,has_function_privilege('service_role',p.oid,'EXECUTE') service,has_function_privilege('authenticated',p.oid,'EXECUTE') authenticated,has_schema_privilege('authenticated','public','CREATE') public_create,has_schema_privilege('anon','public','CREATE') anon_create FROM pg_proc p WHERE p.oid=$1::regprocedure",['public.'+signature]);
      expect(rows[0]).toMatchObject({proconfig:['search_path=pg_catalog'],prosecdef:true,anon:false,service:false,authenticated:true,public_create:false,anon_create:false});
      expect(result.rows).toContainEqual({signature});
      const migration=readFileSync('supabase/migrations/'+definition.migration,'utf8');
      const functionStart=migration.indexOf('FUNCTION public.'+definition.name+'(');
      const bodyStart=migration.indexOf('AS $$',functionStart)+5;
      const bodyEnd=migration.indexOf('$$;',bodyStart);
      const expectedBody=migration.slice(bodyStart,bodyEnd);
      expect(rows[0].prosrc).toBe(expectedBody);
      expect(expectedBody).not.toMatch(/\bEXECUTE\s+/i);
      const sql=expectedBody.replace(/\bIS (?:NOT )?DISTINCT FROM\b/gi,'').replace(/\bFOR (?:UPDATE|KEY SHARE|SHARE) NOWAIT\b/gi,'');
      const refs=[...sql.matchAll(/\b(?:FROM|JOIN|UPDATE|INSERT INTO|DELETE FROM|PERFORM)\s+([a-z_][a-z0-9_.]*)/gi)].map(m=>m[1]).filter(ref=>ref!=='pg_advisory_xact_lock');
      for(const ref of refs)expect(ref).toMatch(/^(?:public\.|private\.|auth\.)/);
    }
  });
});
