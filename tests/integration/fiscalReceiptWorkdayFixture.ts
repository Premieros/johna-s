import type pg from 'pg';
// Owned rollback-only fixture: use the actual branch date resolver and exact
// configured start/end. Never equate the Cairo calendar with the workdate.
export async function configureReceiptFixtureStart(db:pg.Client,branch:string,start:string){
 await db.query("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time',$2::time,'23:59:59') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode='fixed_time',business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branch,start]);
 return (await db.query<{d:string;calendar:string}>("SELECT private.current_fixed_business_date($1,now())::text d,(now() AT TIME ZONE 'Africa/Cairo')::date::text calendar",[branch])).rows[0];
}
export async function configureReceiptFixtureState(db:pg.Client,org:string,branch:string,start:string){
 const d=await configureReceiptFixtureStart(db,branch,start);
 await db.query(`INSERT INTO public.business_day_state(branch_id,business_date,started_at) VALUES($1,$2,($2::date::timestamp+$3::time) AT TIME ZONE 'Africa/Cairo') ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[branch,d.d,start]);
 return (await db.query<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[org,branch])).rows[0].d;
}
export async function alternateReceiptFixtureStart(db:pg.Client,branch:string){
 const r=(await db.query<{start:string}>("SELECT business_day_start::text start FROM public.branch_settings WHERE branch_id=$1",[branch])).rows[0];
 if(r?.start==='00:00:00')return '23:59:59.999999';
 if(r?.start==='23:59:59.999999')return '00:00';
 throw new Error('Unknown owned fiscal receipt fixture start');
}
