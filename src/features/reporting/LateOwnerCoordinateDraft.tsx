import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import type {FiscalLateCoordinateReview,FiscalLateCoordinateProposal,FiscalSavedOpeningImportPreview,FiscalSavedOpeningImportResult} from '@/api/domains/accounting';
import {useBranches} from '@/hooks/useBranches';
import {OwnerHoldingsEvidenceDraft} from './OwnerHoldingsEvidenceDraft';
import {proposedMinor} from './ProspectiveOpeningDraft';

type Row={mode:string;amount:string;reference:string};
const blank:Row={mode:'defer_unverified',amount:'',reference:''};
const fields=['treasury_accounts','gl_records','settlement_records','party_records','stock_records','open_work_records','scope_conflicts'] as const;
const preserveGroups={gl:'preserve_known',settlements:'preserve_known',parties:'preserve_known',stock:'preserve_known',open_work:'preserve_known'} as const;

export function LateOwnerCoordinateDraft({branch,archiveReference,sourceDigest,ar}:{branch:string;archiveReference:string;sourceDigest:string;ar:boolean}){
 const {branches}=useBranches();
 const [review,setReview]=useState<FiscalLateCoordinateReview|null>(null),[saved,setSaved]=useState<FiscalLateCoordinateProposal|null>(null);
 const [importPreview,setImportPreview]=useState<FiscalSavedOpeningImportPreview|null>(null),[imported,setImported]=useState<FiscalSavedOpeningImportResult|null>(null);
 const importIntent=useRef<string|null>(null);
 const [input,setInput]=useState<Record<string,Row>>({}),[preserve,setPreserve]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const generation=useRef(0),controller=useRef<AbortController|null>(null),captureIntent=useRef<string|null>(null),saveIntent=useRef<{id:string;payload:string}|null>(null);
 const label=(a:string,b:string)=>ar?a:b;
 useEffect(()=>{generation.current++;controller.current?.abort();captureIntent.current=null;saveIntent.current=null;setReview(null);setInput({});setSaved(null);setPreserve(false);setBusy(false);setError('');setImportPreview(null);setImported(null);importIntent.current=null;
 return()=>{generation.current++;controller.current?.abort();};},[branch,archiveReference,sourceDigest]);
 function start(){const token=++generation.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;setBusy(true);setError('');setSaved(null);return{token,abort};}
 function accept(p:FiscalLateCoordinateReview|null|undefined){
  if(!p?.success||p.available!==true||!p.review_reference||!p.manifest_digest||p.archive_reference!==archiveReference||p.archive_digest!==sourceDigest
   ||!p.opening_date||!p.observed_at||!Number.isFinite(Date.parse(p.observed_at))||p.observation_class!=='current_recorded_sources_after_cutoff'
   ||p.record_counts_not_balances!==true||p.historically_certified!==false||p.physical_holdings_assessed!==false||p.whole_holdings_assessed!==false||p.owner_confirmation_available!==false||p.ready!==false||p.receipt_created!==false
   ||!p.branch_summary?.[branch]||!Array.isArray(p.accounts)||new Set(p.accounts.map(a=>a.key)).size!==p.accounts.length
   ||Object.entries(p.branch_summary).some(([id,row])=>!branches.some(b=>b.id===id&&b.is_active)||!fields.every(f=>Number.isSafeInteger(row[f])&&row[f]>=0)||row.treasury_accounts!==p.accounts!.filter(a=>a.branch_id===id).length)
   ||p.accounts.some(a=>!/^[0-9a-f]{32}$/.test(a.key)||!p.branch_summary?.[a.branch_id]||a.physical_amount_known!==false||typeof a.scope_valid!=='boolean'||typeof a.reporting_zero_candidate_available!=='boolean'||(a.label!==null&&typeof a.label!=='string')||typeof a.type!=='string'||(a.reporting_zero_candidate_available&&(!a.scope_valid||a.type!=='cash'))))return false;
  const next:Record<string,Row>={};for(const a of p.accounts){const c=p.previous_choices?.accounts?.[a.key];next[a.key]=c?{mode:c.mode,amount:typeof c.amount==='number'?String(c.amount):'',reference:c.reference??c.reason??''}:{...blank};}
  setInput(next);setPreserve(Boolean(p.previous_proposal_digest));setReview(p);saveIntent.current=null;return true;
 }
 async function load(capture:boolean){
  if(busy)return;const {token,abort}=start();setReview(null);setInput({});setPreserve(false);setImportPreview(null);setImported(null);importIntent.current=null;
  try{
   const args={p_branch_id:branch,p_archive_id:archiveReference,p_source_digest:sourceDigest};
   if(capture&&!captureIntent.current)captureIntent.current=crypto.randomUUID();
   const r=capture?await accounting.captureFiscalLateCoordinateReview({...args,p_request_id:captureIntent.current!},abort.signal):await accounting.getFiscalLateCoordinateReview(args,abort.signal);
   if(token!==generation.current)return;
   if(r.error){setError('transport');return;}
   if(capture)captureIntent.current=null;
   if(r.data?.success===true&&r.data.available===false){setError('not_recorded');return;}
   if(!accept(r.data))setError(r.data?.error||'invalid');
  }catch{if(token===generation.current)setError('transport');}
  finally{if(token===generation.current)setBusy(false);}
 }
 function edit(key:string,patch:Partial<Row>){setImportPreview(null);importIntent.current=null;setSaved(null);setError('');setInput(old=>({...old,[key]:{...(old[key]??blank),...patch}}));}
 const canImport=!!review?.review_reference&&!!review?.manifest_digest&&!review.previous_proposal_digest&&!imported&&Object.values(input).every(x=>x.mode==='defer_unverified');
 function importSafe(p:FiscalSavedOpeningImportPreview|FiscalSavedOpeningImportResult|null|undefined){
  return p?.success===true&&p.review_reference===review?.review_reference&&p.manifest_digest===review?.manifest_digest&&p.owner_documents_verified===false&&p.historically_certified===false&&p.opening_applied===false&&p.receipt_created===false&&p.ready===false;
 }
 async function inspectSaved(){
  if(busy||!canImport||!review?.review_reference||!review.manifest_digest)return;
  const {token,abort}=start();setImportPreview(null);importIntent.current=null;
  try{
   const p=(await accounting.getFiscalOwnerSavedOpeningImportPreview({p_branch_id:branch,p_archive_id:archiveReference,p_source_digest:sourceDigest,p_review_id:review.review_reference,p_manifest_digest:review.manifest_digest},abort.signal)).data;
   if(token!==generation.current)return;
   if(!importSafe(p)||p?.import_only!==true||!p.candidate_reference||p.opening_date!==review.opening_date||!Number.isInteger(p.count)||p.count!<1||p.count!>50){setError(p?.error||'invalid');return;}
   setImportPreview(p);
  }catch{if(token===generation.current)setError('transport');}
  finally{if(token===generation.current)setBusy(false);}
 }
 async function importSaved(){
  if(busy||!canImport||!preserve||!review?.review_reference||!review.manifest_digest||!importPreview?.candidate_reference)return;
  const {token,abort}=start();const request=importIntent.current??crypto.randomUUID();importIntent.current=request;
  try{
   const response=await accounting.importFiscalOwnerSavedOpeningCandidates({p_branch_id:branch,p_archive_id:archiveReference,p_source_digest:sourceDigest,p_review_id:review.review_reference,p_manifest_digest:review.manifest_digest,p_candidate_id:importPreview.candidate_reference,p_request_id:request},abort.signal);
   if(token!==generation.current)return;const p=response.data;
   if(response.error||!importSafe(p)||p?.candidate_reference!==importPreview.candidate_reference||!p.import_reference||!p.proposal_digest||!p.scope_reference||!p.submission_digest||p.imported_count!==importPreview.count){setError(p?.error||'invalid');return;}
   setImported(p);setImportPreview(null);
   const reloaded=await accounting.getFiscalLateCoordinateReview({p_branch_id:branch,p_archive_id:archiveReference,p_source_digest:sourceDigest},abort.signal);
   if(token!==generation.current)return;
   if(reloaded.error||reloaded.data?.previous_proposal_digest!==p.proposal_digest||!accept(reloaded.data))setError('invalid');
  }catch{if(token===generation.current)setError('transport');}
  finally{if(token===generation.current)setBusy(false);}
 }
 async function submit(){
  if(busy||!preserve||!review?.accounts||!review.branch_summary||!review.review_reference||!review.manifest_digest||!review.opening_date)return;
  const accounts:Record<string,unknown>={},branchChoices:Record<string,unknown>={};
  for(const id of Object.keys(review.branch_summary))branchChoices[id]={...preserveGroups};
  for(const a of review.accounts){
   const c=input[a.key]??blank;
   if(c.mode==='defer_unverified')accounts[a.key]={mode:c.mode};
   else if(a.scope_valid&&c.mode==='carry_recorded')accounts[a.key]={mode:c.mode};
   else if(a.scope_valid&&['cash','bank'].includes(a.type)&&c.mode==='owner_document_candidate'){
    const minor=proposedMinor(c.amount),reference=c.reference.trim();
    if(minor===null||(a.type==='cash'&&minor<0)||reference.length<3||reference.length>512){setError('invalid');return;}
    accounts[a.key]={mode:c.mode,amount:minor/100,opening_date:review.opening_date,reference};
   }else if(a.reporting_zero_candidate_available&&c.mode==='default_zero_unverified'){
    const reason=c.reference.trim();if(reason.length<3||reason.length>512){setError('invalid');return;}
    accounts[a.key]={mode:c.mode,amount:0,reason};
   }else{setError('invalid');return;}
  }
  const choices={accounts,branches:branchChoices},payload=JSON.stringify(choices);
  const op=saveIntent.current?.payload===payload?saveIntent.current:{id:crypto.randomUUID(),payload};
  saveIntent.current=op;const {token,abort}=start();
  try{
   const result=await accounting.saveFiscalLateCoordinateProposal({p_branch_id:branch,p_archive_id:archiveReference,p_source_digest:sourceDigest,p_review_id:review.review_reference,p_manifest_digest:review.manifest_digest,p_request_id:op.id,p_choices:choices},abort.signal);
   if(token!==generation.current)return;const p=result.data;
   const counts=[p?.owner_document_candidates,p?.explicit_reporting_zero_candidates,p?.carry_recorded_candidates,p?.deferred_unknown];
   if(result.error||p?.success!==true||!counts.every(n=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0)||counts.reduce<number>((sum,n)=>sum+(n??0),0)!==review.accounts.length
    ||!p.proposal_digest||!p.submitted_at||p.opening_date!==review.opening_date||p.known_obligations_preserved!==true||p.ready!==false||p.historically_certified!==false||p.whole_holdings_assessed!==false||p.owner_confirmation_available!==false||p.opening_applied!==false||p.receipt_created!==false){setError(p?.error||'invalid');return;}
   setSaved(p);
  }catch{if(token===generation.current)setError('transport');}
  finally{if(token===generation.current)setBusy(false);}
 }
 const errorMessage=error==='FISCAL_LATE_COORDINATE_SOURCE_CHANGED'||error==='FISCAL_LATE_BRANCH_PROPOSAL_CHANGED'?label('تغيرت السجلات أو مسودة الافتتاح بعد الفحص. حدّث المراجعة قبل الحفظ.','The recorded sources or branch proposal changed. Refresh the review before saving.'):
 error==='FISCAL_LATE_COORDINATE_LIMIT'?label('تجاوزت السجلات حد الفحص الآمن. لم تُعتمد أي نتيجة جزئية.','The safe review limit was reached. No partial result was accepted.'):
 error==='not_recorded'?label('لا توجد مراجعة حسابات محفوظة. اضغط فحص الحسابات.','No saved account review. Select Inspect accounts.'):
 label('تعذر تأكيد نطاق أو مدخلات المراجعة. لم يُفتح أي رصيد.','The review scope or inputs could not be verified. No opening was applied.');
 return <section data-testid="late-owner-coordinate-draft" className="space-y-3 rounded border border-ui-border p-3">
  <div className="flex flex-wrap gap-2"><button type="button" disabled={busy} onClick={()=>void load(true)} className="rounded border px-3 py-2">{label('فحص الحسابات والالتزامات الحالية','Inspect current accounts and obligations')}</button>
  <button type="button" disabled={busy} onClick={()=>void load(false)} className="rounded border px-3 py-2">{label('عرض آخر مراجعة محفوظة','Read last saved account review')}</button></div>
  {error&&<p role="alert">{errorMessage}</p>}
  {review&&<>
   <p className="text-sm">{label('مراجعة سجلات حالية بعد تاريخ الإغلاق، وليست إثباتًا لرصيد ذلك التاريخ.','Review of currently recorded sources after the cutoff; not proof of the holdings at that date.')} <bdi>{review.opening_date}</bdi> · <bdi>{new Date(review.observed_at!).toLocaleString('en-GB',{timeZone:'Africa/Cairo'})}</bdi></p>
   <div className="overflow-x-auto"><table className="min-w-max w-full whitespace-nowrap text-sm"><thead><tr>{[
    label('الفرع','Branch'),label('الخزن','Treasury accounts'),label('الحسابات','GL records'),label('التسويات','Settlement records'),label('العملاء والموردون','Party records'),label('المخزون','Stock records'),label('عمليات مفتوحة','Open work'),label('تعارضات النطاق','Scope conflicts')].map(x=><th className="p-2 text-start" key={x}>{x}</th>)}</tr></thead><tbody>
   {Object.entries(review.branch_summary??{}).map(([id,row])=><tr key={id}><th className="p-2 text-start">{branches.find(b=>b.id===id)?.name??label('الفرع','Branch')}</th>{fields.map(f=><td key={f} className="p-2">{row[f]}</td>)}</tr>)}
   </tbody></table></div>
   {review.base_proposal_digest&&<p className="text-sm">{label('تفصّل هذه المراجعة اقتراح أرصدة الفرع السابق دون اعتماده؛ أي تغيير فيه يستلزم فحصًا جديدًا.','This review details the previous branch proposal without approving it; changing that proposal requires a fresh review.')}</p>}
   <p>{label('هذه أعداد السجلات وليست أرصدة أو مبالغ. المخزون والديون والتسويات والعمليات القائمة تظل محفوظة.','These are record counts, not balances or amounts. Existing stock, debts, settlements and open work remain preserved.')}</p>
   {canImport&&<div className="space-y-2 rounded border p-3" data-testid="saved-opening-candidate-import">
    <p>{label('استخدم المقترح الذي حفظته من شاشة مراجعة الفترة؛ لا تعِد كتابة المستندات.','Use your saved proposal from the period review; no document re-entry.')}</p>
    <button type="button" disabled={busy} onClick={()=>void inspectSaved()}>{label('قراءة المقترح المحفوظ','Inspect saved opening proposal')}</button>
    {importPreview&&<><p>{label('عدد قرارات المالك المحفوظة','Saved owner choices')}: {importPreview.count} · {importPreview.opening_date}</p>
     <button type="button" disabled={busy||!preserve} onClick={()=>void importSaved()}>{label('ربط المقترحات بالمراجعة دون اعتماد','Link saved proposals without approval')}</button></>}
   </div>}
   {imported&&<p role="status" data-testid="saved-opening-candidate-imported">{label('تم ربط المقترح ومستنداته دون إدخال مكرر أو اعتماد أو إغلاق.','Saved proposal and its evidence linked without re-entry, approval or sealing.')} · {imported.imported_count}</p>}
   <div className="overflow-x-auto"><table className="min-w-max w-full whitespace-nowrap text-sm"><tbody>{review.accounts?.map(a=>{
    const c=input[a.key]??blank,name=a.label??label('حساب غير مثبت النطاق','Account with unverified scope');
    return <tr key={a.key} data-testid="late-coordinate-account-row"><th scope="row" className="p-2 text-start">{name} · {branches.find(b=>b.id===a.branch_id)?.name??label('الفرع','Branch')}</th>
     <td><select aria-label={name+' '+label('قرار الحساب','account decision')} value={c.mode} disabled={busy} onChange={e=>edit(a.key,{mode:e.target.value,amount:'',reference:''})}>
      <option value="defer_unverified">{label('ترك غير المثبت','Leave unverified')}</option>
      {a.scope_valid&&<option value="carry_recorded">{label('الاحتفاظ بالمسجل دون تعديل','Preserve recorded amount unchanged')}</option>}
      {a.scope_valid&&['cash','bank'].includes(a.type)&&<option value="owner_document_candidate">{label('اقتراح رصيد بمستند','Propose documented opening')}</option>}
      {a.reporting_zero_candidate_available&&<option value="default_zero_unverified">{label('صفر تقريري جديد فقط','New reporting zero only')}</option>}
     </select></td>
     <td>{c.mode==='owner_document_candidate'&&<input aria-label={name+' '+label('المبلغ المقترح','proposed amount')} inputMode="decimal" disabled={busy} value={c.amount} onChange={e=>edit(a.key,{amount:e.target.value})}/>}</td>
     <td>{['owner_document_candidate','default_zero_unverified'].includes(c.mode)&&<input aria-label={name+' '+label('مرجع المستند أو السبب','document reference or reason')} disabled={busy} maxLength={512} value={c.reference} onChange={e=>edit(a.key,{reference:e.target.value})}/>}</td>
    </tr>;})}</tbody></table></div>
   <label className="flex items-center gap-2"><input type="checkbox" disabled={busy} checked={preserve} onChange={e=>{setPreserve(e.target.checked);setSaved(null);}}/>{label('الاحتفاظ بكل المديونيات والمخزون والتسويات والحركات القائمة دون تعديل','Preserve all recorded debts, stock, settlements and open work unchanged')}</label>
   <button type="button" disabled={busy||!preserve} onClick={()=>void submit()} className="rounded border px-3 py-2">{label('حفظ مراجعة الحسابات فقط','Save account review only')}</button>
   {saved&&<p role="status" data-testid="late-coordinate-proposal-saved">{label('حُفظت المراجعة فقط. لم يُعتمد افتتاح أو يُغلق النظام.','Account review saved only. No opening was approved and no period was sealed.')}</p>}
   {review.review_reference&&review.manifest_digest&&<OwnerHoldingsEvidenceDraft key={review.review_reference+':'+(imported?.import_reference??'manual')} branch={branch} sourceClass="late_coordinate_review" reviewReference={review.review_reference} sourceDigest={review.manifest_digest} ar={ar}/>} 
  </>}
 </section>;
}
