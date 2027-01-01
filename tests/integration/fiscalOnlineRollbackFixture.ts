// Test-only inverse/replay of exact draft wrapper additions. Existing historical
// source checks remain unchanged. Use only inside an owned localhost transaction.
import {readFileSync} from 'node:fs';
import type pg from 'pg';
import {getDbUrl} from './db';
const signatures=[['process_sale','534fa7ce965063ba2960e651d443f37a','normal'],['process_sale_idempotent','0b640f2cf4ac7810066ac5c6a15b5e27','normal'],['process_sale_split','883d3067098f136c3732540ac36b74c9','split'],['process_sale_split_idempotent','741385320e4c7c8c733d80d7347b0000','split']] as const;
function local(){const url=getDbUrl();if(!url||!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname))throw new Error('FISCAL_ROLLBACK_FIXTURE_LOCAL_ONLY');}
function once(body:string,old:string,replacement=''){if(body.split(old).length!==2)throw new Error('FISCAL_ONLINE_FIXTURE_MARKER_DRIFT');return body.replace(old,replacement);}
const serialize="BEGIN PERFORM private.fiscal_online_sale_serialize(p_branch_id); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error',SQLERRM); END;\n";
export async function peelOnlineFixture(db:pg.Client){local();
 for(const [name,digest,kind] of signatures){
  const r=await db.query<{definition:string;digest:string}>("SELECT pg_get_functiondef(p.oid) definition,md5(p.prosrc) digest FROM pg_proc p WHERE pronamespace='public'::regnamespace AND proname=$1",[name]);
  if(r.rows.length!==1||r.rows[0].digest!==digest)throw new Error(`FISCAL_ONLINE_FIXTURE_SOURCE_DRIFT: ${name}`);
  let d=r.rows[0].definition;
  if(name.endsWith('_idempotent')){
   d=once(d,`  v_result:=private.fiscal_online_sale_early_replay(p_branch_id,v_key,v_request_hash,'${kind}'); IF v_result IS NOT NULL THEN RETURN v_result; END IF;\n  ${serialize}`);
   d=once(d,`  BEGIN PERFORM private.fiscal_online_sale_enter(p_branch_id,p_shift_id,p_order_id,p_invoice_number,v_key,v_request_hash,'${kind}'); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error',SQLERRM); END;\n`);
   d=once(d,'  PERFORM private.fiscal_online_sale_finish(p_branch_id,p_invoice_number,v_result);\n');
  }else{
   d=once(d,serialize);
   d=once(d,`\n  BEGIN PERFORM private.fiscal_online_sale_leaf(p_branch_id,p_shift_id,p_order_id,p_invoice_number,'${kind}'); EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('success',false,'error',SQLERRM); END;`);
  }
  await db.query(d);
 }
}
export async function replayOnlineFixture(db:pg.Client){local();
 const guard=readFileSync('supabase/migrations/20270101032100_fiscal_online_sale_original_workday_inert.sql','utf8').match(/DO \$guards\$[\s\S]*?END \$guards\$;/)?.[0];
 const finish=readFileSync('supabase/migrations/20270101032200_fiscal_online_sale_receipt_movement_inert.sql','utf8').match(/DO \$finish\$[\s\S]*?END \$finish\$;/)?.[0];
 if(!guard||!finish)throw new Error('FISCAL_ONLINE_FIXTURE_FORWARD_UNKNOWN');await db.query(guard);await db.query(finish);
 for(const [name,digest] of signatures){const r=await db.query<{digest:string}>("SELECT md5(prosrc) digest FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname=$1",[name]);if(r.rows.length!==1||r.rows[0].digest!==digest)throw new Error(`FISCAL_ONLINE_FIXTURE_REPLAY_DRIFT: ${name}`);}
}
