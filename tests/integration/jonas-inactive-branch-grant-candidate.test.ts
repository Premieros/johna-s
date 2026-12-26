import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getDbUrl, openDb } from './db';

const dbUrl = getDbUrl();
// This candidate changes a database function inside a disposable transaction.
// Require both a loopback connection and the repository's native CI auth stub.
const local = !!dbUrl && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(dbUrl).hostname);

describe.skipIf(!local)('Jonas inactive-branch-grant candidate — native RLS', () => {
  it('denies stale inactive tokens with existing explicit grants without removing grants or broadening active scope', async () => {
    const db = openDb(dbUrl!);
    await db.connect();
    const [a, b, c, employee, admin, unknown] = Array.from({ length: 6 }, () => randomUUID());
    const role = `qa_grant_${randomUUID().slice(0, 8)}`;
    const action = `qa_grant_${randomUUID()}`;
    const q = (sql: string, args: unknown[] = []) => db.query(sql, args);
    let transaction = false;
    try {
      const marker = await q("SELECT to_regprocedure('auth.is_ci_stub()') IS NOT NULL ok");
      expect(marker.rows[0].ok).toBe(true);
      expect((await q('SELECT auth.is_ci_stub() ok')).rows[0].ok).toBe(true);
      await q('BEGIN');
      transaction = true;

      await q("INSERT INTO public.branches(id,name) VALUES ($1,'QA Grant A'),($2,'QA Grant B'),($3,'QA Grant C')", [a, b, c]);
      await q('INSERT INTO public.branch_settings(branch_id) VALUES ($1),($2),($3) ON CONFLICT (branch_id) DO NOTHING', [a,b,c]);
      await q("INSERT INTO public.roles(role,name_ar,name_en,permissions,scope,is_active) VALUES ($1,'QA','QA','[]'::jsonb,'global',true)",[role]);
      // Identical isolated fixture technique used by user-management tests.
      // This is only synthetic account setup; RLS/triggers are enabled for all
      // subsequent authenticated checks, including attempted writes.
      await q("SET LOCAL session_replication_role = 'replica'");
      try {
        await q("INSERT INTO public.users(id,email,username,full_name,role,branch_id,is_active) VALUES ($1,$2,$3,'QA Employee',$4,$5,true),($6,$7,$8,'QA Admin','super_admin',$5,true)", [employee, `${employee}@test.local`, `qa_${employee.slice(0,8)}`,role,a,admin,`${admin}@test.local`,`qa_${admin.slice(0,8)}`]);
      } finally {
        await q("SET LOCAL session_replication_role = 'origin'");
      }
      // Employee's primary branch is A. B is an explicit grant, C unauthorized.
      // The stored explicit grant must survive both deactivation and the patch.
      await q('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES ($1,$2)', [employee,b]);

      async function asUser<T>(user: string, fn: () => Promise<T>): Promise<T> {
        await q('RESET ROLE');
        await q("SELECT set_config('app.user_id',$1,true)",[user]);
        await q('SET LOCAL ROLE authenticated');
        try {
          return await fn();
        } finally {
          await q('RESET ROLE');
          await q('RESET app.user_id');
        }
      }
      async function accessMatrix(user: string) {
        return asUser(user, async () => (await q('SELECT public.user_may_access_branch($1) a,public.user_may_access_branch($2) b,public.user_may_access_branch($3) c',[a,b,c])).rows[0]);
      }
      async function accessibleSettings(user: string) {
        return asUser(user, async () => (await q('SELECT branch_id FROM public.branch_settings WHERE branch_id=ANY($1::uuid[]) ORDER BY branch_id',[[a,b,c]])).rows.map(r=>String(r.branch_id)).sort());
      }
      async function auditWriteAllowed(user: string, branch: string) {
        return asUser(user,async()=>{
          // Non-financial write into an isolated synthetic audit event. Do not
          // use RETURNING: audit read permissions are independent of insert.
          await q('SAVEPOINT candidate_audit_write');
          try {
            const r=await q('INSERT INTO public.audit_log(user_id,action,branch_id) VALUES ($1,$2,$3)',[user,action,branch]);
            expect(r.rowCount).toBe(1);
            await q('ROLLBACK TO SAVEPOINT candidate_audit_write');
            return true;
          } catch (error) {
            await q('ROLLBACK TO SAVEPOINT candidate_audit_write');
            // A generic failed write does not count as an authorization denial.
            const e=error as {code?:string;message?:string};
            expect(e.code).toBe('42501');
            expect(e.message).toMatch(/row-level security/i);
            return false;
          } finally {
            await q('RELEASE SAVEPOINT candidate_audit_write');
          }
        });
      }
      async function setActive(active: boolean) {
        await q('RESET ROLE');
        await q("SET LOCAL session_replication_role = 'replica'");
        try {
          // Synthetic fixture lifecycle only, no real user or session touched.
          await q('UPDATE public.users SET is_active=$2 WHERE id=$1',[employee,active]);
        } finally {
          await q("SET LOCAL session_replication_role = 'origin'");
        }
      }
      async function grantCount() {
        return (await q('SELECT count(*)::int n FROM public.user_branch_access WHERE user_id=$1 AND branch_id=$2',[employee,b])).rows[0].n;
      }

      const migration=readFileSync('supabase/migrations/20261226195515_jonas_block_inactive_branch_grants.sql','utf8');
      // Reconstruct the exact prior helper inside this isolated rollback-only
      // fixture, even when CI has already replayed the approved migration.
      const legacy=migration.replace('      JOIN public.users u ON u.id = uba.user_id AND u.is_active = true\n','');
      expect(legacy).not.toBe(migration);
      await q(legacy);
      expect(await accessMatrix(employee)).toEqual({a:true,b:true,c:false});
      expect(await accessibleSettings(employee)).toEqual([a,b].sort());
      expect(await accessMatrix(admin)).toEqual({a:true,b:true,c:true});
      expect(await accessMatrix(unknown)).toEqual({a:false,b:false,c:false});
      await setActive(false);
      // Reproduce the exact current main defect in a disposable DB: the same
      // authenticated subject is now inactive, yet the explicit grant still
      // passes the helper and branch_settings's real RLS SELECT policy.
      expect(await accessMatrix(employee)).toEqual({a:false,b:true,c:false});
      expect(await accessibleSettings(employee)).toContain(b);
      expect(await auditWriteAllowed(employee,b)).toBe(true);
      expect(await grantCount()).toBe(1);

      const functionAcl = await q("SELECT proowner::text,proacl::text FROM pg_proc WHERE oid='public.user_may_access_branch(uuid)'::regprocedure");
      await q(migration);
      expect((await q("SELECT proowner::text,proacl::text FROM pg_proc WHERE oid='public.user_may_access_branch(uuid)'::regprocedure")).rows).toEqual(functionAcl.rows);

      // Same stale subject, unchanged stored grant: both direct and explicit
      // reads/writes must now fail. No logout or grant deletion is needed.
      expect(await accessMatrix(employee)).toEqual({a:false,b:false,c:false});
      expect(await accessibleSettings(employee)).toEqual([]);
      expect(await auditWriteAllowed(employee,a)).toBe(false);
      expect(await auditWriteAllowed(employee,b)).toBe(false);
      expect(await grantCount()).toBe(1);

      // Re-enable fixture only: pre-existing authorized access resumes, C
      // stays denied. Global super-admin semantics are unchanged.
      await setActive(true);
      expect(await accessMatrix(employee)).toEqual({a:true,b:true,c:false});
      expect(await accessibleSettings(employee)).toEqual([a,b].sort());
      expect(await auditWriteAllowed(employee,a)).toBe(true);
      expect(await auditWriteAllowed(employee,b)).toBe(true);
      expect(await auditWriteAllowed(employee,c)).toBe(false);
      expect(await accessMatrix(admin)).toEqual({a:true,b:true,c:true});
      expect(await accessMatrix(unknown)).toEqual({a:false,b:false,c:false});
      expect(await grantCount()).toBe(1);
      expect((await q('SELECT count(*)::int n FROM public.audit_log WHERE action=$1',[action])).rows[0].n).toBe(0);
    } finally {
      if (transaction) await q('ROLLBACK').catch(()=>{});
      await db.end();
    }
  },30000);
});
