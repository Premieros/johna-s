/** QA only: actual later settlement of pre-cutoff obligations; no fiscal close or financial runtime change. */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type Result={success?:boolean;error?:string;payment_id?:string;treasury_transaction_id?:string;open_before?:number;open_after?:number;unapplied?:number};
describe.skipIf(!local)('QA prior-period obligations survive later settlements',()=>{
 let db:pg.Client,ids:RlsIds,available=false,supplier='',cash='';
 const oldStamp='2025-12-30T12:00:00Z',end='2025-12-31',windowEnd='2026-01-01T01:00:00Z';
 async function invoke(actor:string,query:string,params:unknown[]){
  const r=await runAsPersist(db,actor,query,params);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  await db.query(`UPDATE public.roles SET permissions=permissions||'["accounts.view","sales.payment.receive"]'::jsonb WHERE role='branch_manager'`);
  await db.query("UPDATE public.customers SET customer_type='employee' WHERE id=$1",[ids.custA]);
  supplier=randomUUID();await db.query('INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,$2,$3)',[supplier,'QA carry supplier',ids.branchA]);
  cash=(await db.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[ids.branchA])).rows[0].id;
  expect(await invoke(ids.users.super_admin,'SELECT public.process_treasury_deposit($1,$2,$3,$4) result',[ids.branchA,cash,300,'QA carry funding'])).toMatchObject({success:true});
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function snapshot(branch:string,report:unknown){
  return (await db.query<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
    VALUES($1,$2,'closed',$3,$3,$4) RETURNING id`,[branch,end,windowEnd,report])).rows[0].id;
 }
 async function digest(id:string){
  return (await db.query<{hash:string}>('SELECT md5(to_jsonb(c)::text) hash FROM public.daily_closes c WHERE id=$1',[id])).rows[0].hash;
 }
 async function invoice(amount:number){
  const id=randomUUID();await db.query(`INSERT INTO public.sales(id,invoice_number,customer_id,branch_id,warehouse_id,subtotal,discount_amount,tax_amount,total,paid_amount,refunded_amount,payment_method,status,created_at)
    VALUES($1,$2,$3,$4,$5,$6,0,0,$6,0,0,'credit','completed',$7)`,[id,'QA-'+id,ids.custA,ids.branchA,ids.whA,amount,oldStamp]);return id;
 }
 async function historical(amount:number){
  const id=randomUUID();await db.query(`INSERT INTO public.employee_receivable_entries(id,branch_id,customer_id,occurred_at,reference_number,entry_type,amount,notes,created_at)
    VALUES($1,$2,$3,$4,$5,'opening_balance',$6,'QA prior carried obligation',$4)`,[id,ids.branchA,ids.custA,'2025-12-29T12:00:00Z','QA-'+id,amount]);return id;
 }
 async function purchase(amount:number){
  const id=randomUUID();await db.query(`INSERT INTO public.purchases(id,invoice_number,supplier_id,branch_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,returned_amount,created_at)
    VALUES($1,$2,$3,$4,$5,0,0,$5,0,'credit','completed',0,$6)`,[id,'QA-'+id,supplier,ids.branchA,amount,oldStamp]);return id;
 }
 it('later employee/customer collection and supplier payment update old outstanding mirrors, not captured old report',async ctx=>{
  if(!available)return ctx.skip();
  const sale=await invoice(75),old=await historical(125),p=await purchase(100);
  const debt=async()=>(await db.query(`SELECT s.total::numeric-s.paid_amount::numeric invoice_due,
    e.amount::numeric-e.settled_amount::numeric opening_due,p.total::numeric-p.paid_amount::numeric-p.returned_amount::numeric supplier_due,
    md5(to_jsonb(s)::text) sale_hash,md5(to_jsonb(e)::text) employee_hash,md5(to_jsonb(p)::text) purchase_hash
    FROM public.sales s,public.employee_receivable_entries e,public.purchases p WHERE s.id=$1 AND e.id=$2 AND p.id=$3`,[sale,old,p])).rows[0];
  const before=await debt();expect([Number(before.invoice_due),Number(before.opening_due),Number(before.supplier_due)]).toEqual([75,125,100]);
  // Real stored synthetic saved close row, deliberately not a comprehensive fiscal certified receipt.
  const snap={business_day_mode:'fixed_time',window_start:'2025-12-31T06:00:00Z',window_end:windowEnd,success:true,
    cash_after_outflows:0,payment_methods:[],qa_carried_obligations:{sale,employee:old,purchase:p,invoice:75,opening:125,supplier:100}};
  const close=await snapshot(ids.branchA,snap),other=await snapshot(ids.branchB,{...snap,qa_carried_obligations:null});
  const oldHash=await digest(close),siblingHash=await digest(other);
  await db.query('SAVEPOINT later_ops');
  try{
   const receipt=await invoke(ids.users.branch_manager,'SELECT public.receive_payment($1,$2,$3,$4,$5,$6) result',[ids.custA,ids.branchA,150,'cash',null,'QA post-cutoff collection']);
   expect(receipt).toMatchObject({success:true,open_before:200,open_after:50,unapplied:0});
   const paid=await invoke(ids.users.super_admin,'SELECT public.pay_supplier_from_treasury($1,$2,$3,$4,$5,$6) result',[supplier,ids.branchA,30,cash,p,'QA post-cutoff supplier']);
   expect(paid).toMatchObject({success:true,unapplied:0});
   const after=await debt();
   expect([Number(after.invoice_due),Number(after.opening_due),Number(after.supplier_due)]).toEqual([50,0,70]);
   expect(after.sale_hash).not.toBe(before.sale_hash);expect(after.employee_hash).not.toBe(before.employee_hash);expect(after.purchase_hash).not.toBe(before.purchase_hash);
   const payments=(await db.query(`SELECT cp.amount::numeric collected,cp.created_at>$3::timestamptz collection_later,
     sp.amount::numeric supplier_paid,sp.created_at>$3::timestamptz supplier_later,
     public._supplier_payment_net_allocated(sp.id)::numeric allocated,
     (SELECT count(*)::int FROM public.treasury_transactions t WHERE t.reference_id=sp.id AND t.reference_type='supplier_payment') movements
     FROM public.customer_payments cp,public.supplier_payments sp WHERE cp.id=$1 AND sp.id=$2`,[receipt.payment_id,paid.payment_id,windowEnd])).rows[0];
   expect([Number(payments.collected),Number(payments.supplier_paid),Number(payments.allocated),payments.movements]).toEqual([150,30,30,1]);
   expect(payments.collection_later).toBe(true);expect(payments.supplier_later).toBe(true);
   expect(await digest(close)).toBe(oldHash);expect(await digest(other)).toBe(siblingHash);
   expect((await db.query('SELECT report_snapshot FROM public.daily_closes WHERE id=$1',[close])).rows[0].report_snapshot).toEqual(snap);
   expect(await invoke(ids.users.branch_manager,'SELECT public.receive_payment($1,$2,$3,$4,$5,$6) result',[ids.custA,ids.branchA,51,'cash',null,'QA excessive collection'])).toMatchObject({success:false,error:'PAYMENT_EXCEEDS_AR'});
   expect(await invoke(ids.users.super_admin,'SELECT public.pay_supplier_from_treasury($1,$2,$3,$4,$5,$6) result',[supplier,ids.branchA,71,cash,p,'QA excessive supplier'])).toMatchObject({success:false,error:'PAYMENT_EXCEEDS_INVOICE'});
   expect(await debt()).toEqual(after);
  }finally{await db.query('ROLLBACK TO SAVEPOINT later_ops');await db.query('RELEASE SAVEPOINT later_ops');}
  expect(await debt()).toEqual(before);expect(await digest(close)).toBe(oldHash);expect(await digest(other)).toBe(siblingHash);
 });
});