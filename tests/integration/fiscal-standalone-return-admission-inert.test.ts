import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { getDbUrl, openDb } from './db';
import { activateApprovedRawFixture, installApprovedRawWriterFixture } from './approvedRawWriterFixture';

const dbUrl = getDbUrl();
const skip = !dbUrl || !['localhost','127.0.0.1','[::1]'].includes(new URL(dbUrl).hostname);

describe.skipIf(skip).each(['legacy','approved'] as const)('native inactive standalone return admission (%s)', (engine) => {
  let client: pg.Client;
  const branchId = randomUUID();
  const warehouseId = randomUUID();
  const otherBranchId = randomUUID();
  const otherWarehouseId = randomUUID();
  const userId = randomUUID();
  const manageUserId = randomUUID();
  const viewUserId = randomUUID();
  const otherBranchManageUserId = randomUUID();
  const supplierId = randomUUID();
  const gramUnitId = randomUUID();
  const rawAId = randomUUID();
  const rawBId = randomUUID();
  const orgId=randomUUID(),otherOrgId=randomUUID();
  const oldStamp='2026-09-01T09:30:00Z',oldDate='2026-09-01';
  const manageRole = `qa_purchase_manage_${randomUUID().slice(0, 8)}`;
  const viewRole = `qa_purchase_view_${randomUUID().slice(0, 8)}`;

  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
    (await client.query(sql, params)).rows as T[];

  async function asAdmin<T>(fn: () => Promise<T>): Promise<T> {
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
    await client.query(`SET LOCAL ROLE service_role`);
    try { return await fn(); }
    finally {
      await client.query('RESET ROLE').catch(() => {});
      await client.query('RESET app.user_id').catch(() => {});
    }
  }

  async function asUser<T>(actorId: string, fn: () => Promise<T>): Promise<T> {
    await client.query(`SELECT set_config('app.user_id', $1, true)`, [actorId]);
    await client.query(`SET LOCAL ROLE authenticated`);
    try { return await fn(); }
    finally {
      await client.query('RESET ROLE').catch(() => {});
      await client.query('RESET app.user_id').catch(() => {});
    }
  }

  async function rawQty(rawId: string): Promise<number> {
    const rows = await q<{ quantity: string }>(
      `SELECT COALESCE(quantity,0)::text AS quantity
       FROM public.raw_material_warehouse_inventory
       WHERE raw_material_id=$1 AND branch_id=$2 AND warehouse_id=$3`,
      [rawId, branchId, warehouseId],
    );
    return rows.length ? Number(rows[0].quantity) : 0;
  }

  beforeAll(async () => {
    client = openDb(dbUrl!);
    await client.connect();
    await client.query('BEGIN');
    if (engine === 'approved') await installApprovedRawWriterFixture(client, dbUrl!);
    await client.query(`ALTER TABLE public.users DISABLE TRIGGER trg_users_role_guard`);
    await client.query("INSERT INTO public.organizations(id,name,slug) VALUES($1::uuid,'QA return org',$1::uuid::text),($2::uuid,'QA unrelated org',$2::uuid::text)",[orgId,otherOrgId]);
    await client.query("INSERT INTO public.branches(id,name,organization_id) VALUES($1,'QA return branch',$3),($2,'QA unrelated branch',$4)",[branchId,otherBranchId,orgId,otherOrgId]);
    await client.query(
      `INSERT INTO auth.users (id,email,role,aud,instance_id,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
       VALUES ($1,$2,'authenticated','authenticated',gen_random_uuid(),'{}'::jsonb,'{}'::jsonb,now(),now())`,
      [userId, `purchase-edit-${userId}@example.test`],
    );
    await client.query(
      `INSERT INTO public.users (id,email,full_name,role,branch_id,is_active)
       VALUES ($1,$2,'Purchase Edit Super Admin','super_admin',$3,true)`,
      [userId, `purchase-edit-${userId}@example.test`, branchId],
    );
    await client.query(
      `INSERT INTO public.roles (role,name_ar,name_en,permissions,scope,is_active) VALUES
       ($1,'إدارة تعديل المشتريات','Purchase correction manager','["purchases.manage"]'::jsonb,'branch',true),
       ($2,'عرض المشتريات','Purchase viewer','["purchases.view"]'::jsonb,'branch',true)`,
      [manageRole, viewRole],
    );
    await client.query(
      `INSERT INTO public.users (id,email,full_name,role,branch_id,is_active) VALUES
       ($1,$2,'Permission Purchase Manager',$3,$4,true),
       ($5,$6,'Purchase Viewer',$7,$4,true),
       ($8,$9,'Other Branch Purchase Manager',$3,$10,true)`,
      [
        manageUserId, `${manageUserId}@example.test`, manageRole, branchId,
        viewUserId, `${viewUserId}@example.test`, viewRole,
        otherBranchManageUserId, `${otherBranchManageUserId}@example.test`, otherBranchId,
      ],
    );
    await client.query(`INSERT INTO public.warehouses (id,name,branch_id,is_active) VALUES ($1,'Purchase Edit WH',$2,true)`, [warehouseId, branchId]);
    await client.query(`INSERT INTO public.warehouses (id,name,branch_id,is_active) VALUES ($1,'Other WH',$2,true)`, [otherWarehouseId, otherBranchId]);
    await client.query(`INSERT INTO public.suppliers (id,name,branch_id) VALUES ($1,'Purchase Edit Supplier',$2)`, [supplierId, branchId]);
    await client.query(`INSERT INTO public.units (id,code,name,symbol,is_active) VALUES ($1,$2,'Gram','جم',true)`, [gramUnitId, `G-${randomUUID()}`]);
    await client.query(
      `INSERT INTO public.raw_materials (id,code,name,unit_id,min_stock,default_cost,is_active,branch_id)
       VALUES ($1,$2,'Purchase Edit Raw A',$3,0,0,true,$4),($5,$6,'Purchase Edit Raw B',$3,0,0,true,$4)`,
      [rawAId, `RM-A-${randomUUID()}`, gramUnitId, branchId, rawBId, `RM-B-${randomUUID()}`],
    );
    await client.query(`SELECT public.ensure_chart_of_accounts($1)`, [branchId]);
    await client.query(`SELECT public.seed_account_mappings($1)`, [branchId]);
    await client.query(`UPDATE public.settings SET tax_enabled=false`);
    if (engine === 'approved') {
      await activateApprovedRawFixture(client, branchId, warehouseId, rawAId);
      await activateApprovedRawFixture(client, branchId, warehouseId, rawBId);
    }
  });

  afterAll(async () => {
    await client.query('ROLLBACK').catch(() => {});
    await client.end().catch(() => {});
  });


  type ReturnResult={success:boolean;purchase_id?:string;returned_amount?:number;fully_returned?:boolean;error?:string;detail?:string;return_id?:string;journal_id?:string;operation_id?:string};
  async function oldPurchase(number:string){
    const result=await asAdmin(()=>q<{r:{success:boolean;purchase_id?:string}}>(
      "SELECT public.process_purchase($1,$2,$3,$4,100,0,0,100,0,'credit','completed',NULL,$5::jsonb) r",
      [number,supplierId,branchId,warehouseId,JSON.stringify([{raw_material_id:rawAId,unit_name:'kg',quantity:1,unit_cost:100}])]));
    expect(result[0].r).toMatchObject({success:true});const id=result[0].r.purchase_id!;
    // Existing canonical test pattern: establish synthetic previously recorded purchase date.
    await q("UPDATE public.purchases SET created_at=$2 WHERE id=$1",[id,oldStamp]);
    await q("UPDATE public.purchase_items SET created_at=$2 WHERE purchase_id=$1",[id,oldStamp]);
    await q("UPDATE public.inventory_ledger SET created_at=$2 WHERE reference_type='purchase' AND reference_id=$1",[id,oldStamp]);
    await q("UPDATE public.raw_material_batches SET created_at=$2 WHERE source_type='purchase' AND source_id=$1",[id,oldStamp]);
    await q("UPDATE public.inventory_batches SET created_at=$2 WHERE source_type='purchase' AND source_id=$1",[id,oldStamp]);
    await q("UPDATE public.journal_entry_lines SET created_at=$2 WHERE journal_entry_id IN (SELECT id FROM public.journal_entries WHERE reference_type='purchase' AND reference_id=$1)",[id,oldStamp]);
    await q("UPDATE public.journal_entries SET created_at=$2,entry_date=$3 WHERE reference_type='purchase' AND reference_id=$1",[id,oldStamp,oldDate]);
    const item=(await q<{id:string}>("SELECT id FROM public.purchase_items WHERE purchase_id=$1",[id]))[0].id;
    return {id,item,number};
  }
  async function directReturn(p:{id:string;item:string},quantity:number,actor=manageUserId){
    return (await asUser(actor,()=>q<{r:ReturnResult}>("SELECT public.process_purchase_return($1,$2::jsonb,$3) r",
      [p.id,JSON.stringify([{purchase_item_id:p.item,quantity}]),'QA standalone return'])))[0].r;
  }
  async function returned(p:{id:string;item:string}){
    return (await q<{amount:string;qty:string;paid:string;status:string}>(`SELECT p.returned_amount::text amount,i.returned_quantity::text qty,p.paid_amount::text paid,p.status
       FROM public.purchases p JOIN public.purchase_items i ON i.purchase_id=p.id WHERE p.id=$1 AND i.id=$2`,[p.id,p.item]))[0];
  }
  async function originalJournal(p:{id:string}){
    return (await q("SELECT jsonb_agg(to_jsonb(j) ORDER BY id) original FROM public.journal_entries j WHERE reference_type='purchase' AND reference_id=$1",[p.id]))[0];
  }
  async function returnJournals(p:{number:string}){
    return q<{id:string;d:string;reference_id:string|null;net:string;ap:string}>(`SELECT j.id,j.entry_date::text d,j.reference_id,
      ROUND(SUM(l.debit-l.credit),2)::text net,
      ROUND(COALESCE(SUM(l.debit-l.credit) FILTER(WHERE l.account_id=public.resolve_account_key($1,'ap')),0),2)::text ap
      FROM public.journal_entries j JOIN public.journal_entry_lines l ON l.journal_entry_id=j.id
      WHERE j.branch_id=$1 AND j.reference_type='purchase_return' AND j.reference_number=$2
      GROUP BY j.id,j.entry_date,j.reference_id ORDER BY j.id`,[branchId,p.number]);
  }
  async function setStart(start:string){
    await q("INSERT INTO public.branch_settings(branch_id,business_day_mode,business_day_start,business_day_end) VALUES($1,'fixed_time',$2::time,'23:59:59') ON CONFLICT(branch_id) DO UPDATE SET business_day_mode='fixed_time',business_day_start=EXCLUDED.business_day_start,business_day_end=EXCLUDED.business_day_end",[branchId,start]);
    return (await q<{d:string;calendar:string}>("SELECT private.current_fixed_business_date($1,now())::text d,(now() AT TIME ZONE 'Africa/Cairo')::date::text calendar",[branchId]))[0];
  }



  type Result={success:boolean;ready?:boolean;error?:string;source_fingerprint?:string;payload_fingerprint?:string;operation_id?:string;
   replay?:boolean;admitted?:boolean;committed_revision?:number;journal_id?:string;ledger_ids?:string[]};
  async function actor(id:string,query:string,params:unknown[]=[]){
    await q("SELECT set_config('app.user_id',$1,true)",[id]);
    try{return (await q<{r:Result}>(query,params))[0].r;}
    finally{await q('RESET app.user_id').catch(()=>{});}
  }
  async function preview(p:{id:string;item:string},key:string,quantity:number,who=manageUserId){
    return actor(who,"SELECT private.fiscal_standalone_return_preview($1,$2,$3::jsonb,$4,NULL) r",[key,p.id,
      JSON.stringify([{purchase_item_id:p.item,quantity}]),'QA admission']);
  }
  async function admit(p:{id:string;item:string},key:string,quantity:number,proof:Result,who=manageUserId){
    return actor(who,"SELECT private.fiscal_admit_standalone_return($1,$2,$3::jsonb,$4,$5,$6) r",[key,p.id,
      JSON.stringify([{purchase_item_id:p.item,quantity}]),'QA admission',proof.payload_fingerprint,proof.source_fingerprint]);
  }
  async function stateFor(start:string){
    const d=await setStart(start);
    await q(`INSERT INTO public.business_day_state(branch_id,business_date,started_at)
     VALUES($1,$2,($2::date::timestamp+$3::time) AT TIME ZONE 'Africa/Cairo')
     ON CONFLICT(branch_id) DO UPDATE SET business_date=EXCLUDED.business_date,started_at=EXCLUDED.started_at`,[branchId,d.d,start]);
    return (await q<{d:string|null}>('SELECT private.fiscal_stage_current_fixed_date($1,$2)::text d',[orgId,branchId]))[0].d;
  }
  async function counters(){
    return (await q(`SELECT (SELECT evidence_revision::int FROM private.fiscal_period_registry WHERE branch_id=$1) revision,
     (SELECT count(*)::int FROM private.fiscal_standalone_return_receipt WHERE branch_id=$1) receipts,
     (SELECT count(*)::int FROM private.fiscal_standalone_return_admission a JOIN private.fiscal_standalone_return_receipt r USING(operation_id) WHERE r.branch_id=$1) admissions`,[branchId]))[0];
  }
  it('admission recomputes exact source under shared registry lock; committed exact replay survives source/stage changes; insertion failure atomic',async()=>{
    const calendar=(await q<{d:string}>('SELECT CURRENT_DATE::text d'))[0].d;
    if(await stateFor('00:00')!==calendar)expect(await stateFor('23:59:59.999999')).toBe(calendar);
    for(const sig of ['private.fiscal_existing_admitted_standalone_return(uuid,uuid,text,text)','private.fiscal_admit_standalone_return(uuid,uuid,jsonb,text,text,text)']){
      expect((await q("SELECT has_function_privilege('authenticated',$1,'EXECUTE') auth,has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('service_role',$1,'EXECUTE') service",[sig]))[0]).toEqual({auth:false,anon:false,service:false});
    }
    expect((await q("SELECT has_table_privilege('authenticated','private.fiscal_standalone_return_admission','SELECT') auth,has_table_privilege('anon','private.fiscal_standalone_return_admission','INSERT') anon,has_table_privilege('service_role','private.fiscal_standalone_return_admission','SELECT') service"))[0]).toEqual({auth:false,anon:false,service:false});
    const legacy=await oldPurchase('QA-INACTIVE-'+randomUUID());
    expect(await directReturn(legacy,1)).toMatchObject({success:true,fully_returned:true});
    expect(await rawQty(rawAId)).toBe(0);
    const p=await oldPurchase('QA-ADMISSION-'+randomUUID()),origin=await originalJournal(p);
    const saved=(await q<{id:string}>(`INSERT INTO public.daily_closes(branch_id,business_date,status,closed_at,created_at,report_snapshot)
      VALUES($1,$2,'closed',$3,$3,$4) RETURNING id`,[branchId,oldDate,'2026-09-02T01:00:00Z',{success:true,business_day_mode:'fixed_time',window_start:'2026-09-01T06:00:00Z',window_end:'2026-09-02T01:00:00Z',cash_after_outflows:0,payment_methods:[],qa_supplier_due:100}]))[0].id;
    const snapshot=async()=>(await q("SELECT md5(to_jsonb(c)::text) hash FROM public.daily_closes c WHERE id=$1",[saved]))[0];
    const oldSnapshot=await snapshot();
    await q("INSERT INTO private.fiscal_period_registry(branch_id,organization_id,first_period_start,evidence_revision) VALUES($1,$2,$3,0),($4,$5,$3,0)",[branchId,orgId,oldDate,otherBranchId,otherOrgId]);
    const capture=randomUUID(),request=randomUUID(),boundary={[branchId]:{window_end:'2026-09-02T01:00:00Z'}};
    await q("INSERT INTO private.fiscal_prospective_capture(id,organization_id,request_id,owner_id,through_date,branch_revisions,boundaries) VALUES($1,$2,$3,$4,$5,$6,$7)",[capture,orgId,request,userId,oldDate,{[branchId]:0},boundary]);
    await q("INSERT INTO private.fiscal_prospective_receipt(organization_id,capture_id,request_id,owner_id,through_date,final_revisions,final_boundaries,choices,reporting_openings) VALUES($1,$2,$3,$4,$5,$6,$7,'{}','{}')",[orgId,capture,request,userId,oldDate,{[branchId]:0},boundary]);
    const key1=randomUUID(),key2=randomUUID(),proof1=await preview(p,key1,.25),stale2=await preview(p,key2,.25);
    expect(proof1).toMatchObject({success:true,ready:false});expect(proof1.source_fingerprint).toBe(stale2.source_fingerprint);
    expect(await admit(p,key1,.25,proof1)).toMatchObject({success:false,error:'FISCAL_STANDALONE_RETURN_NOT_READY'});
    expect(await counters()).toEqual({revision:0,receipts:0,admissions:0});
    const transport=async(purchase:{id:string;item:string},key:string,quantity:number,proof:Result,who=manageUserId,branch=branchId)=>actor(who,
      "SELECT private.fiscal_standalone_return_transport_execute($1,$2,$3,$4::jsonb,$5,$6,$7) r",
      [branch,key,purchase.id,JSON.stringify([{purchase_item_id:purchase.item,quantity}]),'QA admission',proof.payload_fingerprint,proof.source_fingerprint]);
    const transportStatus=async(key:string,proof:Result,who=manageUserId,branch=branchId)=>actor(who,
      "SELECT private.fiscal_standalone_return_transport_status($1,$2,$3,$4,$5) r",
      [branch,key,p.id,proof.payload_fingerprint,proof.source_fingerprint]);
    for(const sig of ['private.fiscal_standalone_return_transport_ready(uuid)','private.fiscal_standalone_return_transport_scope(uuid,uuid)',
      'private.fiscal_standalone_return_transport_preview(uuid,uuid,uuid,jsonb,text,text)','private.fiscal_standalone_return_transport_status(uuid,uuid,uuid,text,text)',
      'private.fiscal_standalone_return_transport_execute(uuid,uuid,uuid,jsonb,text,text,text)']){
      expect((await q("SELECT has_function_privilege('authenticated',$1,'EXECUTE') auth,has_function_privilege('anon',$1,'EXECUTE') anon,has_function_privilege('service_role',$1,'EXECUTE') service",[sig]))[0]).toEqual({auth:false,anon:false,service:false});
    }
    const transportPreview=await actor(manageUserId,"SELECT private.fiscal_standalone_return_transport_preview($1,$2,$3,$4::jsonb,$5,NULL) r",
      [branchId,key1,p.id,JSON.stringify([{purchase_item_id:p.item,quantity:.25}]),'QA admission']);
    expect(transportPreview).toMatchObject({success:true,ready:false,source_fingerprint:proof1.source_fingerprint,payload_fingerprint:proof1.payload_fingerprint});
    expect(await transport(p,key1,.25,proof1)).toMatchObject({success:false,error:'FISCAL_RETURN_TRANSPORT_DISABLED'});
    expect(await transport(p,key1,.25,proof1,viewUserId)).toMatchObject({success:false,error:'FISCAL_RETURN_SOURCE_UNVERIFIED'});
    expect(await transport(p,key1,.25,proof1,manageUserId,otherBranchId)).toMatchObject({success:false,error:'FISCAL_RETURN_SOURCE_UNVERIFIED'});
    expect(await transportStatus(key1,proof1)).toMatchObject({success:false,error:'FISCAL_RETURN_RECEIPT_UNVERIFIED'});
    const toggle=async(on:boolean)=>{for(const fn of ['fiscal_stage_ready','fiscal_standalone_return_ready'])await q("CREATE OR REPLACE FUNCTION private."+fn+"(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT "+(on?'true':'false')+" $$");};
    await toggle(true);
    expect(await admit(p,key1,.5,proof1)).toMatchObject({success:false,error:'FISCAL_RETURN_PAYLOAD_MISMATCH'});
    expect(await admit(p,key1,.25,{...proof1,source_fingerprint:'f'.repeat(64)})).toMatchObject({success:false,error:'FISCAL_RETURN_PREVIEW_STALE'});
    expect(await admit(p,key1,.25,proof1,otherBranchManageUserId)).toMatchObject({success:false,error:'FISCAL_RETURN_SOURCE_UNVERIFIED'});
    expect(await rawQty(rawAId)).toBe(1000);expect(await counters()).toEqual({revision:0,receipts:0,admissions:0});
    expect(await transport(p,key1,.25,proof1)).toMatchObject({success:false,error:'FISCAL_RETURN_TRANSPORT_DISABLED'});
    await q("CREATE OR REPLACE FUNCTION private.fiscal_standalone_return_transport_ready(p_org uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path=pg_catalog AS $qa_transport$ SELECT true $qa_transport$");
    expect(await transport(p,key1,.25,{...proof1,payload_fingerprint:undefined})).toMatchObject({success:false,error:'FISCAL_RETURN_PREVIEW_REQUIRED'});
    expect(await transport(p,key1,.5,proof1)).toMatchObject({success:false,error:'FISCAL_RETURN_PAYLOAD_MISMATCH'});
    const first=await transport(p,key1,.25,proof1);
    expect(first,JSON.stringify(first)).toMatchObject({success:true,replay:false,admitted:true,operation_id:key1,committed_revision:1,
     source_fingerprint:proof1.source_fingerprint,payload_fingerprint:proof1.payload_fingerprint});
    expect(await rawQty(rawAId)).toBe(750);expect(await counters()).toEqual({revision:1,receipts:1,admissions:1});
    const firstState=await returned(p);
    expect(await admit(p,key2,.25,stale2)).toMatchObject({success:false,error:'FISCAL_RETURN_PREVIEW_STALE'});
    expect(await transport(p,key2,.25,stale2)).toMatchObject({success:false,error:'FISCAL_RETURN_PREVIEW_STALE'});
    expect(await returned(p)).toEqual(firstState);
    await toggle(false);
    expect(await transport(p,key1,.25,proof1)).toMatchObject({success:false,error:'FISCAL_RETURN_TRANSPORT_DISABLED'});
    expect(await transportStatus(key1,proof1)).toMatchObject({success:true,replay:true,admitted:true,journal_id:first.journal_id});
    for(const denied of [await transportStatus(key1,proof1,viewUserId),await transportStatus(key1,proof1,manageUserId,otherBranchId),
      await transportStatus(key1,{...proof1,source_fingerprint:'f'.repeat(64)}),await transportStatus(key1,proof1,otherBranchManageUserId)]){
      expect(denied).toMatchObject({success:false,error:'FISCAL_RETURN_RECEIPT_UNVERIFIED'});
    }
    const replay=await admit(p,key1,.25,proof1);
    expect(replay).toMatchObject({success:true,replay:true,admitted:true,operation_id:key1,journal_id:first.journal_id,ledger_ids:first.ledger_ids,committed_revision:1});
    expect(await admit(p,key1,.25,{...proof1,source_fingerprint:'f'.repeat(64)})).toMatchObject({success:false,error:'FISCAL_RETURN_ADMISSION_UNVERIFIED'});
    expect(await admit(p,key1,.5,proof1)).toMatchObject({success:false,error:'FISCAL_RETURN_PAYLOAD_MISMATCH'});
    expect(await counters()).toEqual({revision:1,receipts:1,admissions:1});
    await toggle(true);
    const fresh2=await preview(p,key2,.25);expect(fresh2.source_fingerprint).not.toBe(proof1.source_fingerprint);
    const second=await admit(p,key2,.25,fresh2);
    expect(second).toMatchObject({success:true,replay:false,admitted:true,operation_id:key2,committed_revision:2});
    expect(second.journal_id).not.toBe(first.journal_id);expect(second.ledger_ids?.every(x=>!first.ledger_ids?.includes(x))).toBe(true);
    expect(await rawQty(rawAId)).toBe(500);expect(await counters()).toEqual({revision:2,receipts:2,admissions:2});
    await client.query('SAVEPOINT immutable_admission');try{
      await expect(q("UPDATE private.fiscal_standalone_return_admission SET source_fingerprint=$2 WHERE operation_id=$1",[key1,'e'.repeat(64)])).rejects.toThrow();
    }finally{await client.query('ROLLBACK TO SAVEPOINT immutable_admission');await client.query('RELEASE SAVEPOINT immutable_admission');}
    const key3=randomUUID(),proof3=await preview(p,key3,.25),mirrors=await returned(p),journals=await returnJournals(p);
    await client.query('SAVEPOINT failed_admission');try{
      await q(`CREATE FUNCTION private.qa_admission_insert_failure() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'QA_ADMISSION_INSERT_FAILURE'; END $f$;
        CREATE TRIGGER qa_admission_insert_failure BEFORE INSERT ON private.fiscal_standalone_return_admission FOR EACH ROW EXECUTE FUNCTION private.qa_admission_insert_failure();`);
      await expect(admit(p,key3,.25,proof3)).rejects.toThrow(/QA_ADMISSION_INSERT_FAILURE/);
    }finally{await client.query('ROLLBACK TO SAVEPOINT failed_admission');await client.query('RELEASE SAVEPOINT failed_admission');}
    expect(await returned(p)).toEqual(mirrors);expect(await returnJournals(p)).toEqual(journals);
    expect(await rawQty(rawAId)).toBe(500);expect(await counters()).toEqual({revision:2,receipts:2,admissions:2});
    expect(await originalJournal(p)).toEqual(origin);expect(await snapshot()).toEqual(oldSnapshot);
  });
});