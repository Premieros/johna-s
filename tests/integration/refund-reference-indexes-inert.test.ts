/** Owned synthetic history only. No production index or database access. */
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import type pg from 'pg';
import {getDbUrl,openDb} from './db';
import {seedRlsFixture,type RlsIds} from './rls';
const originalUrl=getDbUrl();
let enabled=false;
try{enabled=process.env.GITHUB_ACTIONS==='true'&&process.env.CI==='true'&&['localhost','127.0.0.1','[::1]'].includes(new URL(originalUrl).hostname);}catch{/* disposable CI only */}
type Plan=Record<string,unknown> & {Plans?:Plan[]};
type Explain={'QUERY PLAN':{Plan:Plan}[]};
describe.skipIf(!enabled)('exact split refund reference partial-index disposable performance proof',()=>{
 let control:pg.Client,client:pg.Client,ids:RlsIds;let created=false;
 const database='qa_refund_indexes_'+randomUUID().replace(/-/g,'');
 const target=randomUUID(),targetReference='QA-INDEX-'+randomUUID();
 const shiftIndex='qa_refund_shift_reference_idx',journalIndex='qa_refund_journal_reference_idx';
 const rows=40000;
 const q=async<T=Record<string,unknown>>(sql:string,args:unknown[]=[]) => (await client.query<T & pg.QueryResultRow>(sql,args)).rows;
 async function explain(sql:string,args:unknown[]=[]){return (await q<Explain>('EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) '+sql,args))[0]['QUERY PLAN'][0].Plan;}
 const readBlocks=(p:Plan)=>Number(p['Shared Hit Blocks']??0)+Number(p['Shared Read Blocks']??0);
 const wal=(p:Plan)=>({records:Number(p['WAL Records']??0),bytes:Number(p['WAL Bytes']??0),blocks:readBlocks(p)});
 const indexes=(p:Plan):string[]=>[...(typeof p['Index Name']==='string'?[p['Index Name']]:[]),...(p.Plans??[]).flatMap(indexes)];
 async function writeProof(table:'shift_operations'|'journal_entries',kind:'sale'|'refund'){
  await client.query('BEGIN');
  try{
   const p=table==='shift_operations'
    ?await explain("INSERT INTO public.shift_operations(shift_id,operation_type,amount,payment_method,reference_type,reference_id,created_by) SELECT $1,$2,1,'cash',$2,gen_random_uuid(),$3 FROM generate_series(1,256)",[ids.shiftA,kind,ids.users.cashier])
    :await explain("INSERT INTO public.journal_entries(entry_number,branch_id,entry_date,reference_type,reference_id,reference_number,created_by) SELECT 'QA-WRITE-'||gen_random_uuid()::text,$1,CURRENT_DATE,$2,NULL,'QA-WRITE-'||gen_random_uuid()::text,$3 FROM generate_series(1,256)",[ids.branchA,kind,ids.users.cashier]);
   return wal(p);
  }finally{await client.query('ROLLBACK');}
 }
 beforeAll(async()=>{
  if(!/^qa_refund_indexes_[a-f0-9]{32}$/.test(database))throw Error('Invalid disposable database name');
  control=openDb(originalUrl);await control.connect();await control.query('CREATE DATABASE "'+database+'"');created=true;
  const url=new URL(originalUrl);url.pathname='/'+database;const dbUrl=url.toString();
  const migrate=(args:string[])=>execFileSync(process.execPath,['scripts/db/apply-migration.js',...args],{env:{...process.env,SUPABASE_DB_URL:dbUrl},encoding:'utf8',maxBuffer:20*1024*1024});
  migrate(['--file','supabase/ci/stub_auth.sql']);migrate(['--dir','supabase/migrations']);
  for(const path of ['supabase/ci/disable_subscription_guard.sql','supabase/ci/seed_raw_material_branch.sql','supabase/ci/permission_first_role_fixture.sql'])migrate(['--file',path]);
  client=openDb(dbUrl);await client.connect();await client.query('BEGIN');ids=await seedRlsFixture(client);
  await client.query(`INSERT INTO public.shift_operations(shift_id,operation_type,amount,payment_method,reference_type,reference_id,created_by)
   SELECT CASE WHEN g%2=0 THEN $1::uuid ELSE $2::uuid END,
    CASE WHEN g%10=0 THEN 'refund' ELSE 'sale' END,1,'cash',
    CASE WHEN g%10=0 THEN 'refund' ELSE 'sale' END,gen_random_uuid(),$3::uuid
   FROM generate_series(1,$4::int) g`,[ids.shiftA,ids.shiftB,ids.users.cashier,rows]);
  await client.query(`INSERT INTO public.journal_entries(entry_number,branch_id,entry_date,reference_type,reference_id,reference_number,created_by)
   SELECT 'QA-HISTORY-'||g,CASE WHEN g%2=0 THEN $1::uuid ELSE $2::uuid END,CURRENT_DATE-(g%365),
    CASE WHEN g%10=0 THEN 'refund' ELSE 'sale' END,NULL,'QA-REF-'||g,$3::uuid
   FROM generate_series(1,$4::int) g`,[ids.branchA,ids.branchB,ids.users.cashier,rows]);
  await client.query('COMMIT');
 },180000);
 afterAll(async()=>{
  if(client){await client.query('ROLLBACK').catch(()=>{});await client.end().catch(()=>{});}
  if(control){if(created)await control.query('DROP DATABASE "'+database+'" WITH (FORCE)');await control.end();}
 },30000);
 it('both exact pre/post identity queries use narrow partial indexes and preserve nonunique legitimate event identities',async()=>{
  const shiftSql="SELECT COALESCE(array_agg(op.id ORDER BY op.id),'{}'::uuid[]) ids FROM public.shift_operations op WHERE op.operation_type='refund' AND op.reference_type='refund' AND op.reference_id=$1";
  const journalSql="SELECT COALESCE(array_agg(j.id ORDER BY j.id),'{}'::uuid[]) ids FROM public.journal_entries j WHERE j.branch_id=$1 AND j.reference_type='refund' AND j.reference_number=$2";
  async function addTarget(){
   await q("INSERT INTO public.shift_operations(shift_id,operation_type,amount,payment_method,reference_type,reference_id,created_by) VALUES($1,'refund',5,'cash','refund',$2,$3)",[ids.shiftA,target,ids.users.cashier]);
   await q("INSERT INTO public.journal_entries(entry_number,branch_id,entry_date,reference_type,reference_id,reference_number,created_by) VALUES($1,$2,CURRENT_DATE,'refund',NULL,$3,$4)",['QA-TARGET-'+randomUUID(),ids.branchA,targetReference,ids.users.cashier]);
  }
  for(let i=0;i<4;i++)await addTarget();
  const priorShift=(await q<{ids:string[]}>(shiftSql,[target]))[0].ids,priorJournal=(await q<{ids:string[]}>(journalSql,[ids.branchA,targetReference]))[0].ids;
  expect(priorShift).toHaveLength(4);expect(priorJournal).toHaveLength(4);
  await addTarget();
  const shiftAfter=shiftSql+' AND NOT(op.id=ANY($2::uuid[]))',journalAfter=journalSql+' AND NOT(j.id=ANY($3::uuid[]))';
  const newShift=(await q<{ids:string[]}>(shiftAfter,[target,priorShift]))[0].ids,newJournal=(await q<{ids:string[]}>(journalAfter,[ids.branchA,targetReference,priorJournal]))[0].ids;
  expect(newShift).toHaveLength(1);expect(newJournal).toHaveLength(1);
  await q('ANALYZE public.shift_operations; ANALYZE public.journal_entries');
  const queries=[{sql:shiftSql,args:[target],index:shiftIndex},{sql:shiftAfter,args:[target,priorShift],index:shiftIndex},{sql:journalSql,args:[ids.branchA,targetReference],index:journalIndex},{sql:journalAfter,args:[ids.branchA,targetReference,priorJournal],index:journalIndex}];
  const baseline=await Promise.all(queries.map(async x=>explain(x.sql,x.args)));
  const writeBefore={shiftSale:await writeProof('shift_operations','sale'),shiftRefund:await writeProof('shift_operations','refund'),journalSale:await writeProof('journal_entries','sale'),journalRefund:await writeProof('journal_entries','refund')};
  await q(readFileSync(new URL('../../scripts/candidates/refund-reference-indexes-INERT_NOT_FOR_PRODUCTION.sql',import.meta.url),'utf8'));
  await q('ANALYZE public.shift_operations; ANALYZE public.journal_entries');
  const indexed=await Promise.all(queries.map(async x=>explain(x.sql,x.args)));
  const metrics=queries.map((x,i)=>({index:x.index,beforeBlocks:readBlocks(baseline[i]),afterBlocks:readBlocks(indexed[i]),beforePlan:indexes(baseline[i]),afterPlan:indexes(indexed[i])}));
  for(const m of metrics){expect(m.afterPlan).toContain(m.index);expect(m.afterBlocks).toBeLessThan(m.beforeBlocks/4);}
  expect((await q<{ids:string[]}>(shiftAfter,[target,priorShift]))[0].ids).toEqual(newShift);
  expect((await q<{ids:string[]}>(journalAfter,[ids.branchA,targetReference,priorJournal]))[0].ids).toEqual(newJournal);
  const metadata=await q<{name:string;unique:boolean;definition:string;predicate:string;bytes:number;table_bytes:number;entries:number}>(`SELECT c.relname name,i.indisunique "unique",pg_get_indexdef(c.oid) definition,
   pg_get_expr(i.indpred,i.indrelid) predicate,pg_relation_size(c.oid)::float8 bytes,pg_relation_size(i.indrelid)::float8 table_bytes,c.reltuples::float8 entries
   FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname=ANY($1::text[]) ORDER BY c.relname`,[[shiftIndex,journalIndex]]);
  expect(metadata).toHaveLength(2);
  for(const m of metadata){expect(m.unique).toBe(false);expect(m.predicate).toContain('refund');expect(m.bytes).toBeLessThan(m.table_bytes/2);expect(m.entries).toBeGreaterThan(0);expect(m.entries).toBeLessThan(rows/4);}
  expect(metadata.find(x=>x.name===shiftIndex)?.definition).toContain('(reference_id, id)');
  expect(metadata.find(x=>x.name===journalIndex)?.definition).toContain('(branch_id, reference_number, id)');
  const writeAfter={shiftSale:await writeProof('shift_operations','sale'),shiftRefund:await writeProof('shift_operations','refund'),journalSale:await writeProof('journal_entries','sale'),journalRefund:await writeProof('journal_entries','refund')};
  // Structural cap: one extra partial btree write only on eligible refund
  // rows. Synthetic WAL varies with page splits/checkpoints; use conservative
  // records/bytes guard, not timing promises or production estimates.
  for(const key of Object.keys(writeBefore) as (keyof typeof writeBefore)[]){
   expect(writeBefore[key].records).toBeGreaterThan(0);expect(writeAfter[key].records).toBeLessThan(writeBefore[key].records*3+128);
   expect(writeAfter[key].bytes).toBeLessThan(writeBefore[key].bytes*8+1024*1024);
  }
  console.info('QA_REFUND_REFERENCE_INDEXES',JSON.stringify({rowsPerTable:rows,metrics,metadata,writeBefore,writeAfter,exactIdsUnchanged:true}));
 },30000);
});
