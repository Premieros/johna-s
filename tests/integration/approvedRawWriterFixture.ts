import { readFileSync } from 'node:fs';
import type pg from 'pg';


// The fiscal transfer binding is a later inert layer. Historical raw release
// fingerprints and inverse rehearsals still prove the exact pre-layer body.
// Remove/reapply only the four exact 056600 markers, never accept a new hash.
const transferFiscalMarkers = [
 [`v_transfer record;`,`v_transfer record;\n  v_fiscal_product_transfer_context jsonb;`],
 [`SELECT wt.* INTO v_transfer\n  FROM public.warehouse_transfers wt`,`v_fiscal_product_transfer_context:=private.fiscal_product_transfer_enter(p_transfer_id);\n  SELECT wt.* INTO v_transfer\n  FROM public.warehouse_transfers wt`],
 [`IF v_transfer.status <> 'pending' THEN RETURN jsonb_build_object('success', false, 'error', 'INVALID_STATUS', 'status', v_transfer.status); END IF;`,`IF v_transfer.status <> 'pending' THEN RETURN jsonb_build_object('success', false, 'error', 'INVALID_STATUS', 'status', v_transfer.status); END IF;\n  v_fiscal_product_transfer_context:=private.fiscal_product_transfer_validate(p_transfer_id,v_fiscal_product_transfer_context);`],
 [`RETURN jsonb_build_object('success', true, 'transfer_id', p_transfer_id`,`PERFORM private.fiscal_product_transfer_touch(p_transfer_id,v_fiscal_product_transfer_context);\n  RETURN jsonb_build_object('success', true, 'transfer_id', p_transfer_id`],
] as const;
function exactReplace(source:string,old:string,next:string):string {
  if(source.split(old).length!==2)throw new Error('FISCAL_TRANSFER_REHEARSAL_BINDING_DRIFT');
  return source.replace(old,next);
}
export function applyFiscalTransferApprovalBinding(definition:string):string {
  if (definition.includes('v_fiscal_product_transfer_context')) throw new Error('FISCAL_TRANSFER_REHEARSAL_DOUBLE_BINDING');
  return transferFiscalMarkers.reduce((source,[old,next])=>exactReplace(source,old,next),definition);
}
export function peelFiscalTransferApprovalBinding(definition:string):{definition:string;present:boolean} {
  const present=definition.includes('v_fiscal_product_transfer_context');
  if(!present)return {definition,present};
  const original=[...transferFiscalMarkers].reverse().reduce((source,[old,next])=>exactReplace(source,next,old),definition);
  if(applyFiscalTransferApprovalBinding(original)!==definition)throw new Error('FISCAL_TRANSFER_REHEARSAL_ROUNDTRIP_DRIFT');
  return {definition:original,present};
}

