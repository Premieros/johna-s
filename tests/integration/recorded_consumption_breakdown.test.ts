import { randomUUID } from 'node:crypto';
import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import type pg from 'pg';
import { getDbUrl,openDb } from './db';
import { runAs,seedRlsFixture,type RlsIds } from './rls';
import type { ConsumptionLatestResult } from '../../src/api/domains/reporting';

const url=getDbUrl();
const local=!!url && ['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('recorded historical consumption — owned localhost',()=>{
 let db:pg.Client;
 let ids:RlsIds;
 let saleItem:string;
 const raw=randomUUID(),unit=randomUUID(),ready=randomUUID(),unattributed=randomUUID();
 const prefix='recorded-'+randomUUID().slice(0,8);
 const refNum='recorded-consumption-fixture';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');await db.query("SET LOCAL statement_timeout='8s'");
  ids=await seedRlsFixture(db);
  await db.query(`UPDATE public.roles SET permissions=permissions || '["reports.view","reports.costing","history.unlimited"]'::jsonb WHERE role='branch_manager'`);
  ({id:saleItem}=(await db.query('SELECT id FROM public.sale_items WHERE sale_id=$1 AND product_id=$2',[ids.saleA,ids.prodA])).rows[0]);
  await db.query(`INSERT INTO public.raw_materials(id,code,name,branch_id,default_cost) VALUES($1,$2,$3,$4,0)`,[raw,prefix+'-raw',prefix+' Flour',ids.branchA]);
  await db.query(`INSERT INTO public.inventory_units(id,code,name,branch_id,unit_type) VALUES($1,$2,$3,$4,'manufactured'),($5,$6,$7,$4,'ready')`,
    [unit,prefix+'-unit',prefix+' Patty',ids.branchA,ready,prefix+'-ready',prefix+' Ready']);
  await db.query(`INSERT INTO public.inventory_ledger(raw_material_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,entry_type,reference_type,reference_id,reference_number,created_at)
    VALUES ($1,$2,$3,-4,10,-40,'sale','sale',$4,$5,CURRENT_DATE-INTERVAL '12 hours'),
      ($1,$2,$3,1,10,10,'refund','sale',$4,$5,CURRENT_DATE-INTERVAL '12 hours'),
      ($1,$2,$3,-2,5,-10,'kitchen_send','kitchen_send',$6,$5,CURRENT_DATE-INTERVAL '12 hours'),
      ($1,$2,$3,1,5,5,'kitchen_void','kitchen_send',$6,$5,CURRENT_DATE-INTERVAL '12 hours'),
      ($1,$2,$3,-9,10,-90,'waste','waste',$6,$5,CURRENT_DATE-INTERVAL '12 hours')`,
   [raw,ids.branchA,ids.whA,ids.saleA,refNum,unattributed]);
  await db.query(`INSERT INTO public.inventory_unit_entries(unit_id,branch_id,warehouse_id,quantity,unit_cost,entry_type,reference_type,reference_id,reference_number,source_sale_item_id,created_at)
    VALUES ($1,$2,$3,-4,10,'sale','sale',$4,$5,$6,CURRENT_DATE-INTERVAL '12 hours'),
      ($1,$2,$3,1,10,'refund','sale',$4,$5,NULL,CURRENT_DATE-INTERVAL '12 hours'),
      ($7,$2,$3,-5,10,'sale','sale',$4,$5,$6,CURRENT_DATE-INTERVAL '12 hours')`,
   [unit,ids.branchA,ids.whA,ids.saleA,refNum,saleItem,ready]);
 });
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 function report(group:string,size=100,days=31,branch=ids.branchA,user=ids.users.branch_manager){
  return runAs(db,user,'SELECT public.get_recorded_consumption_breakdown($1,CURRENT_DATE-$2::integer,CURRENT_DATE,$3,$4,0,$5) r',[branch,days,group,prefix,size]);
 }
 const value=(r:Awaited<ReturnType<typeof report>>)=>{expect(r.error).toBeUndefined();return r.rows[0].r as ConsumptionLatestResult;};
 it('reconciles recorded issues, refunds and cancels; preserves unattributed rows and ignores independent waste',async()=>{
  const monthly=value(await report('product'));
  expect(monthly.pricing_basis).toBe('recorded_ledger');
  expect(monthly.rows.find(r=>r.product_id===ids.prodA)).toMatchObject({consumed_quantity:4,returned_quantity:1,net_quantity:3,consumption_value:30});
  expect(monthly.rows.find(r=>r.product_id===null)).toMatchObject({consumed_quantity:2,returned_quantity:1,net_quantity:1,consumption_value:5});
  expect(monthly.summary).toMatchObject({count:2,total:35,unattributed_count:1,complete:false});
  const singlePage=value(await report('product',1));
  expect(singlePage.rows).toHaveLength(1);expect(singlePage.summary).toEqual(monthly.summary);
  expect(value(await report('product',5000,365)).rows).toEqual(monthly.rows);
  await db.query('UPDATE public.raw_materials SET default_cost=999 WHERE id=$1',[raw]);
  expect(value(await report('product',5000,365)).rows).toEqual(monthly.rows);
 });
 it('shows only actual manufactured stock movements',async()=>{
  const result=value(await report('unit'));
  expect(result.manufactured_units).toHaveLength(1);
  expect(result.manufactured_units?.[0]).toMatchObject({inventory_unit_id:unit,product_id:ids.prodA,consumed_quantity:4,returned_quantity:1,net_quantity:3});
  expect(result.rows).toHaveLength(0);
 });
 it('honors branch and costing permission and does not widen the query',async()=>{
  expect((await report('product',100,31,ids.branchB)).error).toBe('BRANCH_ACCESS_DENIED');
  expect((await report('unit',100,31,ids.branchA,ids.users.cashier)).error).toContain('PERMISSION_DENIED');
  expect((await report('invalid')).error).toBe('INVALID_REPORT_OPTIONS');
  expect((await report('product',5001)).error).toBe('INVALID_REPORT_OPTIONS');
 });
});
