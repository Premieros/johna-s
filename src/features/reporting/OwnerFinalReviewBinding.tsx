import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import type {FiscalFinalReviewBinding,FiscalFinalReviewPreview} from '@/api/domains/accounting';
import {useBranches} from '@/hooks/useBranches';
const digest=/^[0-9a-f]{32}$/;
export function OwnerFinalReviewBinding({branch,planReference,planDigest,ar,disabled}:{branch:string;planReference:string;planDigest:string;ar:boolean;disabled:boolean}){
 const l=(a:string,b:string)=>ar?a:b;const {branches}=useBranches();
 const [preview,setPreview]=useState<FiscalFinalReviewPreview|null>(null),[reviewed,setReviewed]=useState(false),[bound,setBound]=useState<FiscalFinalReviewBinding|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const ctrl=useRef<AbortController|null>(null),life=useRef(0),req=useRef<string|null>(null);
 useEffect(()=>()=>{life.current++;ctrl.current?.abort();},[]);
 function begin(){const n=++life.current;ctrl.current?.abort();const c=new AbortController();ctrl.current=c;setBusy(true);setError('');setBound(null);return {n,c};}
 async function load(){
  if(disabled||busy)return;const {n,c}=begin();setReviewed(false);req.current=null;
  try{
   const x=await accounting.getFiscalOwnerFinalReviewPreview({p_branch_id:branch,p_plan_id:planReference,p_plan_digest:planDigest},c.signal);
   if(n!==life.current)return;const p=x.data;
   if(p?.error==='FISCAL_FINAL_REVIEW_PROGRAM_CHANGED'||p?.error==='FISCAL_FINAL_REVIEW_SOURCE_CHANGED'){
    setPreview(null);setReviewed(false);req.current=null;setError(l('تغيّرت حركات النظام بعد المطابقة. أعد مطابقة الأرصدة المسجلة ثم راجع المصادر مرة أخرى.','System movements changed after matching. Match recorded balances again, then review the sources.'));return;
   }

   if(x.error||!p?.success||p.plan_reference!==planReference||p.plan_digest!==planDigest||!p.preview_digest||!digest.test(p.preview_digest)||p.review_only!==true||p.historically_certified!==false||p.operational_balance_changed!==false||p.ready!==false||p.period_sealed!==false||p.receipt_created!==false||typeof p.program_bundle_available!=='boolean'||typeof p.card_proposal_available!=='boolean'||typeof p.card_proposal_complete!=='boolean'||typeof p.can_bind_review!=='boolean'||
    (p.can_bind_review&&(!p.program_bundle_available||!p.card_proposal_complete||!p.program_bundle_reference||!p.card_candidate_reference||!p.program_bundle_digest||!digest.test(p.program_bundle_digest)||!p.card_choices_digest||!digest.test(p.card_choices_digest)||!Array.isArray(p.card_choices)||!p.coverage_digest||!digest.test(p.coverage_digest)||typeof p.coverage_count!=='number'||!Number.isSafeInteger(p.coverage_count)||p.coverage_count<0||typeof p.coverage_unresolved_count!=='number'||!Number.isSafeInteger(p.coverage_unresolved_count)||p.coverage_unresolved_count<0||p.coverage_unresolved_count>p.coverage_count))){
    setPreview(null);setError(l('تعذر تجهيز المراجعة الأخيرة أو تغيرت المصادر.','Final review could not be prepared or sources changed.'));return;
   }
   const source=p.recorded_source_status;
   if((p.can_bind_review&&!source)||(source&&(source.success!==true||source.source_financial_complete!==false||source.unit_opening_holdings_certified!==false||source.historical_physical_balances_verified!==false||source.external_documents_assessed!==false||source.writer_fence_proven!==false||source.owner_confirmation_available!==false||source.ready!==false||!digest.test(source.source_readiness_digest)||typeof source.recorded_source_proof_complete_candidate!=='boolean'||!Array.isArray(source.blockers)||![source.old_expected_days,source.old_consistent_days,source.event_count,source.recorded_effect_count,source.recorded_metadata_count,source.unresolved_event_count].every(x=>Number.isSafeInteger(x)&&x>=0)||source.old_consistent_days>source.old_expected_days||source.event_count!==source.recorded_effect_count+source.recorded_metadata_count+source.unresolved_event_count||source.recorded_source_proof_complete_candidate!==(source.blockers.length===0)))){setPreview(null);setError(l('تعذر ربط ضوابط المصادر المسجلة.','Recorded source safeguards could not be matched.'));return;}
   const offline=p.offline_drain_status;
   if((p.can_bind_review&&!offline)||(offline&&(offline.success!==true||offline.legacy_unknown_clients!==true||offline.offline_lease_enforced!==false||offline.local_queues_frozen!==false||offline.receipt_payload_verified!==false||offline.whole_branch_verified!==false||offline.ready!==false||!digest.test(offline.offline_drain_readiness_digest)||!Array.isArray(offline.blockers)||![offline.registered_device_count,offline.current_registered_device_count,offline.acknowledged_device_count,offline.local_clear_candidate_count].every(x=>Number.isSafeInteger(x)&&x>=0)||offline.acknowledged_device_count>offline.registered_device_count||offline.local_clear_candidate_count>offline.acknowledged_device_count))){setPreview(null);setError(l('تعذر ربط فحص الأجهزة.','Device review safeguards could not be matched.'));return;}
   setPreview(p);
  }catch{if(n===life.current)setError(l('تعذر تحميل مراجعة المالك.','Could not load the owner review.'));}
  finally{if(n===life.current)setBusy(false);}
 }
 async function bind(){
  if(disabled||busy||!preview?.can_bind_review||!preview.preview_digest||!reviewed)return;const {n,c}=begin();
  try{
   req.current??=crypto.randomUUID();const x=await accounting.bindFiscalOwnerFinalReview({p_branch_id:branch,p_plan_id:planReference,p_plan_digest:planDigest,p_preview_digest:preview.preview_digest,p_request_id:req.current,p_reviewed:true},c.signal);
   if(n!==life.current)return;const p=x.data;
   if(p?.error==='FISCAL_FINAL_REVIEW_PROGRAM_CHANGED'||p?.error==='FISCAL_FINAL_REVIEW_SOURCE_CHANGED'){
    setPreview(null);setReviewed(false);req.current=null;setError(l('تغيّرت حركات النظام بعد المطابقة. أعد مطابقة الأرصدة المسجلة ثم راجع المصادر مرة أخرى.','System movements changed after matching. Match recorded balances again, then review the sources.'));return;
   }

   if(x.error||!p?.success||p.preview_digest!==preview.preview_digest||p.bound_card_candidate!==preview.card_candidate_reference||p.bound_program_bundle!==preview.program_bundle_reference||typeof p.binding_reference!=='string'||p.coverage_digest!==preview.coverage_digest||p.coverage_count!==preview.coverage_count||p.coverage_unresolved_count!==preview.coverage_unresolved_count||!preview.recorded_source_status||p.recorded_source_readiness_digest!==preview.recorded_source_status.source_readiness_digest||p.recorded_source_complete_candidate!==preview.recorded_source_status.recorded_source_proof_complete_candidate||!preview.offline_drain_status||p.offline_drain_readiness_digest!==preview.offline_drain_status.offline_drain_readiness_digest||p.offline_drain_complete_candidate!==preview.offline_drain_status.whole_branch_verified||p.review_bound_only!==true||p.ready!==false||p.historically_certified!==false||p.operational_balance_changed!==false||p.period_sealed!==false||p.receipt_created!==false){
    setReviewed(false);setError(l('تغيرت المراجعة أو لم تكتمل الأدلة. أعد تحميلها.','The review changed or evidence is missing. Reload it.'));return;
   }
   setBound(p);
  }catch{if(n===life.current)setError(l('لم يتأكد حفظ الربط؛ أعد المحاولة بنفس المراجعة.','Review binding not confirmed; retry the same review.'));}
  finally{if(n===life.current)setBusy(false);}
 }
 return <section className="space-y-2 border-t border-ui-border pt-3" data-testid="owner-final-review-binding">
  <h4 className="font-bold">{l('ربط مراجعة المالك بالخطة','Bind owner review to the plan')}</h4>
  <button type="button" className="rounded border px-3 py-2" disabled={busy||disabled} onClick={()=>void load()}>{l('عرض المصادر والمستندات قبل الربط','Review sources and documents before binding')}</button>
  {error&&<p role="alert">{error}</p>}
  {preview&&<>
   {!preview.program_bundle_available&&<p>{l('مطابقة الأرصدة المسجلة من النظام مطلوبة أولاً.','Match recorded system balances first.')}</p>}
   {preview.program_bundle_available&&<p>{l('المطابقة المسجلة مرتبطة بهذه الخطة','Recorded balance review for this plan')}: {l('أرصدة الأطراف المطابقة','Matched parties')} {preview.program_summary?.reconciled_party_count??'—'} · {l('المخزون: الكميات / القيم','Stock: quantities / values')} {preview.program_summary?.stock_quantity_known_count??'—'} / {preview.program_summary?.stock_value_known_count??'—'}</p>}
   {preview.offline_drain_status&&<p data-testid="owner-final-offline-drain-status">{l('فحص الأجهزة المرتبط بالمراجعة','Device review bound to this review')}: {preview.offline_drain_status.acknowledged_device_count}/{preview.offline_drain_status.registered_device_count}. {l('تغطية كل الأجهزة غير مثبتة.','Complete device coverage remains unverified.')}</p>}
   {preview.recorded_source_status&&<section className="rounded border p-2" data-testid="owner-whole-recorded-source-status">
    <p className="font-bold">{l('حالة مطابقة المصادر المسجلة','Recorded source safeguards')}: {preview.recorded_source_status.recorded_source_proof_complete_candidate?l('المصادر المسجلة مطابقة؛ بقية الضوابط مطلوبة','Recorded sources matched; remaining safeguards required'):l('المصادر المسجلة غير مكتملة','Recorded sources incomplete')}</p>
    <p>{l('الإقفالات المحفوظة المطابقة','Matched saved closures')} {preview.recorded_source_status.old_consistent_days}/{preview.recorded_source_status.old_expected_days} · {l('الحركات المثبتة','Bound financial effects')} {preview.recorded_source_status.recorded_effect_count} · {l('البيانات المرجعية المثبتة','Bound reference metadata')} {preview.recorded_source_status.recorded_metadata_count} · {l('الحركات الناقصة','Unresolved events')} {preview.recorded_source_status.unresolved_event_count}</p>
    {preview.recorded_source_status.blockers.map(code=><p key={code}>{({OLD_SAVED_CLOSINGS_INCOMPLETE:l('إقفالات سابقة غير مكتملة','Prior saved closures incomplete'),ORIGINAL_EVENT_DATES_UNRESOLVED:l('تواريخ حركات غير مثبتة','Unproved movement dates'),JOURNAL_STOCK_EFFECTS_UNRESOLVED:l('حركات الحسابات والمخزون غير مكتملة','Journal and stock effects incomplete'),TREASURY_DRAWER_UNRESOLVED:l('حركات الخزينة غير مكتملة','Treasury movements incomplete'),RECORDED_PARTY_OBLIGATIONS_UNRESOLVED:l('مستحقات تحتاج مطابقة','Outstanding obligations need matching'),RECORDED_STOCK_CARRY_UNRESOLVED:l('أرصدة المخزون تحتاج مطابقة','Stock carry needs matching'),RECORDED_UNIT_HOLDINGS_UNRESOLVED:l('أرصدة وحدات الإنتاج تحتاج مطابقة مستقلة','Production-unit holdings need separate matching'),ACTIVE_SOURCE_EFFECTS_UNRESOLVED:l('حركات مسجلة تحتاج مصدرًا','Recorded movements need source proof')} as Record<string,string>)[code]??l('مصدر يحتاج استكمال','Source needs proof')}</p>)}
    <p>{l('هذه ضوابط داخل النظام ولا تتطلب إعادة إدخال الأرصدة. لا تزال حماية الحركات واعتماد المستندات الخارجية مطلوبين.','These are system safeguards, not a request to re-enter balances. Writer protection and external documents remain required.')}</p>
   </section>}
   {!preview.card_proposal_complete&&<p>{l('مستندات البطاقات غير المحصلة غير مكتملة. أدخل الأدلة الخارجية من شاشة مراجعة الإقفالات؛ لا تعِد إدخال المبيعات.','Unsettled card evidence is incomplete. Enter external documents in the saved-close review; do not re-enter sales.')}</p>}
   {preview.card_proposal_available&&<div className="space-y-1">
    <p>{l('مستندات البطاقات','Card evidence')}: {preview.card_documented_count??0}/{preview.card_expected_count??0}</p>
    {preview.card_choices?.map(c=><div key={c.key} className="rounded border p-2"><p className="font-bold">{c.branch_id?branches.find(b=>b.id===c.branch_id)?.name??l('الفرع','Branch'):l('المؤسسة بالكامل','Whole organization')} · {c.currency}</p>
     {c.mode==='statements'&&c.providers?.map((p,i)=><p key={i}>{p.provider_label}: {p.amount} · {p.document_date} · {p.reference}</p>)}
     {c.mode==='documented_none'&&<p>{l('لا مبالغ غير محصلة طبقًا للمستند','Documented none unsettled')}: {c.document_date} · {c.reference}</p>}
     {c.mode==='unavailable'&&<p>{l('المستند غير متاح','Document unavailable')}</p>}
    </div>)}
   </div>}
   {typeof preview.coverage_count==='number'&&typeof preview.coverage_unresolved_count==='number'&&<section className="rounded border p-2">
    <p className="font-bold">{l('تغطية النطاق من المصادر الأصلية والمستندات','Whole-scope original source coverage')}: {preview.coverage_count-preview.coverage_unresolved_count}/{preview.coverage_count} · {l('تحتاج إثباتًا','Need evidence')}: {preview.coverage_unresolved_count}</p>
    {preview.coverage_summary&&Object.entries(preview.coverage_summary).map(([kind,v])=><p key={kind}>{({treasury:l('الخزائن والبنوك','Treasury and banks'),customer:l('العملاء','Customers'),supplier:l('الموردون','Suppliers'),warehouse:l('المخازن','Warehouses'),settlement:l('تسويات الدفع','Settlement'),gl:l('الحسابات','Ledger'),open_work:l('العمل المفتوح','Open work'),unscoped_stock:l('نطاق الخامات','Raw scope'),unallocated:l('مصادر غير موزعة','Unallocated sources')} as Record<string,string>)[kind]??kind}: {v.covered}/{v.total}</p>)}
   </section>}
   {!!preview.open_work_boundaries?.length&&<section className="rounded border p-2">
    <p className="font-bold">{l('الأعمال المفتوحة بحسب بداية الفترة','Open work by period of origin')}</p>
    {preview.open_work_boundaries.map(x=><p key={x.branch_id}>{branches.find(b=>b.id===x.branch_id)?.name??l('الفرع','Branch')}: {x.available?l(`قديم ${x.old_origin_count} · جديد ${x.new_origin_count} · غير مثبت ${x.unresolved_count}`,`Prior ${x.old_origin_count} · New ${x.new_origin_count} · Unverified ${x.unresolved_count}`):l('حدود العمل غير متاحة','Work boundary unavailable')}</p>)}
    {preview.open_work_boundaries.map(x=>typeof x.event_count==='number'&&typeof x.recorded_effect_count==='number'&&typeof x.event_unresolved_count==='number'&&<p key={`events-${x.branch_id}`}>{branches.find(b=>b.id===x.branch_id)?.name??l('الفرع','Branch')}: {l(`حركات مسجلة مثبتة ${x.recorded_effect_count}/${x.event_count}${typeof x.recorded_metadata_count==='number'?` · بيانات مرجعية مثبتة ${x.recorded_metadata_count}`:''} · تحتاج استكمال ${x.event_unresolved_count}`,`Recorded effects bound ${x.recorded_effect_count}/${x.event_count}${typeof x.recorded_metadata_count==='number'?` · Recorded source metadata ${x.recorded_metadata_count}`:''} · Need proof ${x.event_unresolved_count}`)}</p>)}
    <p>{l('الأعمال الجديدة لا تُغلق تلقائيًا. تحقق المزامنة غير مكتمل.','New work is not automatically closed. Offline synchronization is not yet verified.')}</p>
   </section>}
   {preview.can_bind_review&&<label className="flex gap-2"><input type="checkbox" checked={reviewed} disabled={busy||disabled} onChange={e=>{setReviewed(e.target.checked);setBound(null);req.current=null;}}/>{l('راجعت هذه النسخة من المصادر والمستندات وأربطها بالخطة فقط؛ لا أعتمد إغلاقًا أو تعديلًا للرصيد.','I reviewed this exact version of sources and documents and bind it to the plan only; I do not approve a close or balance change.')}</label>}
   <button type="button" className="rounded border px-3 py-2" disabled={busy||disabled||!preview.can_bind_review||!reviewed} onClick={()=>void bind()}>{l('حفظ ربط المراجعة فقط','Save review binding only')}</button>
   {bound&&<p role="status">{l('تم ربط المراجعة؛ لم يُقفل الماضي أو يعتمد أي رصيد.','Review bound; no historical period or balance was approved.')}</p>}
   <p>{l('القفل النهائي غير متاح حتى اكتمال ضوابط المصادر والحركات.','Final close unavailable until all source and movement safeguards are complete.')}</p>
  </>}
 </section>;
}
