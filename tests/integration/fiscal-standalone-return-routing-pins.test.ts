/** Clean replay metadata pins for inactive trusted return routing; no source data. */
import {describe,expect,it} from 'vitest';
import {getDbUrl,openDb} from './db';
const url=getDbUrl(),local=!!url&&['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname);
const signatures=[
 'public.process_purchase_return(uuid,jsonb,text)',
 'private.fiscal_standalone_return_leaf(uuid,jsonb,text)',
 'public.update_purchase_invoice(uuid,uuid,uuid,numeric,numeric,numeric,numeric,numeric,text,text,jsonb)',
 'private.fiscal_execute_standalone_return(uuid,uuid,jsonb,text)',
 'private.fiscal_purchase_correction_enter(uuid)',
 'private.fiscal_purchase_correction_validate(uuid,uuid,text,timestamptz,date,jsonb)',
 'private.fiscal_purchase_correction_touch(uuid,uuid,uuid,jsonb)',
 'public._post_journal_entry(uuid,text,uuid,text,text,jsonb)'
];
describe.skipIf(!local)('post-transform trusted return route source pins',()=>{
 it('verifies deterministic post-transform definitions and pinned private leaf ACL in isolated schema',async()=>{
  const db=openDb(url!);await db.connect();
  try{
   const result=await db.query<{signature:string;definition_hash:string;body_hash:string;acl:unknown;security_definer:boolean;settings:unknown}>(`SELECT x.signature,md5(pg_get_functiondef(p.oid)) definition_hash,md5(p.prosrc) body_hash,
     (SELECT jsonb_agg(a::text ORDER BY a::text) FROM unnest(COALESCE(p.proacl,acldefault('f',p.proowner))) a) acl,
     p.prosecdef security_definer,p.proconfig settings
     FROM unnest($1::text[]) AS x(signature) JOIN pg_proc p ON p.oid=x.signature::regprocedure ORDER BY x.signature`,[signatures]);
   expect(result.rows).toHaveLength(signatures.length);
   const leaf=result.rows.find(x=>x.signature.startsWith('private.fiscal_standalone_return_leaf'))!;
   const publicLeaf=result.rows.find(x=>x.signature.startsWith('public.process_purchase_return'))!;
   expect(leaf.body_hash).toBe('4efd2bf4885474ec3cb05da76108d750');
   expect(leaf.definition_hash).toBe('0b17abba231d69be106b6c255c189565');
   expect(leaf.body_hash).not.toBe(publicLeaf.body_hash);
   expect(publicLeaf.acl).toEqual(['authenticated=X/postgres','postgres=X/postgres','service_role=X/postgres']);
   expect((await db.query('SELECT private.fiscal_standalone_return_route_source_current() ok')).rows[0]).toEqual({ok:true});
   for(const row of result.rows){expect(row.definition_hash).toMatch(/^[0-9a-f]{32}$/);expect(row.body_hash).toMatch(/^[0-9a-f]{32}$/);}
   process.stdout.write('QA_RETURN_ROUTING_POST_PINS '+JSON.stringify(result.rows)+'\n');
  }finally{await db.end();}
 });
});