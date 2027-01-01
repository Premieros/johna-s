import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {randomUUID} from 'node:crypto';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture,type RlsIds} from './rls';
const url=getDbUrl();const local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
type R={success?:boolean;error?:string;reconciliation_id?:string;line_id?:string};
describe.skipIf(!local)('ordinary bank reconciliation exact cutoff and matching',()=>{
 let db:pg.Client,ids:RlsIds,available=false;
 beforeAll(async()=>{db=openDb(url!);await db.connect();await db.query('BEGIN');ids=await seedRlsFixture(db);available=await canImpersonate(db);if(available)await db.query("UPDATE public.roles SET permissions='[\"accounting.reconciliation.manage\",\"accounts.view\"]'::jsonb WHERE role='cashier'");});
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});
 const q=async(s:string,p:unknown[]=[]) => (await db.query(s,p)).rows;
 async function call(s:string,p:unknown[],actor=ids.users.cashier):Promise<R>{const r=await runAsPersist(db,actor,s,p);expect(r.error).toBeUndefined();return r.rows[0].r as R;}
 async function book(dateOffset:number,amount:number){
  const id=(await q("INSERT INTO public.journal_entries(branch_id,entry_number,entry_date,reference_type) VALUES($1,$2,CURRENT_DATE+$3::int,'manual') RETURNING id",[ids.branchA,'QA-BANK-'+randomUUID(),dateOffset]))[0].id;
  await q("INSERT INTO public.journal_entry_lines(journal_entry_id,account_id,debit,credit) VALUES($1,$2,$4,0),($1,$3,0,$4)",[id,ids.coaBankA,ids.coaCashA,amount]);
  return id;
 }
 it('valid match remains retryable; duplicate journal and future statement/book lines refuse; complete preserves ordinary balance logic',async ctx=>{
  if(!available)return ctx.skip();
  const past=await book(-1,20),future=await book(1,20);
  const balance=Number((await q("SELECT COALESCE(sum(l.debit-l.credit),0) n FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id=l.journal_entry_id WHERE j.branch_id=$1 AND l.account_id=$2 AND j.entry_date<=CURRENT_DATE",[ids.branchA,ids.coaBankA]))[0].n);
  const r=await call("SELECT public.create_bank_reconciliation($1,$2,CURRENT_DATE,$3) r",[ids.branchA,ids.treasuryBankA,balance+40]);expect(r.success).toBe(true);const id=r.reconciliation_id!;
  expect(await call("SELECT public.add_statement_line($1,CURRENT_DATE+1,'future',20,NULL) r",[id])).toMatchObject({success:false,error:'STATEMENT_DATE_OUTSIDE_RECONCILIATION'});
  const l1=(await call("SELECT public.add_statement_line($1,CURRENT_DATE,'first',20,NULL) r",[id])).line_id!;
  const l2=(await call("SELECT public.add_statement_line($1,CURRENT_DATE,'second',20,NULL) r",[id])).line_id!;
  expect(await call("SELECT public.match_bank_line($1,$2) r",[l1,future])).toMatchObject({success:false,error:'BOOK_ENTRY_OUTSIDE_RECONCILIATION'});
  expect(await call("SELECT public.match_bank_line($1,$2) r",[l1,past])).toMatchObject({success:true});
  expect(await call("SELECT public.match_bank_line($1,$2) r",[l1,past])).toMatchObject({success:true});
  expect(await call("SELECT public.match_bank_line($1,$2) r",[l2,past])).toMatchObject({success:false,error:'BOOK_ENTRY_ALREADY_MATCHED'});
  expect(await call("SELECT public.complete_bank_reconciliation($1) r",[id])).toMatchObject({success:true});
  expect((await q("SELECT status,statement_balance::float8 statement_balance,book_balance::float8 book_balance,difference::float8 difference FROM public.bank_reconciliations WHERE id=$1",[id]))[0]).toEqual({status:'completed',statement_balance:balance+40,book_balance:balance,difference:40});
  expect((await q("SELECT count(*)::int count FROM public.bank_statement_lines WHERE reconciliation_id=$1 AND matched_journal_entry_id=$2",[id,past]))[0].count).toBe(1);
  const old=(await q("INSERT INTO public.bank_reconciliations(branch_id,treasury_account_id,statement_date,statement_balance,book_balance,difference,status) VALUES($1,$2,CURRENT_DATE-2,40,0,40,'completed') RETURNING id",[ids.branchA,ids.treasuryBankA]))[0].id;
  await q("INSERT INTO public.bank_statement_lines(reconciliation_id,statement_date,amount,matched_journal_entry_id) VALUES($1,CURRENT_DATE-2,20,$2),($1,CURRENT_DATE-2,20,$2)",[old,past]);
  expect(await call("SELECT public.get_bank_reconciliation($1) r",[old])).toMatchObject({success:true});
  expect((await q("SELECT count(*)::int count FROM public.bank_statement_lines WHERE reconciliation_id=$1 AND matched_journal_entry_id=$2",[old,past]))[0].count).toBe(2);

 });
});
describe.skipIf(!local)('ordinary bank reconciliation concurrent committed header lock',()=>{
 it('two sessions serialize match and complete against one header',async ctx=>{
  const a=openDb(url!),b=openDb(url!),watch=openDb(url!);await Promise.all([a.connect(),b.connect(),watch.connect()]);
  const suffix=randomUUID(),actor=randomUUID(),role='qa_bank_'+suffix.replaceAll('-','');let org='',branch='',recon='',journal='',first='',second='';let pending:Promise<unknown>|undefined;
  const rows=async(s:string,p:unknown[]=[]) => (await watch.query(s,p)).rows;
  const call=async(c:pg.Client,s:string,p:unknown[]):Promise<R>=>{
   const r=await runAsPersist(c,actor,s,p);expect(r.error).toBeUndefined();return r.rows[0].r as R;
  };
  try{
   await watch.query('BEGIN');if(!await canImpersonate(watch)){await watch.query('ROLLBACK');return ctx.skip();}
   org=(await rows("INSERT INTO public.organizations(name,slug) VALUES($1,$2) RETURNING id",['QA bank race','qa-bank-'+suffix]))[0].id;
   branch=(await rows("INSERT INTO public.branches(name,organization_id) VALUES('QA bank race',$1) RETURNING id",[org]))[0].id;
   await rows("SELECT public.seed_account_mappings($1)",[branch]);await rows("SELECT public.seed_treasury_accounts($1)",[branch]);
   await rows("INSERT INTO public.roles(role,name_ar,name_en,permissions,scope,branch_id,is_active) VALUES($1,'اختبار','QA bank race',$2::jsonb,'branch',$3,true)",[role,JSON.stringify(['accounts.view','accounting.reconciliation.manage']),branch]);
   await rows("ALTER TABLE public.users DISABLE TRIGGER trg_users_role_guard");
   await rows("INSERT INTO public.users(id,email,username,full_name,role,branch_id,is_active) VALUES($1,$2,$3,'QA bank race',$4,$5,true)",[actor,suffix+'@qa.test',suffix,role,branch]);
   await rows("ALTER TABLE public.users ENABLE TRIGGER trg_users_role_guard");
   await rows("INSERT INTO public.organization_members(organization_id,user_id,membership_role,is_active) VALUES($1,$2,'member',true)",[org,actor]);
   const bank=(await rows("SELECT id,account_id FROM public.treasury_accounts WHERE branch_id=$1 AND account_type='bank' AND kind='bank'",[branch]))[0];
   const cash=(await rows("SELECT account_id FROM public.account_mappings WHERE branch_id=$1 AND semantic_key='cash'",[branch]))[0].account_id;
   journal=(await rows("INSERT INTO public.journal_entries(branch_id,entry_number,entry_date) VALUES($1,$2,CURRENT_DATE) RETURNING id",[branch,'QA-BANK-RACE-'+suffix]))[0].id;
   await rows("INSERT INTO public.journal_entry_lines(journal_entry_id,account_id,debit,credit) VALUES($1,$2,20,0),($1,$3,0,20)",[journal,bank.account_id,cash]);
   recon=(await rows("INSERT INTO public.bank_reconciliations(branch_id,treasury_account_id,statement_date,book_balance,statement_balance,difference) VALUES($1,$2,CURRENT_DATE,20,60,40) RETURNING id",[branch,bank.id]))[0].id;
   first=(await rows("INSERT INTO public.bank_statement_lines(reconciliation_id,statement_date,amount) VALUES($1,CURRENT_DATE,20) RETURNING id",[recon]))[0].id;
   second=(await rows("INSERT INTO public.bank_statement_lines(reconciliation_id,statement_date,amount) VALUES($1,CURRENT_DATE,20) RETURNING id",[recon]))[0].id;
   await watch.query('COMMIT');
   await a.query('BEGIN');const eligible=await runAsPersist(a,actor,"SELECT public.can_permission('accounting.reconciliation.manage') allowed,public.user_may_access_branch($1) scoped",[branch]);expect(eligible.rows[0]).toMatchObject({allowed:true,scoped:true});await a.query('COMMIT');
   const pid=(await b.query('SELECT pg_backend_pid() pid')).rows[0].pid;
   async function locked(){
    for(let i=0;i<50;i++){
     const w=(await rows("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1",[pid]))[0]?.wait_event_type;
     if(w==='Lock')return true;await new Promise(r=>setTimeout(r,40));
    }return false;
   }
   await a.query('BEGIN');await b.query('BEGIN');await b.query("SET LOCAL lock_timeout='5s'");
   expect(await call(a,"SELECT public.match_bank_line($1,$2) r",[first,journal])).toMatchObject({success:true});
   let p=call(b,"SELECT public.match_bank_line($1,$2) r",[second,journal]);pending=p;
   expect(await locked()).toBe(true);
   await a.query('COMMIT');expect(await p).toMatchObject({success:false,error:'BOOK_ENTRY_ALREADY_MATCHED'});await b.query('COMMIT');pending=undefined;
   await a.query('BEGIN');await b.query('BEGIN');await b.query("SET LOCAL lock_timeout='5s'");
   expect(await call(a,"SELECT public.complete_bank_reconciliation($1) r",[recon])).toMatchObject({success:true});
   p=call(b,"SELECT public.add_statement_line($1,CURRENT_DATE,'late',1,NULL) r",[recon]);pending=p;
   expect(await locked()).toBe(true);
   await a.query('COMMIT');expect(await p).toMatchObject({success:false,error:'RECONCILIATION_CLOSED'});await b.query('COMMIT');pending=undefined;
   expect((await rows("SELECT count(*)::int n FROM public.bank_statement_lines WHERE reconciliation_id=$1",[recon]))[0].n).toBe(2);
   expect((await rows("SELECT count(*)::int n FROM public.bank_statement_lines WHERE reconciliation_id=$1 AND matched_journal_entry_id=$2",[recon,journal]))[0].n).toBe(1);
  }finally{
   await a.query('ROLLBACK').catch(()=>{});await pending?.catch(()=>{});await b.query('ROLLBACK').catch(()=>{});
   await watch.query('ROLLBACK').catch(()=>{});
   if(org)await watch.query('BEGIN').then(async()=>{
    if(recon){await rows("DELETE FROM public.bank_statement_lines WHERE reconciliation_id=$1",[recon]);await rows("DELETE FROM public.bank_reconciliations WHERE id=$1",[recon]);}
    if(journal){await rows("DELETE FROM public.journal_entry_lines WHERE journal_entry_id=$1",[journal]);await rows("DELETE FROM public.journal_entries WHERE id=$1",[journal]);}
    await rows("DELETE FROM public.organization_members WHERE organization_id=$1",[org]);
    await rows("DELETE FROM public.users WHERE id=$1",[actor]);
    await rows("DELETE FROM public.roles WHERE role=$1",[role]);
    if(branch)await rows("DELETE FROM public.branches WHERE id=$1",[branch]);
    await rows("DELETE FROM public.organizations WHERE id=$1",[org]);await watch.query('COMMIT');
   }).catch(async()=>{await watch.query('ROLLBACK').catch(()=>{});});
   await Promise.all([a.end(),b.end(),watch.end()]);
  }
 },30000);
});