/** Installs only inside the caller's existing owned/local rollback transaction. */
export async function installApprovedRawWriterFixture(db: pg.Client, url: string): Promise<void> {
  if (!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname)) {
    throw new Error('APPROVED_RAW_FIXTURE_REQUIRES_OWNED_LOCALHOST');
  }
  const installed=(await db.query("SELECT to_regprocedure('private.finalize_raw_last_price_branch(uuid)') IS NOT NULL installed")).rows[0].installed;
  if (installed) {
    const expected=JSON.parse(readFileSync('tests/fixtures/raw-last-price-operational-bindings.json','utf8')) as Record<string,string>;
    for (const [signature,fingerprint] of Object.entries(expected)) {
      const row=(await db.query('SELECT pg_get_functiondef(p.oid) definition,p.prosecdef,p.proowner,p.proacl,p.proconfig FROM pg_proc p WHERE p.oid=$1::regprocedure',[signature])).rows[0];
      let definition=row.definition as string;
      if(signature==='approve_warehouse_transfer(uuid)'){
        const peeled=peelFiscalTransferApprovalBinding(definition);
        if(peeled.present){
          // Native historical writer SECURITY DEFINER/search path/EXECUTE ACL
          // must still match the existing exposed contract; no grants applied.
          const acl=(await db.query("SELECT has_function_privilege('anon',$1::regprocedure,'EXECUTE') AS anon,has_function_privilege('authenticated',$1::regprocedure,'EXECUTE') AS authenticated,has_function_privilege('service_role',$1::regprocedure,'EXECUTE') AS service_role",[signature])).rows[0];
          if(row.prosecdef!==true||JSON.stringify(row.proconfig)!==JSON.stringify(['search_path=public, pg_temp'])||acl.anon||!acl.authenticated||!acl.service_role)throw new Error('FISCAL_TRANSFER_REHEARSAL_ACL_DRIFT');
          definition=peeled.definition;
        }
      }
      if(signature==='create_warehouse_transfer(uuid,uuid,uuid,jsonb,text,text)'&&definition.includes('private.fiscal_refuse_unbound_transfer_request(')){
        const marker='  PERFORM private.fiscal_refuse_unbound_transfer_request(p_branch_id,v_to_branch_id);\n\n';
        const original=exactReplace(definition,marker,'');
        const insertion='  -- Resolve every line before creating a header, so invalid input cannot leave partial transfers.';
        if(exactReplace(original,insertion,marker+insertion)!==definition)throw new Error('FISCAL_TRANSFER_REQUEST_REHEARSAL_ROUNDTRIP_DRIFT');
        const source=(await db.query("SELECT private.fiscal_transfer_request_source_current() ok,pg_get_functiondef('private.fiscal_transfer_request_leaf(uuid,uuid,uuid,jsonb,text,text)'::regprocedure) leaf")).rows[0];
        const acl=(await db.query("SELECT has_function_privilege('anon',$1::regprocedure,'EXECUTE') anon,has_function_privilege('authenticated',$1::regprocedure,'EXECUTE') authenticated,has_function_privilege('service_role',$1::regprocedure,'EXECUTE') service_role",[signature])).rows[0];
        if(source.ok!==true||original!==source.leaf.replace('CREATE OR REPLACE FUNCTION private.fiscal_transfer_request_leaf(','CREATE OR REPLACE FUNCTION public.create_warehouse_transfer(')
         ||row.prosecdef!==true||JSON.stringify(row.proconfig)!==JSON.stringify(['search_path=public, pg_temp'])||acl.anon||!acl.authenticated||!acl.service_role)
         throw new Error('FISCAL_TRANSFER_REQUEST_REHEARSAL_ACL_OR_SOURCE_DRIFT');
        definition=original;
      }
      if(signature==='get_current_raw_material_valuation(uuid)'&&definition.includes("public.fiscal_legacy_report_scope_guard(p_branch_id,'operational')")){
        // A later exact receipt reader fence must not alter historical release
        // fingerprints. Strip one post-authorization marker and prove exact
        // round-trip before checking the original immutable source digest.
        const marker="\n  PERFORM public.fiscal_legacy_report_scope_guard(p_branch_id,'operational');";
        const anchor="RAISE EXCEPTION 'BRANCH_ACCESS_DENIED';\n  END IF;";
        const original=exactReplace(definition,anchor+marker,anchor);
        if(exactReplace(original,anchor,anchor+marker)!==definition)throw new Error('FISCAL_RAW_VALUATION_REHEARSAL_ROUNDTRIP_DRIFT');
        const acl=(await db.query("SELECT has_function_privilege('anon',$1::regprocedure,'EXECUTE') anon,has_function_privilege('authenticated',$1::regprocedure,'EXECUTE') authenticated,has_function_privilege('service_role',$1::regprocedure,'EXECUTE') service_role",[signature])).rows[0];
        if(row.prosecdef!==true||JSON.stringify(row.proconfig)!==JSON.stringify(['search_path=public, pg_temp'])||acl.anon||!acl.authenticated||!acl.service_role)throw new Error('FISCAL_RAW_VALUATION_REHEARSAL_ACL_DRIFT');
        definition=original;
      }
      const actual=(await db.query('SELECT md5($1::text) fingerprint',[definition])).rows[0].fingerprint;
      if (actual!==fingerprint) throw new Error('APPROVED_RAW_RELEASE_BINDING_DRIFT '+signature);
    }
    return;
  }
  // SAVEPOINT fails outside an explicit transaction, before any schema changes.
  await db.query('SAVEPOINT approved_raw_fixture_guard');
  await db.query('RELEASE SAVEPOINT approved_raw_fixture_guard');
  for (const path of [
    'scripts/db/candidates/approved_raw_cost_engine_minimal_storage_20261031.sql',
    'scripts/db/candidates/raw_last_price_shared_resolver_20261104.sql',
    'scripts/db/candidates/approved_raw_cost_engine_v2_helpers_20261031.sql',
    'scripts/db/candidates/approved_raw_cost_v2_coordinate_gate_20261031.sql',
    'scripts/db/candidates/raw_last_price_kitchen_snapshot_20261104.sql',
    'scripts/db/candidates/raw_last_price_retire_legacy_tools_20261104.sql',
    'scripts/db/candidates/raw_last_price_new_branch_defaults_20261104.sql',
    'scripts/db/candidates/raw_last_price_backend_compatibility_20261104.sql',
    'scripts/db/candidates/raw_last_price_transfer_context_20261104.sql',
  ]) {
    await db.query(readFileSync(path,'utf8').replace(/^BEGIN;$/m,'').replace(/^COMMIT;$/m,''));
  }
}

export async function activateApprovedRawFixture(db: pg.Client, branch: string, warehouse: string, raw: string): Promise<void> {
  await db.query(`INSERT INTO private.raw_cost_v2_activated_coordinates(branch_id,warehouse_id,raw_material_id,activation_note)
    VALUES($1,$2,$3,'owned rollback-only lifecycle fixture') ON CONFLICT DO NOTHING`, [branch,warehouse,raw]);
}

/** Only empty/owned fixture branches: exercises newly created fallback raws. */
export async function activateApprovedBranchFixture(db: pg.Client, branch: string): Promise<void> {
  await db.query(`INSERT INTO private.raw_cost_v2_activated_coordinates(branch_id,activation_note)
    VALUES($1,'owned empty branch fixture only') ON CONFLICT DO NOTHING`,[branch]);
}
