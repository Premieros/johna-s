import { afterAll,beforeAll,describe,expect,it } from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAs,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('new ordinary reconciliation requires actual branch bank',()=>{
 let db:pg.Client,ids:RlsIds,available=false,cash='',old='';
 beforeAll(async()=>{
  db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(!available)return;
  cash=(await db.query("SELECT id FROM public.treasury_accounts WHERE branch_id=$1 AND account_type='cash' AND kind='branch_cash' AND is_active ORDER BY is_primary DESC LIMIT 1",[ids.branchA])).rows[0].id;
  old=(await db.query("INSERT INTO public.bank_reconciliations(branch_id,treasury_account_id,statement_date,statement_balance,book_balance,difference,status) VALUES($1,$2,CURRENT_DATE-1,17,12,5,'completed') RETURNING id",[ids.branchA,cash])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions='[\"accounting.reconciliation.manage\",\"accounts.view\"]'::jsonb WHERE role='cashier'");
 });
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 const create=(branch:string,account:string,actor=ids.users.cashier,persist=false)=>(persist?runAsPersist:runAs)(db,actor,"SELECT public.create_bank_reconciliation($1,$2,CURRENT_DATE,0) r",[branch,account]);
 it('explicit reconciliation capability creates valid bank only; cash and foreign accounts refuse',async ctx=>{
  if(!available)return ctx.skip();
  const count=async()=>Number((await db.query("SELECT count(*) n FROM public.bank_reconciliations WHERE branch_id=$1",[ids.branchA])).rows[0].n);
  const before=await count();
  const nonbank=await create(ids.branchA,cash,ids.users.cashier,true);
  expect(nonbank.error).toBeUndefined();expect(nonbank.rows[0].r).toMatchObject({success:false,error:'BANK_ACCOUNT_REQUIRED'});
  const other=await create(ids.branchA,ids.treasuryBankB,ids.users.cashier,true);
  expect(other.error).toBeUndefined();expect(other.rows[0].r).toMatchObject({success:false,error:'TREASURY_ACCOUNT_NOT_FOUND'});
  const otherBranch=await create(ids.branchB,ids.treasuryBankB,ids.users.cashier,true);
  expect(otherBranch.rows[0].r).toMatchObject({success:false,error:'BRANCH_MISMATCH'});
  expect(await count()).toBe(before);
  const expected=Number((await db.query("SELECT COALESCE(sum(l.debit-l.credit),0) n FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id JOIN public.treasury_accounts t ON t.account_id=l.account_id WHERE t.id=$1 AND j.branch_id=$2 AND j.entry_date<=CURRENT_DATE",[ids.treasuryBankA,ids.branchA])).rows[0].n);
  const valid=await create(ids.branchA,ids.treasuryBankA,ids.users.cashier,true);
  expect(valid.error).toBeUndefined();expect(valid.rows[0].r).toMatchObject({success:true,statement_balance:0,book_balance:expected,difference:expected===0?0:-expected});
  expect(await count()).toBe(before+1);
  const persisted=(await db.query("SELECT branch_id,treasury_account_id,status,statement_balance::float8 statement_balance FROM public.bank_reconciliations WHERE id=$1",[(valid.rows[0].r as {reconciliation_id:string}).reconciliation_id])).rows[0];
  expect(persisted).toEqual({branch_id:ids.branchA,treasury_account_id:ids.treasuryBankA,status:'open',statement_balance:0});
  await db.query("UPDATE public.roles SET permissions='[\"accounts.view\"]'::jsonb WHERE role='cashier'");
  const denied=await create(ids.branchA,ids.treasuryBankA,ids.users.cashier,true);
  expect(denied.rows[0].r).toMatchObject({success:false,error:'NOT_ALLOWED'});
  expect(await count()).toBe(before+1);
 });
 it('existing historic reconciliation remains visible and unchanged',async ctx=>{
  if(!available)return ctx.skip();
  const r=await runAs(db,ids.users.cashier,"SELECT public.get_bank_reconciliation($1) r",[old]);
  expect(r.error).toBeUndefined();expect(r.rows[0].r).toMatchObject({success:true,header:{id:old,status:'completed',statement_balance:17,book_balance:12,difference:5}});
  expect((await db.query("SELECT status,statement_balance::float8 statement_balance,book_balance::float8 book_balance,difference::float8 difference FROM public.bank_reconciliations WHERE id=$1",[old])).rows[0]).toEqual({status:'completed',statement_balance:17,book_balance:12,difference:5});
 });
});
