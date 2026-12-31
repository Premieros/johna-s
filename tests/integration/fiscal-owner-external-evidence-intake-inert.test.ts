/** Test-only candidate intake; real observations, no stored evidence or certifier. */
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
describe.skipIf(!local)('owner-supplied opening and nonoperation intake (synthetic only)',()=>{
 let db:pg.Client,ids:RlsIds,available=false,org='',branch2='',closeA='',closeB='';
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
  branch2=(await db.query<{id:string}>("INSERT INTO public.branches(name,organization_id) VALUES('QA composition branch',$1) RETURNING id",[org])).rows[0].id;
  await db.query("UPDATE public.roles SET permissions=(permissions-'accounting.treasury.main_cash.pay')||$1::jsonb WHERE role='owner'",[JSON.stringify(permissions)]);
  await db.query('INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[ids.users.owner,branch2]);
  for(const b of [ids.branchA,branch2])await db.query('INSERT INTO private.fiscal_period_registry(branch_id,organization_id,evidence_revision,first_period_start) VALUES($1,$2,0,$3)',[b,org,first]);
  closeA=await source(ids.branchA,end,40);closeB=await source(branch2,end,50);await source(ids.branchB,end,999);
  const sale=(await db.query<{id:string}>(`INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,customer_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at)
   VALUES($1,$2,$3,$4,10,0,0,10,10,'cash','completed',$5) RETURNING id`,['QA-'+randomUUID(),ids.branchA,ids.whA,ids.custA,stamp])).rows[0].id;
  await db.query<{id:string}>(`INSERT INTO public.inventory_ledger(product_id,branch_id,warehouse_id,quantity,unit_cost,total_cost,entry_type,reference_type,reference_id,created_at)
   VALUES($1,$2,$3,-1,2,-2,'sale','sale',$4,$5) RETURNING id`,[ids.prodA,ids.branchA,ids.whA,sale,stamp]);
 },30000);
 afterAll(async()=>{if(db){await db.query('ROLLBACK').catch(()=>{});await db.end();}});

 type Claim={branch:string;revision:number;digest:string;opening:{account:string;amount:number|null;documentHash:string}|null;nonoperation:{date:string;windowStart:string;windowEnd:string;documentHash:string}|null};
 async function inspectCandidate(actor:string,claim:Claim){
  const r=await observe(actor);
  if(!r.success||!r.observation)return 'OWNER_SCOPE_REQUIRED';
  const o=r.observation as {
    registry_revisions:Record<string,number>;
    saved_closes:{branches:Record<string,{missing_dates:string[];invalid_dates:string[];duplicate_dates:string[]}>};
    treasury:{recorded_accounts:{id:string;branch_id:string}[]};
  };
  if(!Object.prototype.hasOwnProperty.call(o.registry_revisions,claim.branch))return 'BRANCH_REQUIRED';
  if(r.observation_digest!==claim.digest||o.registry_revisions[claim.branch]!==claim.revision)return 'STALE_EVIDENCE';
  if(!claim.opening||claim.opening.amount===null||!Number.isFinite(claim.opening.amount))return 'OPENING_MISSING';
  if(!/^[0-9a-f]{64}$/.test(claim.opening.documentHash)||!o.treasury.recorded_accounts.some(a=>a.branch_id===claim.branch&&a.id===claim.opening?.account))return 'OPENING_SOURCE_REQUIRED';
  const n=claim.nonoperation,b=o.saved_closes.branches[claim.branch];
  if(!n||!/^([0-9a-f]{64})$/.test(n.documentHash))return 'NONOPERATION_SOURCE_REQUIRED';
  if(!b.missing_dates.includes(n.date)||b.invalid_dates.includes(n.date)||b.duplicate_dates.includes(n.date))return 'DATE_CONTRADICTION';
  // This is a synthetic claimed historical fixed window, not a substitute for a trusted cutoff calendar.
  const valid=(await db.query<{valid:boolean}>(`SELECT ($1::timestamptz AT TIME ZONE 'Africa/Cairo')::date=$3::date
   AND ($2::timestamptz AT TIME ZONE 'Africa/Cairo')::date<=$3::date+1 AND $2::timestamptz>$1::timestamptz valid`,
   [n.windowStart,n.windowEnd,n.date])).rows[0].valid;
  if(!valid)return 'WINDOW_CONTRADICTION';
  // A positive contradiction is sufficient to refuse, absence is never exhaustive proof.
  const conflict=(await db.query<{conflict:boolean}>(`SELECT EXISTS(SELECT 1 FROM public.sales WHERE branch_id=$1
    AND created_at >= $2::timestamptz AND created_at < $3::timestamptz)
   OR EXISTS(SELECT 1 FROM public.inventory_ledger WHERE branch_id=$1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz) conflict`,
   [claim.branch,n.windowStart,n.windowEnd])).rows[0].conflict;
  return conflict?'ACTIVITY_CONTRADICTION':'CANDIDATE_SHAPE_ONLY_UNVERIFIED';
 }
 async function candidate():Promise<Claim>{
  const r=await observe(ids.users.owner);
  const t=r.observation?.treasury as {recorded_accounts:{id:string;branch_id:string;account_type:string}[]};
  const account=t.recorded_accounts.find(a=>a.branch_id===ids.branchA&&a.account_type==='cash')!.id;
  return {branch:ids.branchA,revision:0,digest:r.observation_digest!,opening:{account,amount:0,documentHash:'a'.repeat(64)},
   nonoperation:{date:first,windowStart:'2025-12-30T06:00:00Z',windowEnd:'2025-12-31T01:00:00Z',documentHash:'b'.repeat(64)}};
 }
 it('explicit supplied zero is shape-valid but not verified; missing/different owner or branch and source-less claims refuse',async ctx=>{
  if(!available)return ctx.skip();const before=await state(),c=await candidate();
  expect(await inspectCandidate(ids.users.owner,c)).toBe('CANDIDATE_SHAPE_ONLY_UNVERIFIED');
  expect(await inspectCandidate(ids.users.owner,{...c,opening:{...c.opening!,amount:null}})).toBe('OPENING_MISSING');
  expect(await inspectCandidate(ids.users.owner,{...c,opening:null})).toBe('OPENING_MISSING');
  expect(await inspectCandidate(ids.users.owner,{...c,opening:{...c.opening!,documentHash:''}})).toBe('OPENING_SOURCE_REQUIRED');
  expect(await inspectCandidate(ids.users.owner,{...c,branch:ids.branchB})).toBe('BRANCH_REQUIRED');
  expect(await inspectCandidate(ids.users.super_admin,c)).toBe('OWNER_SCOPE_REQUIRED');
  expect(await inspectCandidate(ids.users.owner,{...c,nonoperation:null})).toBe('NONOPERATION_SOURCE_REQUIRED');
  expect(await inspectCandidate(ids.users.owner,{...c,nonoperation:{...c.nonoperation!,date:end}})).toBe('DATE_CONTRADICTION');
  expect(await state()).toEqual(before);
 });
 it('genuine recorded activity contradicts claimed nonoperation, and changed source or registry invalidates prior candidate',async ctx=>{
  if(!available)return ctx.skip();const c=await candidate(),before=await state();
  await db.query('SAVEPOINT evidence_change');try{
   await db.query(`INSERT INTO public.sales(invoice_number,branch_id,warehouse_id,customer_id,subtotal,discount_amount,tax_amount,total,paid_amount,payment_method,status,created_at)
    VALUES($1,$2,$3,$4,2,0,0,2,2,'cash','completed',$5)`,['QA-'+randomUUID(),ids.branchA,ids.whA,ids.custA,'2025-12-30T10:00:00Z']);
   expect(await inspectCandidate(ids.users.owner,c)).toBe('STALE_EVIDENCE');
   const refreshed=await candidate();
   expect(await inspectCandidate(ids.users.owner,refreshed)).toBe('ACTIVITY_CONTRADICTION');
   await source(ids.branchA,first,2);
   expect(await inspectCandidate(ids.users.owner,refreshed)).toBe('STALE_EVIDENCE');
   expect(await inspectCandidate(ids.users.owner,await candidate())).toBe('DATE_CONTRADICTION');
   await db.query('UPDATE private.fiscal_period_registry SET evidence_revision=1 WHERE branch_id=$1',[ids.branchA]);
   expect(await inspectCandidate(ids.users.owner,await candidate())).toBe('STALE_EVIDENCE');
  }finally{await db.query('ROLLBACK TO SAVEPOINT evidence_change');await db.query('RELEASE SAVEPOINT evidence_change');}
  expect(await state()).toEqual(before);
  expect((await db.query('SELECT private.fiscal_stage_ready($1) ready',[org])).rows[0].ready).toBe(false);
 });


 async function proposeProspectiveZero(actor:string,claim:Claim,ownerChoice:'zero'|'carry'|null){
  const observed=await observe(actor);
  if(!observed.success||!observed.observation)return {error:'OWNER_SCOPE_REQUIRED'};
  const o=observed.observation as {registry_revisions:Record<string,number>;treasury:{recorded_accounts:{id:string;branch_id:string;account_type:string;verified_opening:number|null}[]}};
  if(!Object.prototype.hasOwnProperty.call(o.registry_revisions,claim.branch))return {error:'BRANCH_REQUIRED'};
  if(observed.observation_digest!==claim.digest||o.registry_revisions[claim.branch]!==claim.revision)return {error:'STALE_EVIDENCE'};
  const account=o.treasury.recorded_accounts.find(a=>a.branch_id===claim.branch&&a.id===claim.opening?.account);
  if(!account||account.account_type!=='cash')return {error:'CASH_OPENING_SCOPE_REQUIRED'};
  if(ownerChoice!=='zero')return {error:'EXPLICIT_OWNER_CHOICE_REQUIRED'};
  // Known nonzero or a contradictory supplied amount requires reconciliation, not zeroing.
  if(account.verified_opening!==null||claim.opening?.amount!==null)return {error:'KNOWN_OR_SUPPLIED_OPENING_REQUIRES_REVIEW'};
  return {oldVerifiedOpening:null,newOpeningChoice:0,kind:'OWNER_ZERO_POLICY_PROPOSAL_ONLY',
   ready:false,postingPerformed:false,obligationsCleared:false};
 }
 it('prospective start-zero proposal retains unknown history and does not erase actual source records',async ctx=>{
  if(!available)return ctx.skip();const before=await state(),c=await candidate();
  const oldMissing={...c,opening:{...c.opening!,amount:null}};
  expect(await inspectCandidate(ids.users.owner,oldMissing)).toBe('OPENING_MISSING');
  const observed=await observe(ids.users.owner);
  expect(await proposeProspectiveZero(ids.users.owner,oldMissing,'zero')).toEqual({oldVerifiedOpening:null,newOpeningChoice:0,
   kind:'OWNER_ZERO_POLICY_PROPOSAL_ONLY',ready:false,postingPerformed:false,obligationsCleared:false});
  expect(await proposeProspectiveZero(ids.users.super_admin,oldMissing,'zero')).toEqual({error:'OWNER_SCOPE_REQUIRED'});
  expect(await proposeProspectiveZero(ids.users.owner,oldMissing,null)).toEqual({error:'EXPLICIT_OWNER_CHOICE_REQUIRED'});
  expect(await proposeProspectiveZero(ids.users.owner,{...oldMissing,revision:1},'zero')).toEqual({error:'STALE_EVIDENCE'});
  expect(await proposeProspectiveZero(ids.users.owner,{...oldMissing,opening:{...c.opening!,amount:20}},'zero')).toEqual({error:'KNOWN_OR_SUPPLIED_OPENING_REQUIRES_REVIEW'});
  expect(await observe(ids.users.owner)).toEqual(observed);
  expect(await state()).toEqual(before);
  expect((await db.query('SELECT private.fiscal_stage_ready($1) ready',[org])).rows[0].ready).toBe(false);
 });
});