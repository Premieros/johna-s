/**
 * Test-only canonical cash-writer replay for a future owner-count boundary.
 * This deliberately does NOT install a guard, create an anchor or approve a close.
 * Existing real RPCs run on a synthetic owned/local integration fixture and roll back.
 * Evidence digest is a diagnostic test oracle, NOT a proposed production scan.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { canImpersonate, runAsPersist, seedRlsFixture, type RlsIds } from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);

type Evidence=Record<'closes'|'shifts'|'shift_ops'|'sales'|'expenses'|'purchases'|'receipts'|'supplier_payments'|'treasury',string>;
async function capture(client:pg.Client,branch:string):Promise<Evidence>{
 // Every query is limited to the synthetic branch; ordering makes changes observable.
 const {rows}=await client.query<{e:Evidence}>(`
 SELECT jsonb_build_object(
  'closes',(SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) FROM public.daily_closes x WHERE x.branch_id=$1),
  'shifts',(SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) FROM public.shifts x WHERE x.branch_id=$1),
  'shift_ops',(SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) FROM public.shift_operations x JOIN public.shifts s ON s.id=x.shift_id WHERE s.branch_id=$1),
  'sales',(SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) FROM public.sales x WHERE x.branch_id=$1),
  'expenses',(SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) FROM public.expenses x WHERE x.branch_id=$1),
  'purchases',(SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) FROM public.purchases x WHERE x.branch_id=$1),
  'receipts',(SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) FROM public.customer_payments x WHERE x.branch_id=$1),
  'supplier_payments',(SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) FROM public.supplier_payments x WHERE x.branch_id=$1),
  'treasury',(SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) FROM public.treasury_transactions x WHERE x.branch_id=$1 OR x.from_branch_id=$1 OR x.to_branch_id=$1)
 ) e`,[branch]);
 return rows[0].e;
}
function changed(before:Evidence,after:Evidence):string[]{
 return Object.keys(before).filter(key=>before[key as keyof Evidence]!==after[key as keyof Evidence]).sort();
}

describe.skipIf(!local)('future fiscal/cash boundary canonical writer evidence, synthetic only',()=>{
 let client:pg.Client,ids:RlsIds,authorized=false, cash='',expenseAccount='',day='';
 const notes='future anchor synthetic replay';
 beforeAll(async()=>{
  client=openDb(url!);await client.connect();await client.query('BEGIN');
  ids=await seedRlsFixture(client);authorized=await canImpersonate(client);
  if(!authorized)return;
  await client.query("UPDATE public.branch_settings SET business_day_mode='shift_span',business_day_start='00:00' WHERE branch_id=$1",[ids.branchA]);
  await client.query(`UPDATE public.roles SET permissions=permissions || '["accounts.view","sales.payment.receive"]'::jsonb WHERE role='branch_manager'`);
  await client.query("UPDATE public.customers SET customer_type='employee' WHERE id=$1",[ids.custA]);
  cash=(await client.query<{id:string}>(`SELECT id FROM public.treasury_accounts
   WHERE branch_id=$1 AND COALESCE(scope,'branch')='branch' AND COALESCE(kind,CASE WHEN account_type='bank' THEN 'bank' ELSE 'branch_cash' END)='branch_cash' AND is_active
   ORDER BY is_primary DESC,created_at LIMIT 1`,[ids.branchA])).rows[0]?.id??'';
  expenseAccount=(await client.query<{id:string}>("SELECT id FROM public.chart_of_accounts WHERE branch_id=$1 AND account_type='expense' AND is_active LIMIT 1",[ids.branchA])).rows[0]?.id??'';
  day=(await client.query<{day:string}>("SELECT (opened_at AT TIME ZONE 'Africa/Cairo')::date::text AS day FROM public.shifts WHERE id=$1",[ids.shiftA])).rows[0].day;
 },30000);
 afterAll(async()=>{if(client){await client.query('ROLLBACK').catch(()=>{});await client.end();}});
 async function rpc(sql:string,args:unknown[],actor=ids.users.super_admin){
  const result=await runAsPersist(client,actor,sql,args);
  expect(result.error).toBeUndefined();
  const row=result.rows[0].result as {success?:boolean;error?:string;expense_id?:string;transaction_id?:string};
  expect(row.success,JSON.stringify(row)).toBe(true);
  return row;
 }
 async function observe(action:()=>Promise<unknown>,required:ReadonlyArray<keyof Evidence>){
  const a=await capture(client,ids.branchA),b=await capture(client,ids.branchB);
  await action();
  const after=await capture(client,ids.branchA);
  expect(changed(a,after)).toEqual(expect.arrayContaining([...required]));
  expect(await capture(client,ids.branchB)).toEqual(b);
  // These writes are not the saved daily closing; it must not be reconstructed.
  expect(after.closes).toBe(a.closes);
 }
 it('actual deposit, transfer and withdrawal change posted movement evidence, not saved day closes',async ctx=>{
  if(!authorized)return ctx.skip();
  expect(cash&&ids.treasuryBankA).toBeTruthy();
  await observe(()=>rpc('SELECT public.process_treasury_deposit($1,$2,200,$3) result',[ids.branchA,cash,notes]),['treasury']);
  await observe(()=>rpc('SELECT public.process_treasury_transfer_v2($1,$2,40,$3) result',[cash,ids.treasuryBankA,notes]),['treasury']);
  await observe(()=>rpc('SELECT public.process_treasury_withdrawal($1,$2,10,$3) result',[ids.branchA,cash,notes]),['treasury']);
 });
 it('actual cash expense and reversal change cash source and shift operation evidence once',async ctx=>{
  if(!authorized)return ctx.skip();
  expect(cash&&expenseAccount).toBeTruthy();
  let expenseId='';
  await observe(async()=>{const result=await rpc(
   "SELECT public.post_shift_expense($1,$2,$3,'supplies','QA expense',30,'cash',$4,$5,$6::date,$7) result",
   [randomUUID(),ids.branchA,ids.shiftA,expenseAccount,cash,day,notes]);expenseId=result.expense_id??'';expect(expenseId).toBeTruthy();},['expenses','shift_ops']);
  await observe(()=>rpc('SELECT public.reverse_shift_expense($1,$2) result',[expenseId,notes]),['expenses','shift_ops']);
  const before=await capture(client,ids.branchA);
  await rpc('SELECT public.reverse_shift_expense($1,$2) result',[expenseId,notes]);
  expect(await capture(client,ids.branchA)).toEqual(before);
 });
 it('actual customer collection changes receipt and sale evidence independently from closure source',async ctx=>{
  if(!authorized)return ctx.skip();
  const sale=randomUUID();
  await client.query(`INSERT INTO public.sales(id,invoice_number,customer_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,refunded_amount,payment_method,status)
   VALUES($1,$2,$3,$4,$5,100,0,0,100,0,10,'credit','completed')`,[sale,'QA-ANCHOR-'+sale,ids.custA,ids.branchA,ids.whA]);
  await observe(()=>rpc("SELECT public.receive_payment($1,$2,25,'cash',$3,$4) result",[ids.custA,ids.branchA,sale,notes],ids.users.branch_manager),['sales','receipts']);
 });
 it('native independent session waits through real canonical writer inside a prospective scoped guard; rollback releases it',async ctx=>{
  if(!authorized)return ctx.skip();
  // Test-only external guard wrapper: not a claim that these RPCs already
  // acquire a shared guard themselves. All actual fixture work is rolled back.
  // A fresh synthetic key prevents contention with real application namespaces.
  const waiter=openDb(url!),observer=openDb(url!);
  await waiter.connect();await observer.connect();
  const writers:Array<{name:string;act:()=>Promise<unknown>}>= [
    {name:'deposit',act:()=>rpc('SELECT public.process_treasury_deposit($1,$2,10,$3) result',[ids.branchA,cash,notes])},
    {name:'transfer',act:()=>rpc('SELECT public.process_treasury_transfer_v2($1,$2,5,$3) result',[cash,ids.treasuryBankA,notes])},
    {name:'cash expense',act:()=>rpc("SELECT public.post_shift_expense($1,$2,$3,'supplies','QA guard expense',10,'cash',$4,$5,$6::date,$7) result",[randomUUID(),ids.branchA,ids.shiftA,expenseAccount,cash,day,notes])},
    {name:'collection',act:async()=>{
      const sale=randomUUID();
      await client.query(`INSERT INTO public.sales(id,invoice_number,customer_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,refunded_amount,payment_method,status)
       VALUES($1,$2,$3,$4,$5,100,0,0,100,0,10,'credit','completed')`,[sale,'QA-ANCHOR-GUARD-'+sale,ids.custA,ids.branchA,ids.whA]);
      return rpc("SELECT public.receive_payment($1,$2,25,'cash',$3,$4) result",[ids.custA,ids.branchA,sale,notes],ids.users.branch_manager);
    }},
  ];
  try{
   const pid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   for(const writer of writers){
    const nonce=randomUUID();
    const sameScope='qa-anchor:'+nonce+':'+ids.branchA,otherScope='qa-anchor:'+nonce+':'+ids.branchB;
    const before=await capture(client,ids.branchA);
    await client.query('SAVEPOINT qa_anchor_guarded_writer');
    await waiter.query('BEGIN');
    let waiting:Promise<{ok:boolean;error?:unknown}>|null=null;
    let released=false;
    try{
     await waiter.query("SET LOCAL lock_timeout='5s'");
     await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[sameScope]);
     await writer.act();
     waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[sameScope])
      .then(()=>({ok:true})).catch(error=>({ok:false,error}));
     let blocked=false;
     for(let i=0;i<40;i++){
      const state=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
      if(state.rows[0].waiting){blocked=true;break;}
      await new Promise(resolve=>setTimeout(resolve,25));
     }
     expect(blocked,writer.name+' must hold prospective scope guard until the writer transaction resolves').toBe(true);
     const unrelated=await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[otherScope]);
     expect(unrelated.rows[0].available,writer.name+' must not block independent branch scope').toBe(true);
     await client.query('ROLLBACK TO SAVEPOINT qa_anchor_guarded_writer');
     released=true;
     expect(await waiting).toMatchObject({ok:true});
     expect(await capture(client,ids.branchA),writer.name+' must leave no source mutation after rollback').toEqual(before);
    }finally{
     if(!released)await client.query('ROLLBACK TO SAVEPOINT qa_anchor_guarded_writer').catch(()=>{});
     if(waiting)await waiting;
     await waiter.query('ROLLBACK').catch(()=>{});
     await client.query('RELEASE SAVEPOINT qa_anchor_guarded_writer').catch(()=>{});
    }
   }
  }finally{await waiter.end();await observer.end();}
 },30000);
});
