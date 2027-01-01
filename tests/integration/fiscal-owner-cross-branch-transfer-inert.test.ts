import {randomUUID} from 'node:crypto';
import {describe,it,expect} from 'vitest';
import {getDbUrl,openDb} from './db';
import {canImpersonate,runAsPersist,seedRlsFixture} from './rls';
import {installApprovedRawWriterFixture} from './approvedRawWriterFixture';
const url=getDbUrl(),local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
describe.skipIf(!local)('owner source program cross-branch recorded inventory transfer',()=>{
 it('requires both branches and their original workday sources without creating a seal',async ctx=>{
  const db=openDb(url!);await db.connect();await db.query("BEGIN; SET LOCAL timezone='Africa/Cairo'");
  try{
   await installApprovedRawWriterFixture(db,url!);const ids=await seedRlsFixture(db);if(!await canImpersonate(db))return ctx.skip();
   const accountOrg=(await db.query("SELECT organization_id org FROM public.branches WHERE id=$1",[ids.branchA])).rows[0].org;
   const sibling=randomUUID(),wh=randomUUID(),fromProd=randomUUID(),toProd=randomUUID();
   await db.query("INSERT INTO public.branches(id,name,organization_id) VALUES($1,'QA same owner second branch',$2)",[sibling,accountOrg]);
   await db.query("SELECT public.seed_account_mappings($1),public.seed_treasury_accounts($1)",[sibling]);
   await db.query("INSERT INTO public.user_branch_access(user_id,branch_id) VALUES($1,$2),($3,$2) ON CONFLICT DO NOTHING",[ids.users.owner,sibling,ids.users.super_admin]);
   await db.query("UPDATE public.roles SET permissions=permissions||$1::jsonb WHERE role IN ('owner','super_admin')",[JSON.stringify(['accounts.view','reports.financial','history.unlimited','accounting.reconciliation.manage','accounting.treasury.transfer','shifts.report.shift','shifts.day_close','customers.view','suppliers.view','inventory.view','raw_materials.view','inventory.ledger.view','warehouses.view','waste.view','approvals.review','purchases.view','purchases.requests','purchases.rfq','purchases.receiving','production.manage','reports.costing','pos.view','pos.kds_view','shifts.view','inventory.transfer.create','inventory.transfer.approve'])]);
   const dates=(await db.query("SELECT (date_trunc('month',d)-interval '1 month')::date::text start,(date_trunc('month',d)::date-1)::text stop,date_trunc('month',d)::date::text opening,d::text today,(d-1)::text previous,CASE WHEN d>date_trunc('month',d)::date AND (statement_timestamp() AT TIME ZONE 'Africa/Cairo')::time<time '23:59' THEN '23:59' ELSE '00:00' END sibling_cutoff FROM (SELECT (statement_timestamp() AT TIME ZONE 'Africa/Cairo')::date d)x")).rows[0];
   const plans=[{branch:ids.branchA,cutoff:'00:00',day:dates.today},{branch:sibling,cutoff:dates.sibling_cutoff,day:dates.sibling_cutoff==='23:59'?dates.previous:dates.today}];
   for(const p of plans){
    await db.query("INSERT INTO public.branch_settings(branch_id,currency,business_day_mode,business_day_start,business_day_end) VALUES($1,'EGP','fixed_time',$2,$2) ON CONFLICT(branch_id) DO UPDATE SET currency='EGP',business_day_mode=excluded.business_day_mode,business_day_start=excluded.business_day_start,business_day_end=excluded.business_day_end",[p.branch,p.cutoff]);
    await db.query("UPDATE public.branch_settings SET updated_at=($2::date+$3::time) AT TIME ZONE 'Africa/Cairo' WHERE branch_id=$1",[p.branch,p.day,p.cutoff]);
    await db.query("INSERT INTO public.business_day_state(branch_id,business_date,started_at,updated_at) VALUES($1,$2,($2::date+$3::time) AT TIME ZONE 'Africa/Cairo',transaction_timestamp()) ON CONFLICT(branch_id) DO UPDATE SET business_date=excluded.business_date,started_at=excluded.started_at,updated_at=excluded.updated_at",[p.branch,p.day,p.cutoff]);
    const times=(await db.query("SELECT ($1::date+$3::time) AT TIME ZONE 'Africa/Cairo' ws,($2::date+$3::time) AT TIME ZONE 'Africa/Cairo' we",[dates.stop,dates.opening,p.cutoff])).rows[0];
    await db.query("INSERT INTO public.daily_closes(branch_id,business_date,status,created_at,closed_at,report_snapshot) VALUES($1,$2,'closed',$3,$3,$4::jsonb)",[p.branch,dates.stop,times.we,JSON.stringify({success:true,business_day_mode:'fixed_time',window_start:(times.ws as Date).toISOString(),window_end:(times.we as Date).toISOString(),cash_after_outflows:0,cash_sales:0,currency:'EGP',payment_methods:[]})]);
   }
   const oldAt=(await db.query("SELECT ($1::date+time '12:00') AT TIME ZONE 'Africa/Cairo' at",[dates.stop])).rows[0].at;
   await db.query("INSERT INTO public.warehouses(id,name,branch_id,is_active,is_default) VALUES($1,'QA sibling warehouse',$2,true,true)",[wh,sibling]);
   for(const p of [{id:fromProd,branch:ids.branchA,warehouse:ids.whA,qty:5},{id:toProd,branch:sibling,warehouse:wh,qty:2}]){
    await db.query("INSERT INTO public.products(id,name,branch_id,cost_price,sale_price,is_active,created_at,product_type) VALUES($1,'QA branch transfer product',$2,7,15,true,$3,'ready')",[p.id,p.branch,oldAt]);
    await db.query("INSERT INTO public.inventory(product_id,warehouse_id,branch_id,quantity) VALUES($1,$2,$3,$4)",[p.id,p.warehouse,p.branch,p.qty]);
    await db.query("INSERT INTO public.inventory_batches(product_id,warehouse_id,branch_id,batch_number,quantity,unit_cost,created_at) VALUES($1,$2,$3,'QA branch opening',$4,7,$5)",[p.id,p.warehouse,p.branch,p.qty,oldAt]);
    await db.query("INSERT INTO public.inventory_ledger(product_id,warehouse_id,branch_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at) VALUES($1,$2,$3,$4::numeric,7,$4::numeric*7,0,$4::numeric,'adjustment','opening',$5)",[p.id,p.warehouse,p.branch,p.qty,oldAt]);
   }
   async function write(sql:string,args:unknown[],actor=ids.users.owner){const r=await runAsPersist(db,actor,sql,args);expect(r.error).toBeUndefined();return r.rows[0].r as Record<string,unknown>;}
   const product=await write("SELECT public.create_warehouse_transfer($1,$2,$3,$4::jsonb,'QA same organization transfer',NULL) r",[ids.whA,wh,ids.branchA,JSON.stringify([{item_type:'product',item_id:fromProd,destination_item_id:toProd,quantity:1,unit_cost:7}])],ids.users.super_admin);
   expect(product,JSON.stringify(product)).toMatchObject({success:true,transfer_id:expect.any(String)});
   expect(await write("SELECT public.approve_warehouse_transfer($1) r",[product.transfer_id],ids.users.super_admin)).toMatchObject({success:true});
   const fromRaw=randomUUID(),toRaw=randomUUID(),rawUnit=randomUUID();
   await db.query("INSERT INTO public.units(id,code,name,symbol,is_active) VALUES($1,$2,'QA transfer mass','qa-cross-kg',true)",[rawUnit,randomUUID()]);
   for(const p of [{id:fromRaw,branch:ids.branchA,warehouse:ids.whA,qty:5},{id:toRaw,branch:sibling,warehouse:wh,qty:2}]){
    await db.query("INSERT INTO public.raw_materials(id,code,name,branch_id,unit_id,default_cost,is_active,created_at) VALUES($1,$2,'QA cross branch raw',$3,$4,5,true,$5)",[p.id,randomUUID(),p.branch,rawUnit,oldAt]);
    await db.query("INSERT INTO public.raw_material_inventory(raw_material_id,branch_id,quantity,avg_cost) VALUES($1,$2,$3,5)",[p.id,p.branch,p.qty]);
    await db.query("INSERT INTO public.raw_material_batches(raw_material_id,branch_id,warehouse_id,batch_number,quantity,unit_cost,source_type,created_at) VALUES($1,$2,$3,'QA RAW opening',$4,5,'opening',$5)",[p.id,p.branch,p.warehouse,p.qty,oldAt]);
    await db.query("INSERT INTO public.inventory_ledger(raw_material_id,warehouse_id,branch_id,quantity,unit_cost,total_cost,before_qty,after_qty,entry_type,reference_type,created_at) VALUES($1,$2,$3,$4::numeric,5,$4::numeric*5,0,$4::numeric,'adjustment','opening',$5)",[p.id,p.warehouse,p.branch,p.qty,oldAt]);
    await db.query("INSERT INTO private.raw_cost_v2_activated_coordinates(branch_id,activation_note,activated_at) VALUES($1,'QA existing approved raw branch',$2) ON CONFLICT DO NOTHING",[p.branch,oldAt]);
   }
   const raw=await write("SELECT public.create_warehouse_transfer($1,$2,$3,$4::jsonb,'QA same organization raw transfer',NULL) r",[ids.whA,wh,ids.branchA,JSON.stringify([{item_type:'raw_material',item_id:fromRaw,destination_item_id:toRaw,quantity:1,unit_cost:5}])],ids.users.super_admin);
   expect(raw,JSON.stringify(raw)).toMatchObject({success:true,transfer_id:expect.any(String)});
   expect(await write("SELECT public.approve_warehouse_transfer($1) r",[raw.transfer_id],ids.users.super_admin)).toMatchObject({success:true});
   const archive=await write('SELECT public.prepare_fiscal_late_observed_archive($1,$2,$3,$4) r',[ids.branchA,dates.start,dates.stop,randomUUID()]);
   expect(archive,JSON.stringify(archive)).toMatchObject({success:true,receipt_created:false});
   const review=await write('SELECT public.capture_fiscal_late_coordinate_review($1,$2,$3,$4) r',[ids.branchA,archive.archive_reference,archive.source_digest,randomUUID()]);
   expect(review,JSON.stringify(review)).toMatchObject({success:true,available:true,ready:false});
   const scope=await write("SELECT public.prepare_fiscal_owner_holdings_evidence($1,'late_coordinate_review',$2,$3,$4) r",[ids.branchA,review.review_reference,review.manifest_digest,randomUUID()]);
   expect(scope,JSON.stringify(scope)).toMatchObject({success:true,scope_reference:expect.any(String)});
   const program=await write('SELECT public.prepare_fiscal_owner_program_balances($1,$2,$3,$4) r',[ids.branchA,scope.scope_reference,scope.scope_digest,randomUUID()]);
   expect(program,JSON.stringify(program)).toMatchObject({success:true,ready:false,receipt_created:false});
   const effects=(await db.query("SELECT e.branch_id,e.source_role,e.effective_date::text AS workdate,private.fiscal_late_cross_branch_transfer_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='warehouse_transfer' AND e.source_id=$2",[program.bundle_reference,product.transfer_id])).rows;
   expect(effects).toHaveLength(2);
   expect(effects.find(x=>x.source_role==='source')).toMatchObject({branch_id:ids.branchA,workdate:plans[0].day,effect:{both_branch_effects_bound:true,source_day:plans[0].day,destination_day:plans[1].day}});
   expect(effects.find(x=>x.source_role==='destination')).toMatchObject({branch_id:sibling,workdate:plans[1].day,effect:{both_branch_effects_bound:true,source_day:plans[0].day,destination_day:plans[1].day}});
   expect(effects[0].effect).toEqual(effects[1].effect);
   const rawEffects=(await db.query("SELECT e.branch_id,e.source_role,e.effective_date::text AS workdate,private.fiscal_late_cross_branch_transfer_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='warehouse_transfer' AND e.source_id=$2",[program.bundle_reference,raw.transfer_id])).rows;
   expect(rawEffects).toHaveLength(2);
   expect(rawEffects.every(x=>x.effect?.both_branch_effects_bound===true)).toBe(true);
   await db.query("SELECT set_config('app.user_id',$1,true)",[ids.users.owner]);
   for(const p of plans){
    const cov=(await db.query("SELECT private.fiscal_owner_event_coverage(h,b,$2) r FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_owner_holdings_evidence_scope h ON h.id=b.scope_id WHERE b.id=$1",[program.bundle_reference,p.branch])).rows[0].r;
    expect(cov,JSON.stringify(cov)).toMatchObject({success:true,financial_complete:false,family_summary:{warehouse_transfer:{recorded_effect_count:2},warehouse_transfer_item:{recorded_effect_count:2},stock_transaction:{recorded_effect_count:1}}});
   }
   await db.query('SAVEPOINT cross_branch_changed');try{
    await db.query("UPDATE public.stock_transactions SET quantity=quantity+1 WHERE branch_id=$1 AND reference_id=$2",[sibling,product.transfer_id]);
    expect((await db.query("SELECT private.fiscal_late_cross_branch_transfer_effect(b,e) effect FROM private.fiscal_owner_program_balance_bundle b JOIN private.fiscal_late_existing_event e ON e.observation_id=b.observation_id WHERE b.id=$1 AND e.source_kind='warehouse_transfer' AND e.source_id=$2",[program.bundle_reference,product.transfer_id])).rows.every(x=>x.effect===null)).toBe(true);
   }finally{await db.query('ROLLBACK TO SAVEPOINT cross_branch_changed');await db.query('RELEASE SAVEPOINT cross_branch_changed');}
  }finally{await db.query('ROLLBACK');await db.end();}
 },30000);
});
