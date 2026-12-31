/**
 * QA only: actual canonical purchase posting/return/managed-credit reuse.
 * Temporarily overlay installed source definitions on owned local DB only.
 * Every fixture and function rolls back. No runtime migration, live financial
 * operation, original journal rewrite or owner period closure.
 */
import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';

const url=getDbUrl();
const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const scope=(branch:string)=>'qa-internal-purchase-anchor:'+branch;
type Result={success?:boolean;error?:string;purchase_id?:string;returned_amount?:number;fully_returned?:boolean;payment_id?:string;treasury_transaction_id?:string;unapplied?:number};

describe.skipIf(!local)('QA actual canonical purchase and return source revision, never installed',()=>{
 let db:pg.Client,ids:RlsIds,available=false,product='',supplier='',cash='';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');
  ids=await seedRlsFixture(db);available=await canImpersonate(db);
  if(!available)return;
  product=randomUUID();supplier=randomUUID();
  await db.query('INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active) VALUES($1,$2,$3,50,80,true)',[product,'QA purchase product '+product,ids.branchA]);
  await db.query('INSERT INTO public.suppliers(id,name,branch_id) VALUES($1,$2,$3)',[supplier,'QA purchase supplier '+supplier,ids.branchA]);
  cash=(await db.query<{id:string}>("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND scope='branch' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC,created_at LIMIT 1",[ids.branchA])).rows[0].id;
  // Supported synthetic treasury funding only; no real account changes.
  const funding=await runAsPersist(db,ids.users.super_admin,'SELECT public.process_treasury_deposit($1,$2,300,$3) AS result',[ids.branchA,cash,'QA purchase funding']);
  expect(funding.error).toBeUndefined();expect(funding.rows[0].result).toMatchObject({success:true});
  await db.query(`
   CREATE TABLE private.qa_purchase_anchor_revision(
     branch_id uuid PRIMARY KEY REFERENCES public.branches(id),revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0)
   );
   REVOKE ALL ON TABLE private.qa_purchase_anchor_revision FROM PUBLIC,anon,authenticated,service_role;
   CREATE FUNCTION private.qa_purchase_anchor_touch(p_branch uuid) RETURNS void
   LANGUAGE plpgsql SET search_path=pg_catalog AS $q$
   BEGIN
     -- Conservative fiscal/source revision. Return cash effect is NOT
     -- inferred from a journal or paid_amount; allocation release is separate.
     PERFORM pg_advisory_xact_lock(hashtextextended('qa-internal-purchase-anchor:'||p_branch::text,0));
     UPDATE private.qa_purchase_anchor_revision SET revision=revision+1 WHERE branch_id=p_branch;
     IF NOT FOUND THEN RAISE EXCEPTION 'QA_PURCHASE_SCOPE_NOT_INITIALIZED'; END IF;
   END; $q$;
   REVOKE ALL ON FUNCTION private.qa_purchase_anchor_touch(uuid) FROM PUBLIC,anon,authenticated,service_role;
  `);
  await db.query('INSERT INTO private.qa_purchase_anchor_revision(branch_id) VALUES($1),($2)',[ids.branchA,ids.branchB]);
  const overlays=[
   {signature:'public.process_purchase(text,uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,text,jsonb)',marker:'INSERT INTO purchases (invoice_number',call:'PERFORM private.qa_purchase_anchor_touch(p_branch_id);'},
   {signature:'public.process_purchase_return(uuid,jsonb,text)',marker:'-- ===== RETURN + RESTOCK-OUT PHASE =====',call:'PERFORM private.qa_purchase_anchor_touch(v_purchase.branch_id);'},
  ];
  for(const spec of overlays){
   const original=(await db.query<{definition:string}>('SELECT pg_get_functiondef($1::regprocedure) AS definition',[spec.signature])).rows[0].definition;
   expect(original.split(spec.marker).length,spec.signature).toBe(2);
   // Ordinary item/return validation and saved branch stay unchanged. The
   // exact test-only marker precedes source/stock mutation but is not yet
   // a final common production lock order.
   await db.query(original.replace(spec.marker,spec.call+'\n    '+spec.marker));
  }
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function revision(branch=ids.branchA){
  return Number((await db.query<{revision:string}>('SELECT revision FROM private.qa_purchase_anchor_revision WHERE branch_id=$1',[branch])).rows[0].revision);
 }
 async function purchase(quantity:number,cost:number,method:string,paid:number,invoice='QA-PUR-'+randomUUID()){
  const amount=quantity*cost;
  const lines=[{product_id:product,unit_name:'piece',quantity,unit_cost:cost}];
  const r=await runAsPersist(db,ids.users.super_admin,
   "SELECT public.process_purchase($1,$2,$3,$4,$5,0,0,$5,$6,$7,'completed',NULL,$8::jsonb) AS result",
   [invoice,supplier,ids.branchA,ids.whA,amount,paid,method,JSON.stringify(lines)]);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function returned(id:string,quantity:number,reason='QA purchase return'){
  const item=(await db.query<{id:string}>('SELECT id FROM public.purchase_items WHERE purchase_id=$1',[id])).rows[0].id;
  const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.process_purchase_return($1,$2::jsonb,$3) AS result',[id,JSON.stringify([{purchase_item_id:item,quantity}]),reason]);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function row(id:string){
  return (await db.query<{paid_amount:string;returned_amount:string;payment_method:string;status:string}>('SELECT paid_amount,returned_amount,payment_method,status FROM public.purchases WHERE id=$1',[id])).rows[0];
 }
 async function stock(){
  return Number((await db.query<{qty:string}>('SELECT COALESCE(sum(quantity),0)::text AS qty FROM public.inventory_batches WHERE product_id=$1 AND warehouse_id=$2 AND branch_id=$3',[product,ids.whA,ids.branchA])).rows[0].qty);
 }
 async function settle(id:string,amount:number){
  const r=await runAsPersist(db,ids.users.super_admin,'SELECT public.pay_supplier_from_treasury($1,$2,$3,$4,$5,$6) AS result',[supplier,ids.branchA,amount,cash,id,'QA purchase credit settlement']);
  expect(r.error).toBeUndefined();return r.rows[0].result as Result;
 }
 async function movementCount(payment:string){
  return (await db.query<{n:number}>("SELECT count(*)::int AS n FROM public.treasury_transactions WHERE reference_type='supplier_payment' AND reference_id=$1",[payment])).rows[0].n;
 }
 async function allocated(payment:string){
  return Number((await db.query<{allocated:string}>('SELECT public._supplier_payment_net_allocated($1)::text AS allocated',[payment])).rows[0].allocated);
 }
 async function closeDigest(){
  return (await db.query<{digest:string}>("SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb)::text) AS digest FROM public.daily_closes x WHERE branch_id=$1",[ids.branchA])).rows[0].digest;
 }
 it('cash/credit purchases use original stored semantics and return updates stock and source revision once',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock(),closed=await closeDigest();
  await db.query('SAVEPOINT qa_purchase_basic');
  try{
   const cashPurchase=await purchase(2,50,'cash',0);
   expect(cashPurchase.success,JSON.stringify(cashPurchase)).toBe(true);
   const cashRow=await row(cashPurchase.purchase_id!);expect(cashRow).toMatchObject({payment_method:'cash',status:'completed'});expect(Number(cashRow.paid_amount)).toBe(100);
   expect(await stock()).toBe(base+2);expect(await revision()).toBe(1);
   const credit=await purchase(1,40,'credit',40);
   expect(credit.success,JSON.stringify(credit)).toBe(true);
   const creditRow=await row(credit.purchase_id!);expect(creditRow).toMatchObject({payment_method:'credit',status:'completed'});expect(Number(creditRow.paid_amount)).toBe(0);
   expect(await stock()).toBe(base+3);expect(await revision()).toBe(2);
   expect(await purchase(1,20,'card',20)).toMatchObject({success:false,error:'TREASURY_ACCOUNT_REQUIRED'});
   expect(await revision()).toBe(2);expect(await stock()).toBe(base+3);
   const ret=await returned(cashPurchase.purchase_id!,1);
   expect(ret).toMatchObject({success:true,returned_amount:50,fully_returned:false});
   expect(Number((await row(cashPurchase.purchase_id!)).returned_amount)).toBe(50);
   expect(await stock()).toBe(base+2);expect(await revision()).toBe(3);
   expect(await returned(cashPurchase.purchase_id!,2)).toMatchObject({success:false,error:'RETURN_EXCEEDS_QUANTITY'});
   expect(await revision()).toBe(3);expect(await stock()).toBe(base+2);
   expect(await revision(ids.branchB)).toBe(0);expect(await closeDigest()).toBe(closed);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_purchase_basic');await db.query('RELEASE SAVEPOINT qa_purchase_basic');}
  expect(await revision()).toBe(0);expect(await stock()).toBe(base);
 });
 it('a paid credit purchase return releases managed allocation; later invoice reuses it without another withdrawal',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock();
  await db.query('SAVEPOINT qa_purchase_credit_release');
  try{
   const first=await purchase(2,50,'credit',0);expect(first.success).toBe(true);
   const payment=await settle(first.purchase_id!,100);
   expect(payment).toMatchObject({success:true,unapplied:0});
   expect(await allocated(payment.payment_id!)).toBe(100);expect(await movementCount(payment.payment_id!)).toBe(1);
   // This test overlays purchase/return only; the separate supplier writer
   // experiment covers payment's own revision. Do not claim full shared guard.
   expect(await revision()).toBe(1);
   const ret=await returned(first.purchase_id!,1);
   expect(ret).toMatchObject({success:true,returned_amount:50,fully_returned:false});
   const original=await row(first.purchase_id!);
   expect(Number(original.paid_amount)).toBe(50);expect(Number(original.returned_amount)).toBe(50);
   expect(await allocated(payment.payment_id!)).toBe(50);
   expect(await movementCount(payment.payment_id!)).toBe(1);expect(await revision()).toBe(2);
   const later=await purchase(1,30,'credit',0);expect(later.success).toBe(true);
   expect(Number((await row(later.purchase_id!)).paid_amount)).toBe(30);
   expect(await allocated(payment.payment_id!)).toBe(80);expect(await movementCount(payment.payment_id!)).toBe(1);
   expect(await revision()).toBe(3);expect(await stock()).toBe(base+2);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_purchase_credit_release');await db.query('RELEASE SAVEPOINT qa_purchase_credit_release');}
  expect(await revision()).toBe(0);expect(await stock()).toBe(base);
 });
 it('ordinary downstream write failure rolls back revision, source and stock',async ctx=>{
  if(!available)return ctx.skip();
  const base=await stock();
  await db.query('SAVEPOINT qa_purchase_failure');
  try{
   await db.query(`
    CREATE FUNCTION private.qa_purchase_anchor_failure() RETURNS trigger LANGUAGE plpgsql AS $q$
    BEGIN
     IF TG_TABLE_NAME='purchase_items' THEN
      IF EXISTS(SELECT 1 FROM public.purchases p WHERE p.id=NEW.purchase_id AND p.invoice_number='QA-INJECT-PURCHASE-FAILURE')
       THEN RAISE EXCEPTION 'QA_PURCHASE_ITEM_WRITE_FAILURE'; END IF;
     ELSIF TG_TABLE_NAME='purchases' THEN
      IF NEW.notes LIKE '%QA-INJECT-RETURN-FAILURE%' AND NEW.returned_amount>OLD.returned_amount
       THEN RAISE EXCEPTION 'QA_PURCHASE_RETURN_WRITE_FAILURE'; END IF;
     END IF;
     RETURN NEW;
    END; $q$;
    CREATE TRIGGER qa_purchase_anchor_item_failure BEFORE INSERT ON public.purchase_items FOR EACH ROW EXECUTE FUNCTION private.qa_purchase_anchor_failure();
    CREATE TRIGGER qa_purchase_anchor_return_failure BEFORE UPDATE ON public.purchases FOR EACH ROW EXECUTE FUNCTION private.qa_purchase_anchor_failure();
   `);
   expect(await purchase(2,50,'credit',0,'QA-INJECT-PURCHASE-FAILURE')).toMatchObject({success:false,error:'TRANSACTION_FAILED'});
   expect(await revision()).toBe(0);expect(await stock()).toBe(base);
   expect((await db.query<{n:number}>("SELECT count(*)::int AS n FROM public.purchases WHERE invoice_number='QA-INJECT-PURCHASE-FAILURE' AND branch_id=$1",[ids.branchA])).rows[0].n).toBe(0);
   const original=await purchase(2,50,'credit',0);expect(original.success).toBe(true);
   expect(await revision()).toBe(1);expect(await stock()).toBe(base+2);
   expect(await returned(original.purchase_id!,1,'QA-INJECT-RETURN-FAILURE')).toMatchObject({success:false,error:'TRANSACTION_FAILED'});
   expect(await revision()).toBe(1);expect(await stock()).toBe(base+2);
   expect(Number((await row(original.purchase_id!)).returned_amount)).toBe(0);
  }finally{await db.query('ROLLBACK TO SAVEPOINT qa_purchase_failure');await db.query('RELEASE SAVEPOINT qa_purchase_failure');}
  expect(await revision()).toBe(0);expect(await stock()).toBe(base);
 });
 it('real purchase internally holds the prospective scope until native rollback; unrelated branch proceeds',async ctx=>{
  if(!available)return ctx.skip();
  const waiter=openDb(url!),observer=openDb(url!);await waiter.connect();await observer.connect();
  const base=await stock();
  await db.query('SAVEPOINT qa_purchase_wait');await waiter.query('BEGIN');
  let waiting:Promise<{ok:boolean;error?:unknown}>|null=null,released=false;
  try{
   await waiter.query("SET LOCAL lock_timeout='5s'");
   const pid=(await waiter.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
   const r=await purchase(2,50,'credit',0);expect(r.success).toBe(true);
   expect(await revision()).toBe(1);expect(await stock()).toBe(base+2);
   waiting=waiter.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope(ids.branchA)])
    .then(()=>({ok:true})).catch(error=>({ok:false,error}));
   let blocked=false;
   for(let i=0;i<40;i++){
    const state=await observer.query<{waiting:boolean}>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock') AS waiting",[pid]);
    if(state.rows[0].waiting){blocked=true;break;}
    await new Promise(resolve=>setTimeout(resolve,25));
   }
   expect(blocked).toBe(true);
   expect((await observer.query<{available:boolean}>('SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS available',[scope(ids.branchB)])).rows[0].available).toBe(true);
   await db.query('ROLLBACK TO SAVEPOINT qa_purchase_wait');released=true;
   expect(await waiting).toMatchObject({ok:true});
   expect(await revision()).toBe(0);expect(await stock()).toBe(base);expect(await row(r.purchase_id!)).toBeUndefined();
  }finally{
   if(!released)await db.query('ROLLBACK TO SAVEPOINT qa_purchase_wait').catch(()=>{});
   if(waiting)await waiting;
   await waiter.query('ROLLBACK').catch(()=>{});
   await db.query('RELEASE SAVEPOINT qa_purchase_wait').catch(()=>{});
   await waiter.end();await observer.end();
  }
 },30000);
});
