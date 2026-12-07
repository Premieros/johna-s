import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { runAsPersist, seedRlsFixture, type RlsIds } from './rls';

const dbUrl = getDbUrl();

describe.skipIf(!dbUrl)('fixed-time business-day cutoff regression', () => {
  let client: pg.Client;
  let ids: RlsIds;
  let activeDate: string;

  beforeAll(async () => {
    client = openDb(dbUrl!);
    await client.connect();
    await client.query('BEGIN');
    ids = await seedRlsFixture(client);
    await client.query(`UPDATE public.branch_settings SET business_day_mode='fixed_time',
      business_day_start='08:00',business_day_end='02:30' WHERE branch_id=$1`, [ids.branchA]);
    await client.query('DELETE FROM public.daily_closes WHERE branch_id=$1', [ids.branchA]);
    await client.query('DELETE FROM public.business_day_state WHERE branch_id=$1', [ids.branchA]);
    activeDate = (await client.query<{ d: string }>(
      'SELECT private.max_reachable_business_state_date($1,now())::text AS d', [ids.branchA]
    )).rows[0].d;
  });

  afterAll(async () => {
    await client.query('ROLLBACK').catch(() => {});
    await client.end().catch(() => {});
  });

  it('rejects a reachable but not-yet-due day even with no open shift', async () => {
    await client.query(`UPDATE public.shifts SET status='closed',closed_at=now()
      WHERE branch_id=$1 AND status='open'`, [ids.branchA]);
    const result = await runAsPersist(client, ids.users.super_admin,
      'SELECT public.day_close($1,$2::date) AS r', [ids.branchA, activeDate]);
    expect(result.error).toBeUndefined();
    expect(result.rows[0].r).toMatchObject({success:false,error:'BUSINESS_DAY_NOT_FINISHED'});
    const count = await client.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM public.daily_closes WHERE branch_id=$1 AND business_date=$2::date',
      [ids.branchA, activeDate]);
    expect(count.rows[0].c).toBe(0);
  });

  it('does not invert the report range even when persisted started_at is in the future', async () => {
    await client.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at)
      VALUES($1,$2::date,now()+interval '1 day',now())
      ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,
      [ids.branchA, activeDate]);
    await client.query(`UPDATE public.shifts SET status='open',opened_at=now()-interval '1 hour',closed_at=NULL WHERE id=$1`,[ids.shiftA]);
    const window = await client.query<{ valid: boolean; capped: boolean }>(`
      WITH w AS (SELECT public._resolve_business_day_window($1,$2::date) AS j)
      SELECT (j->>'start_at')::timestamptz<=(j->>'end_at')::timestamptz AS valid,
        (j->>'end_at')::timestamptz<=private.business_day_fixed_cutoff($1,$2::date) AS capped FROM w
    `,[ids.branchA,activeDate]);
    expect(window.rows[0]).toEqual({valid:true,capped:true});
  });

  it('does not move the fixed-time day when another shift starts', async () => {
    await client.query(`UPDATE public.business_day_state SET started_at=now()-interval '3 hours' WHERE branch_id=$1`,[ids.branchA]);
    const before = await client.query<{ started_at: string; business_date: string }>(
      'SELECT started_at::text,business_date::text FROM public.business_day_state WHERE branch_id=$1',[ids.branchA]);
    await client.query('SELECT public._ensure_business_day_state($1)',[ids.branchA]);
    const after = await client.query<{ started_at: string; business_date: string }>(
      'SELECT started_at::text,business_date::text FROM public.business_day_state WHERE branch_id=$1',[ids.branchA]);
    expect(after.rows[0]).toEqual(before.rows[0]);
  });
});
