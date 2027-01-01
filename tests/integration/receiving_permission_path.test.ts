import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('receiving action capability — owned rollback fixtures',()=>{
 let db:pg.Client;let ids:RlsIds;
 beforeAll(async()=>{db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);});
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 async function createPurchase(){
  const r=await runAsPersist(db,ids.users.super_admin,`SELECT public.create_purchase_order($1,$2,$3,'credit','permission QA',$4::jsonb,NULL) result`,[ids.branchA,ids.suppA,ids.whA,JSON.stringify([{product_id:ids.prodA,quantity:2,unit_cost:10,unit_name:'piece'}])]);
  expect(r.error).toBeUndefined();const created=r.rows[0].result as {success:boolean;purchase_id:string};expect(created.success).toBe(true);
  for(const status of ['submitted','approved'])expect((await runAsPersist(db,ids.users.super_admin,'SELECT public.update_purchase_order_status($1,$2) result',[created.purchase_id,status])).rows[0].result).toMatchObject({success:true});
  const item=(await db.query('SELECT id FROM public.purchase_items WHERE purchase_id=$1',[created.purchase_id])).rows[0].id;return{purchase:created.purchase_id,item};
 }
 async function grant(permissions:string[],active=true){await db.query('UPDATE public.roles SET permissions=$1::jsonb,is_active=$2 WHERE role=\'cashier\'',[JSON.stringify(permissions),active]);}
 const receive=(purchase:string,item:string)=>runAs(db,ids.users.cashier,'SELECT public.receive_purchase_order($1,$2::jsonb) result',[purchase,JSON.stringify([{purchase_item_id:item,quantity_received:1}])]);
 for(const capability of ['procurement.receive','purchases.manage'])it(`${capability} performs a real partial receipt without other permissions`,async()=>{
  const p=await createPurchase();await grant([capability]);const visible=await runAs(db,ids.users.cashier,'SELECT purchase_id FROM public.get_purchase_backorders($1) WHERE purchase_id=$2',[ids.branchA,p.purchase]);expect(visible.error).toBeUndefined();expect(visible.rows.length).toBeGreaterThan(0);const r=await receive(p.purchase,p.item);expect(r.error).toBeUndefined();expect(r.rows[0].result).toMatchObject({success:true,fully_received:false});
  const check=await runAs(db,ids.users.cashier,"SELECT public.can_permission('purchases.manage') manage,public.can_permission('procurement.payment.create') pay,public.can_permission('accounting.journal.post') journal");expect(check.rows[0]).toEqual({manage:capability==='purchases.manage',pay:false,journal:false});
 });
 it('two ordinary receipt-only partial GRNs complete one purchase with exact full inventory/AP journal',async()=>{
  const p=await createPurchase();await grant(['procurement.receive']);
  const stock=async()=>Number((await db.query('SELECT COALESCE(sum(quantity),0) q FROM public.inventory WHERE product_id=$1 AND branch_id=$2 AND warehouse_id=$3',[ids.prodA,ids.branchA,ids.whA])).rows[0].q);
  const before=await stock();
  const receivePersist=()=>runAsPersist(db,ids.users.cashier,'SELECT public.receive_purchase_order($1,$2::jsonb) result',[p.purchase,JSON.stringify([{purchase_item_id:p.item,quantity_received:1}])]);
  const journals=()=>db.query("SELECT id FROM public.journal_entries WHERE branch_id=$1 AND reference_type='purchase' AND reference_id=$2",[ids.branchA,p.purchase]);
  const first=await receivePersist();expect(first.error).toBeUndefined();expect(first.rows[0].result).toMatchObject({success:true,fully_received:false,status:'partial'});
  expect(await stock()).toBe(before+1);expect((await journals()).rows).toHaveLength(0);
  const second=await receivePersist();expect(second.error).toBeUndefined();expect(second.rows[0].result).toMatchObject({success:true,fully_received:true,status:'completed'});
  expect(await stock()).toBe(before+2);
  const doc=(await db.query('SELECT status,total::float8 total,paid_amount::float8 paid FROM public.purchases WHERE id=$1',[p.purchase])).rows[0];expect(doc).toEqual({status:'completed',total:20,paid:0});
  const receipts=(await db.query("SELECT count(DISTINCT r.id)::int receipts,sum(i.quantity_received)::float8 received FROM public.purchase_receipts r JOIN public.purchase_receipt_items i ON i.receipt_id=r.id WHERE r.purchase_id=$1 AND r.branch_id=$2 AND r.warehouse_id=$3 AND i.purchase_item_id=$4",[p.purchase,ids.branchA,ids.whA,p.item])).rows[0];expect(receipts).toEqual({receipts:2,received:2});
  const j=(await journals()).rows;expect(j).toHaveLength(1);
  const lines=(await db.query('SELECT a.code,l.debit::float8 debit,l.credit::float8 credit FROM public.journal_entry_lines l JOIN public.chart_of_accounts a ON a.id=l.account_id WHERE l.journal_entry_id=$1 ORDER BY a.code',[j[0].id])).rows;
  expect(lines).toEqual([{code:'1200',debit:20,credit:0},{code:'2000',debit:0,credit:20}]);
  expect((await receivePersist()).rows[0].result).toMatchObject({success:false,error:'NOT_RECEIVABLE'});expect(await stock()).toBe(before+2);expect((await journals()).rows).toHaveLength(1);
 });
 it('view-only and inactive receiver cannot change receipt, stock or journals',async()=>{
  const p=await createPurchase();const before=(await db.query('SELECT received_quantity FROM public.purchase_items WHERE id=$1',[p.item])).rows;
  for(const [perms,active] of [[['purchases.receiving','purchases.view'],true],[['procurement.receive'],false]] as const){await grant([...perms],active);expect((await receive(p.purchase,p.item)).rows[0].result).toMatchObject({success:false,error:'NOT_ALLOWED'});}
  expect((await db.query('SELECT received_quantity FROM public.purchase_items WHERE id=$1',[p.item])).rows).toEqual(before);expect((await db.query('SELECT id FROM public.purchase_receipts WHERE purchase_id=$1',[p.purchase])).rows).toHaveLength(0);
 });
 it('receiver cannot receive a foreign branch purchase',async()=>{
  await grant(['procurement.receive']);const item=(await db.query('SELECT id FROM public.purchase_items WHERE purchase_id=$1',[ids.purchB])).rows[0].id;
  expect((await receive(ids.purchB,item)).rows[0].result).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
 });
 it('shared print transport contract stays intact for a receipt-only agent',async()=>{
  await grant(['pos.receipt.print']);const r=await runAs(db,ids.users.cashier,"SELECT public.can_execute_cloud_print_kind('kitchen') kitchen,public.can_execute_cloud_print_kind('receipt') receipt,public.can_execute_cloud_print_kind('report') report");expect(r.rows[0]).toEqual({kitchen:true,receipt:true,report:true});
 });
 it('both canonical receiving capabilities refuse unbound source after a synthetic prospective receipt',async()=>{
  const p=await createPurchase();
  const org=(await db.query('SELECT organization_id FROM public.branches WHERE id=$1',[ids.branchA])).rows[0].organization_id;
  const cap=randomUUID();
  // Deliberately only a private synthetic guard fixture, not a certified boundary or activation.
  await db.query("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,CURRENT_DATE-1,'{}','{}')",[cap,org,randomUUID(),ids.users.owner]);
  await db.query("INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,CURRENT_DATE-1,'{}','{}','{}','{}')",[org,cap,randomUUID(),ids.users.owner]);
  const before=(await db.query('SELECT status FROM public.purchases WHERE id=$1',[p.purchase])).rows;
  for(const capability of ['procurement.receive','purchases.manage']){
   await grant([capability]);
   const denied=await receive(p.purchase,p.item);
   expect(denied.error).toContain('FISCAL_UNBOUND_WRITER_AFTER_RECEIPT');
   expect((await db.query('SELECT status FROM public.purchases WHERE id=$1',[p.purchase])).rows).toEqual(before);
   expect((await db.query('SELECT id FROM public.purchase_receipts WHERE purchase_id=$1',[p.purchase])).rows).toHaveLength(0);
   expect((await db.query("SELECT id FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=$1",[p.purchase])).rows).toHaveLength(0);
  }
 });
});
