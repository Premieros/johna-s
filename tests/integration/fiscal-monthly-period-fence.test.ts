import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getDbUrl, openDb } from './db';

const url=getDbUrl();
describe.skipIf(!url)('monthly/annual fiscal date fence (future integration; inert fixture only)',()=>{
  it('uses one contiguous sealed-through date across months and years, without sealing any real records',async()=>{
    const client=openDb(url!);
    await client.connect();
    try {
      const marker=await client.query("SELECT to_regprocedure('auth.is_ci_stub()') IS NOT NULL AS present");
      if (!marker.rows[0].present) throw new Error('Disposable CI stub required; no fixture writes permitted');
      expect((await client.query('SELECT auth.is_ci_stub() AS stub')).rows[0].stub).toBe(true);
      await client.query('BEGIN');
      try {
        const org=(await client.query('INSERT INTO public.organizations(name,slug) VALUES($1,$2) RETURNING id',['Fiscal month fixture',randomUUID()])).rows[0].id as string;
        const makeBranch=async()=> (await client.query('INSERT INTO public.branches(name,organization_id) VALUES($1,$2) RETURNING id',['Month fixture '+randomUUID(),org])).rows[0].id as string;
        const a=await makeBranch(), b=await makeBranch();
        // Synthetic registry seeds/updates model period state only. No actual
        // owner approval, activation, accounting posting, or historical edits.
        const insert='INSERT INTO private.fiscal_period_registry(branch_id,organization_id,sealed_through,evidence_revision) VALUES($1,$2,$3,$4)';
        await client.query(insert,[a,org,'2024-01-31',1]);
        await client.query(insert,[b,org,null,1]);
        const guard='SELECT private.fiscal_assert_open_date($1,$2,$3)';
        const allowed=async(branch:string,date:string)=>{ await client.query(guard,[org,branch,date]); };
        const denied=async(branch:string,date:string)=>{
          await client.query('SAVEPOINT monthly_denied');
          try { await expect(client.query(guard,[org,branch,date])).rejects.toThrow(/FISCAL_PERIOD_SEALED/); }
          finally { await client.query('ROLLBACK TO SAVEPOINT monthly_denied'); await client.query('RELEASE SAVEPOINT monthly_denied'); }
        };
        await denied(a,'2024-01-31');
        await denied(a,'2023-12-31');
        await allowed(a,'2024-02-01'); // a new correction/return's effective date
        await allowed(b,'2024-01-31'); // independent branch
        const p=randomUUID();
        await client.query('INSERT INTO private.fiscal_close_proposal(id,organization_id,proposed_by,request_id,period_end,branch_revisions,evidence) VALUES($1,$2,$3,$4,$5,$6,$7)',
          [p,org,randomUUID(),randomUUID(),'2024-02-29',{[a]:1},{fixture_only:true}]);
        const current=async()=> (await client.query('SELECT private.fiscal_proposal_current($1,$2,$3) AS ok',[org,p,[a]])).rows[0].ok;
        expect(await current()).toBe(true);
        // Simulate later registry state for a leap-February seal. This is NOT
        // a supported activation endpoint or demonstration of close semantics.
        await client.query('UPDATE private.fiscal_period_registry SET sealed_through=$2,evidence_revision=2 WHERE branch_id=$1',[a,'2024-02-29']);
        expect(await current()).toBe(false);
        await denied(a,'2024-02-29');
        await allowed(a,'2024-03-01');
        await allowed(b,'2024-02-29');
        // Synthetic annual boundary: prior sealed monthly dates remain sealed.
        await client.query('UPDATE private.fiscal_period_registry SET sealed_through=$2,evidence_revision=3 WHERE branch_id=$1',[a,'2024-12-31']);
        await denied(a,'2024-02-29');
        await denied(a,'2024-12-31');
        await allowed(a,'2025-01-01'); // valid new effective date, old source unchanged
        await allowed(b,'2024-12-31');
        expect(await current()).toBe(false);
      } finally { await client.query('ROLLBACK'); }
    } finally { await client.end(); }
  });
});
