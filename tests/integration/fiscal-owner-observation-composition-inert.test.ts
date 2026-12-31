/** Composition of real inactive native readers; no certifier or fiscal action. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success:boolean;ready:boolean;observed_only?:boolean;error?:string;stage?:string;current?:boolean;observation_digest?:string;observation?:Record<string,unknown>;blockers?:string[]};
const permissions=['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage',
 'accounting.treasury.transfer','customers.view','suppliers.view','inventory.view','raw_materials.view','inventory.ledger.view','warehouses.view','reports.costing',
 'pos.view','pos.kds_view','shifts.view','waste.view','approvals.review','purchases.view','purchases.requests','purchases.rfq','purchases.receiving'];
describe.skipIf(!local)('inactive native owner evidence observation composition',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',other='',branch2='',closeA='',closeB='',sale='',movement='';
 const first='2025-12-30',end='2025-12-31',stamp='2025-12-31T20:00:00Z';
 async function observe(actor:string,o=org,digest?:string|null){
  await db.query("SELECT set_config('app.user_id',$1,true)",[actor]);
  try{return (await db.query<{result:Result}>(digest===undefined?'SELECT private.fiscal_observe_owner_readiness($1,$2) result':'SELECT private.fiscal_observation_current($1,$2,$3) result',
    digest===undefined?[o,end]:[o,end,digest])).rows[0].result;}
  finally{await db.query('RESET app.user_id');}
 }
 async function source(branch:string,day:string,amount:number){
  const times=(await db.query<{ws:Date;we:Date}>(`SELECT (($1::date::timestamp+interval '8 hours') AT TIME ZONE 'Africa/Cairo') ws,
   ((($1::date+1)::timestamp+interval '3 hours') AT TIME ZONE 'Africa/Cairo') we`,[day])).rows[0];
  return (await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
   VALUES($1,$2,'closed',$3,$3,$4) RETURNING id`,[branch,day,times.we,{success:true,business_day_mode:'fixed_time',window_start:times.ws.toISOString(),
    window_end:times.we.toISOString(),cash_sales:amount,cash_expenses:0,cash_purchases:0,cash_after_outflows:amount,payment_methods:[{method:'card',sales_total:5}]}])).rows[0].id;
 }
 async function state(){
  return (await db.query(`SELECT (SELECT count(*)::int FROM private.fiscal_verified_branch_packet) packets,
    (SELECT count(*)::int FROM private.fiscal_close_proposal) proposals,(SELECT count(*)::int FROM private.fiscal_period_receipt) receipts,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY branch_id) FROM private.fiscal_period_registry r WHERE organization_id=$1) registry,
    (SELECT jsonb_agg(jsonb_build_array(id,md5(to_jsonb(c)::text)) ORDER BY id) FROM public.daily_closes c WHERE id=ANY($2::uuid[])) original_closes`,[org,[closeA,closeB]])).rows[0];
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  org=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].id;
  other=(await db.query<{id:string}>('SELECT organization_id id FROM public.branches WHERE id=$1',[ids.branchB])).rows[0].id;
  branch2=(await db.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA composition branch',$1) RETURNING id",[org])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=(permissions-'accounting.treasury.main_cash.pay')||$1::jsonb WHERE role='owner'",[JSON.stringify(permissions)]);
  await db.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.owner,branch2]);
  for(const b of [ids.branchA,branch2])await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision,first_period_start) VALUES($1,$2,0,$3)',[b,org,first]);
  closeA=await source(ids.branchA,end,40);closeB=await source(branch2,end,50);await source(ids.branchB,end,999);
  sale=(await db.query<{id:string}>(`INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,customer_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at)
   VALUES($1,$2,$3,$4,10,0,0,10,10,'cash','completed',$5) RETURNING id`,['QA-'+randomUUID(),ids.branchA,ids.whA,ids.custA,stamp])).rows[0].id;
  movement=(await db.query<{id:string}>(`INSERT INTO public.inventory_ledger(product_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,entry_type,reference_type,reference_id,created_at)
   VALUES($1,$2,$3,-1,2,-2,'sale','sale',$4,$5) RETURNING id`,[ids.prodA,ids.branchA,ids.whA,sale,stamp])).rows[0].id.toString();
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 it('retains each real independent permission, owner and full scope; no partial observation or direct grants',async ctx=>{
  if(!available)return ctx.skip();const original=await state();
  expect(await observe(ids.users.super_admin)).toMatchObject({success:false,ready:false,stage:'saved_closes',error:'FISCAL_OWNER_REQUIRED'});
  expect(await observe(ids.users.owner,other)).toMatchObject({success:false,ready:false,stage:'saved_closes',error:'FISCAL_OWNER_REQUIRED'});
  for(const [permission,stage,error] of [['accounting.treasury.transfer','treasury','FISCAL_TREASURY_AUTH_REQUIRED'],['suppliers.view','party','FISCAL_PARTY_AUTH_REQUIRED'],
    ['inventory.ledger.view','inventory','FISCAL_INVENTORY_AUTH_REQUIRED'],['approvals.review','open_work','FISCAL_OPEN_WORK_AUTH_REQUIRED']]){
   await db.query('SAVEPOINT deny_stage');try{
    await db.query("UPDATE public.roles SET permissions=permissions-$1::text WHERE role='owner'",[permission]);
    expect(await observe(ids.users.owner)).toEqual({success:false,ready:false,stage,error});
   }finally{await db.query('ROLLBACK TO SAVEPOINT deny_stage');await db.query('RELEASE SAVEPOINT deny_stage');}
  }
  for(const signature of ['private.fiscal_observe_owner_readiness(uuid,date)','private.fiscal_observation_current(uuid,date,text)']){
   expect((await db.query("SELECT has_function_privilege('authenticated',$1,'EXECUTE') auth,has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('service_role',$1,'EXECUTE') service",[signature])).rows[0]).toEqual({auth:false,anon:false,service:false});
  }
  expect(await state()).toEqual(original);
 });
 it('all real readers invoked, exact shared scope/revisions and saved close identities, deterministic observed digest never readiness',async ctx=>{
  if(!available)return ctx.skip();const before=await state(),r=await observe(ids.users.owner);
  expect(r).toMatchObject({success:true,ready:false,observed_only:true});
  expect(r.observation_digest).toMatch(/^[0-9a-f]{32}$/);
  const o=r.observation!;
  expect([...(o.branch_scope as string[])].sort()).toEqual([ids.branchA,branch2].sort());
  expect(o.registry_revisions).toEqual({[ids.branchA]:0,[branch2]:0});
  for(const stage of ['saved_closes','treasury','party','inventory','open_work'])expect(o[stage]).toMatchObject({success:true,ready:false,observed_only:true});
  expect((o.saved_closes as {branches:Record<string,{missing_dates:string[]}>}).branches[ids.branchA].missing_dates).toEqual([first]);
  expect((o.treasury as {branches:Record<string,{saved_movements:unknown[]}>}).branches[ids.branchA].saved_movements).toMatchObject([{daily_close_id:closeA,cash_after_outflows:40,card_recorded:5,bank_settled:null}]);
  expect((o.party as {sources:unknown[]}).sources).toEqual(expect.arrayContaining([expect.objectContaining({id:sale,verified_historical_amount:null})]));
  expect((o.inventory as {sources:unknown[]}).sources).toEqual(expect.arrayContaining([expect.objectContaining({id:movement,verified_closing_quantity:null})]));
  expect((o.open_work as {current_sources:unknown[]}).current_sources).toEqual(expect.arrayContaining([expect.objectContaining({id:ids.shiftA,historical_status_verified:false})]));
  expect(JSON.stringify(o)).not.toContain(ids.branchB);
  expect(await observe(ids.users.owner)).toEqual(r);
  expect(await observe(ids.users.owner,org,r.observation_digest)).toEqual({success:true,ready:false,observed_only:true,current:true});
  expect(await observe(ids.users.owner,org,null)).toEqual({success:false,ready:false,current:false,error:'FISCAL_DIAGNOSTIC_STALE'});
  expect(await state()).toEqual(before);
 });
 it('new genuine source or revision invalidates prior observed digest; missing registry blocks instead of fabricating readiness',async ctx=>{
  if(!available)return ctx.skip();const prior=await observe(ids.users.owner),original=await state();
  await db.query('SAVEPOINT source_change');try{
   await source(ids.branchA,first,25);
   const changed=await observe(ids.users.owner);
   expect(changed).toMatchObject({success:true,ready:false});
   expect(changed.observation_digest).not.toBe(prior.observation_digest);
   expect(await observe(ids.users.owner,org,prior.observation_digest)).toEqual({success:false,ready:false,current:false,error:'FISCAL_DIAGNOSTIC_STALE'});
   await db.query('UPDATE private.fiscal_period_registry SET evidence_revision=1 WHERE branch_id=$1',[ids.branchA]);
   const revised=await observe(ids.users.owner);
   expect(revised.observation_digest).not.toBe(changed.observation_digest);
   expect(await observe(ids.users.owner,org,changed.observation_digest)).toEqual({success:false,ready:false,current:false,error:'FISCAL_DIAGNOSTIC_STALE'});
   await db.query('DELETE FROM private.fiscal_period_registry WHERE branch_id=$1',[branch2]);
   expect(await observe(ids.users.owner)).toEqual({success:false,ready:false,error:'FISCAL_DIAGNOSTIC_REVISION_UNVERIFIED'});
   expect((await state()).original_closes).toEqual(original.original_closes);
  }finally{await db.query('ROLLBACK TO SAVEPOINT source_change');await db.query('RELEASE SAVEPOINT source_change');}
  expect(await observe(ids.users.owner)).toEqual(prior);
  expect(await state()).toEqual(original);
  expect((await db.query('SELECT private.fiscal_stage_ready($1) ready',[org])).rows[0].ready).toBe(false);
 });
});