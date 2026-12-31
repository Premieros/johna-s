import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getDbUrl, openDb } from './db';

const dbUrl = getDbUrl();
describe.skipIf(!dbUrl || !['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname))('inert fiscal foundation (disposable CI schema only)', () => {
  it('keeps registry private and empty; validates exact immutable synthetic scope and effective date', async () => {
    const client = openDb(dbUrl!);
    await client.connect();
    try {
      const marker = await client.query("SELECT to_regprocedure('auth.is_ci_stub()') IS NOT NULL AS present");
      if (!marker.rows[0].present) throw new Error('Disposable CI stub required; no fixture writes permitted');
      expect((await client.query('SELECT auth.is_ci_stub() AS stub')).rows[0].stub).toBe(true);
      await client.query('BEGIN');
      try {
        for (const table of ['fiscal_period_registry','fiscal_close_proposal']) {
          const meta = await client.query(
            `SELECT c.relrowsecurity AS rls, has_table_privilege('anon',c.oid,'SELECT') AS anon_read,
               has_table_privilege('authenticated',c.oid,'INSERT') AS auth_write,
               has_table_privilege('authenticated',c.oid,'SELECT') AS auth_read,
               has_table_privilege('service_role',c.oid,'INSERT') AS service_write,
               has_table_privilege('service_role',c.oid,'SELECT') AS service_read
             FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname='private' AND c.relname=$1`, [table]);
          expect(meta.rows).toEqual([{rls:true,anon_read:false,auth_write:false,auth_read:false,service_write:false,service_read:false}]);
        }
        const fn = await client.query(`SELECT count(*)::int AS count, bool_or(
           has_function_privilege('anon',p.oid,'EXECUTE') OR
           has_function_privilege('authenticated',p.oid,'EXECUTE') OR
           has_function_privilege('service_role',p.oid,'EXECUTE')) AS any_grant
           FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
           WHERE n.nspname='private' AND p.proname=ANY($1)`,
          [['fiscal_verify_registry_scope','fiscal_assert_open_date','fiscal_scope_revisions','fiscal_proposal_insert_guard','fiscal_immutable_proposal','fiscal_proposal_current','fiscal_exact_proposal']]);
        expect(fn.rows[0]).toEqual({count:7,any_grant:false});
        expect((await client.query('SELECT count(*)::int AS n FROM private.fiscal_period_registry')).rows[0].n).toBe(0);
        expect((await client.query('SELECT count(*)::int AS n FROM private.fiscal_close_proposal')).rows[0].n).toBe(0);

        const org=async () => (await client.query('INSERT INTO public.organizations(name,slug) VALUES($1,$2) RETURNING id',['Fiscal fixture',randomUUID()])).rows[0].id as string;
        const branch=async (id:string) => (await client.query('INSERT INTO public.branches(name,organization_id) VALUES($1,$2) RETURNING id',['Fiscal fixture '+randomUUID(),id])).rows[0].id as string;
        const o=await org(), other=await org(), a=await branch(o), b=await branch(o), c=await branch(other);
        async function rejects(sql:string,params:unknown[],match:RegExp) {
          await client.query('SAVEPOINT fiscal_fixture_reject');
          try { await expect(client.query(sql,params)).rejects.toThrow(match); }
          finally { await client.query('ROLLBACK TO SAVEPOINT fiscal_fixture_reject'); await client.query('RELEASE SAVEPOINT fiscal_fixture_reject'); }
        }
        const insert='INSERT INTO private.fiscal_period_registry(branch_id,organization_id,sealed_through,evidence_revision) VALUES($1,$2,$3,$4)';
        await rejects(insert,[c,o,null,0],/FISCAL_BRANCH_SCOPE_UNKNOWN/);
        await client.query(insert,[a,o,'2026-12-31',1]);
        await client.query(insert,[b,o,null,2]);
        const guard='SELECT private.fiscal_assert_open_date($1,$2,$3)';
        await client.query(guard,[o,a,'2027-01-01']); // New effective date, old document linkage remains future writer contract.
        await rejects(guard,[o,a,'2026-12-31'],/FISCAL_PERIOD_SEALED/);
        await rejects(guard,[o,a,null],/FISCAL_EFFECTIVE_DATE_UNKNOWN/);
        await rejects(guard,[o,c,'2027-01-01'],/FISCAL_BRANCH_SCOPE_UNKNOWN/);

        const p=randomUUID(), request=randomUUID(), actor=randomUUID();
        const revision={[a]:1,[b]:2};
        const evidence={decisions:[{kind:'keep',original:100,target:100,delta:0}]};
        const add='INSERT INTO private.fiscal_close_proposal(id,organization_id,proposed_by,request_id,period_end,branch_revisions,evidence) VALUES($1,$2,$3,$4,$5,$6,$7)';
        await rejects(add,[p,o,actor,request,'2026-12-31',{[a]:1,[c]:1},evidence],/FISCAL_PROPOSAL_SCOPE_UNKNOWN/);
        await client.query(add,[p,o,actor,request,'2026-12-31',revision,evidence]);
        const current=async (scope:string[]) => (await client.query('SELECT private.fiscal_proposal_current($1,$2,$3) AS ok',[o,p,scope])).rows[0].ok;
        expect(await current([b,a])).toBe(true);
        expect(await current([a])).toBe(false);
        expect(await current([a,a,b])).toBe(false);
        expect(await current([a,c])).toBe(false);
        const exact='SELECT private.fiscal_exact_proposal($1,$2,$3,$4,$5,$6) AS id';
        expect((await client.query(exact,[o,request,actor,'2026-12-31',revision,evidence])).rows[0].id).toBe(p);
        expect((await client.query(exact,[o,request,actor,'2026-12-31',revision,{}])).rows[0].id).toBeNull();
        await rejects('UPDATE private.fiscal_close_proposal SET evidence=\'{}\' WHERE id=$1',[p],/FISCAL_PROPOSAL_IMMUTABLE/);
        await rejects('DELETE FROM private.fiscal_close_proposal WHERE id=$1',[p],/FISCAL_PROPOSAL_IMMUTABLE/);
        await client.query('UPDATE private.fiscal_period_registry SET evidence_revision=3 WHERE branch_id=$1',[b]);
        expect(await current([a,b])).toBe(false);
      } finally { await client.query('ROLLBACK'); }
    } finally { await client.end(); }
  });
});
