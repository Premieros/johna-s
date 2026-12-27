import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {expect,it,describe} from 'vitest';
import {getDbUrl,openDb} from './db';
import {seedRlsFixture,runAs} from './rls';

const url=getDbUrl();
const local=Boolean(url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname));
const migration=readFileSync('supabase/migrations/20261227212749_reconcile_kds_latest_send_age.sql','utf8');
const reverse=readFileSync('scripts/db/rollback/20261227212749_reconcile_kds_latest_send_age_reverse.sql','utf8');
const fresh='2236c83066982a54977484adf52bbe2f',old='47cc3bad107851d6b2a0719515ee44bf';

describe.skipIf(!local)('Jonas KDS latest-send production drift reconciliation (disposable DB)',()=>{
 it('reproduces stale age, restores exact canonical station timing and keeps authorization and unfinished quantities',async()=>{
  const db=openDb(url!);await db.connect();await db.query('BEGIN');
  try{
   const ids=await seedRlsFixture(db);
   const [order,cat2,prod2,i1,i2,i3]=Array.from({length:6},()=>randomUUID());
   const stations=(await db.query("INSERT INTO public.kitchen_stations(branch_id,code,name_ar,name_en,is_active) VALUES($1,'age-test-a','Age A','Age A',true),($1,'age-test-b','Age B','Age B',true) RETURNING id,code",[ids.branchA])).rows;
   const a=stations.find(s=>s.code==='age-test-a')!.id,b=stations.find(s=>s.code==='age-test-b')!.id;
   await db.query('UPDATE public.categories SET kitchen_station_id=$1 WHERE id=$2',[a,ids.catA]);
   // The shared fixture seeds a product without a category. Bind it
   // explicitly so station A is tested, not the default main station.
   await db.query('UPDATE public.products SET category_id=$1 WHERE id=$2',[ids.catA,ids.prodA]);
   await db.query("INSERT INTO public.categories(id,name,branch_id,kitchen_station_id) VALUES($1,'Age B',$2,$3)",[cat2,ids.branchA,b]);
   await db.query("INSERT INTO public.products(id,name,branch_id,category_id,sale_price,is_active) VALUES($1,'Age item B',$2,$3,10,true)",[prod2,ids.branchA,cat2]);
   await db.query("INSERT INTO public.orders(id,order_number,branch_id,status,kitchen_status,kitchen_sent_at) VALUES($1,$2,$3,'completed','sent',now()-interval '80 minutes')",[order,'AGE-'+order,ids.branchA]);
   await db.query("INSERT INTO public.order_items(id,order_id,product_id,quantity,unit_price,total) VALUES($1,$4,$5,3,10,30),($2,$4,$5,1,10,10),($3,$4,$6,2,10,20)",[i1,i2,i3,order,ids.prodA,prod2]);
   await db.query("INSERT INTO public.order_kitchen_sends(branch_id,order_id,order_item_id,sent_quantity,sent_at,sent_by) VALUES($1,$2,$3,3,now()-interval '5 minutes',$6),($1,$2,$4,1,now()-interval '75 minutes',$6),($1,$2,$5,2,now()-interval '70 minutes',$6)",[ids.branchA,order,i1,i2,i3,ids.users.branch_manager]);
   await db.query("INSERT INTO public.order_kitchen_served_quantities(order_id,order_item_id,served_quantity) VALUES($1,$2,1)",[order,i1]);
   const metadata=async()=> (await db.query("SELECT md5(prosrc) digest,proacl::text acl,prosecdef secdef,proconfig config FROM pg_proc WHERE oid='public.get_kitchen_queue(text,uuid)'::regprocedure")).rows[0];
   const query=async()=>{
    await db.query('SET LOCAL ROLE service_role');
    try{return (await db.query("SELECT station,elapsed_seconds,items FROM public.get_kitchen_queue(NULL,$1) WHERE order_id=$2 ORDER BY station",[ids.branchA,order])).rows;}
    finally{await db.query('RESET ROLE');}
   };
   const canonical=await metadata();expect(canonical.digest).toBe(fresh);
   await db.query(reverse);expect((await metadata()).digest).toBe(old);
   const stale=await query();expect(stale).toHaveLength(2);
   expect(stale[0].elapsed_seconds).toBeGreaterThanOrEqual(4700);
   expect(stale[1].elapsed_seconds).toBeGreaterThanOrEqual(4700);
   await db.query(migration);expect(await metadata()).toEqual(canonical);
   const current=await query();expect(current).toHaveLength(2);
   // Identify station cards explicitly; result ordering can legitimately
   // change when their display ages change.
   const stationA=current.find(r=>r.station==='age-test-a'),stationB=current.find(r=>r.station==='age-test-b');
   expect(stationA).toBeDefined();expect(stationB).toBeDefined();
   expect(stationA!.elapsed_seconds).toBeGreaterThanOrEqual(290);expect(stationA!.elapsed_seconds).toBeLessThan(330);
   expect(stationB!.elapsed_seconds).toBeGreaterThanOrEqual(4150);expect(stationB!.elapsed_seconds).toBeLessThan(4300);
   for(const card of current)expect(card.items).toEqual(stale.find(oldCard=>oldCard.station===card.station)?.items);
   expect(Number(stationA!.items.find((row:{order_item_id:string})=>row.order_item_id===i1).quantity)).toBe(2);
   await db.query(migration);expect(await metadata()).toEqual(canonical);
   const denied=await runAs(db,ids.users.production_manager,'SELECT order_id FROM public.get_kitchen_queue(NULL,$1)',[ids.branchB]);
   expect(denied.error).toBeUndefined();expect(denied.rows).toHaveLength(0);
   expect((await db.query('SELECT status,kitchen_status FROM public.orders WHERE id=$1',[order])).rows).toEqual([{status:'completed',kitchen_status:'sent'}]);
  }finally{await db.query('ROLLBACK');await db.end();}
 },120000);
});
