import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import {useBranches} from '@/hooks/useBranches';
import {proposedMinor} from './ProspectiveOpeningDraft';
import {OwnerHoldingsEvidenceDraft} from './OwnerHoldingsEvidenceDraft';
import {LateOwnerOpeningDraft} from './LateOwnerOpeningDraft';

type Plan=NonNullable<Awaited<ReturnType<typeof accounting.previewFiscalOwnerPeriodOpening>>['data']>;
type LateArchive=NonNullable<Awaited<ReturnType<typeof accounting.prepareFiscalLateObservedArchive>>['data']>;
type SourceProgress=NonNullable<Awaited<ReturnType<typeof accounting.advanceFiscalOwnerPeriodSourcePlan>>['data']>;
type SavedReview=NonNullable<Awaited<ReturnType<typeof accounting.saveFiscalOwnerPeriodReview>>['data']>;
type Capture=NonNullable<Awaited<ReturnType<typeof accounting.prepareFiscalPeriodCapture>>['data']>;
type Choice={mode:'carry_known'|'owner_adjusted'|'default_zero_unverified'|'owner_cash_count_candidate'|'owner_external_statement_candidate';reason:string;amount?:number;opening_date?:string};
const categories=[
 ['cash','نقدي','Cash'],['bank','بنك','Bank'],['card','فيزا','Card'],
 ['employee_receivable','مديونيات الموظفين','Employee receivables'],
 ['supplier_payable','مديونيات الموردين','Supplier payables'],['stock','المخزون','Stock']
] as const;
export function BoundOwnerOpeningReview({branch,periodStart,day,ar,onBoundDay}:{branch:string;periodStart:string;day:string;ar:boolean;onBoundDay:(day:string|null)=>void}){
 const {branches}=useBranches();
 const [plan,setPlan]=useState<Plan|null>(null),[error,setError]=useState(false),[busy,setBusy]=useState(false);
 const [choices,setChoices]=useState<Record<string,Record<string,{mode:string;reason:string;amount:string}>>>({});
 const [validated,setValidated]=useState(false);
 const [validatedPacket,setValidatedPacket]=useState<Record<string,Record<string,Choice>>|null>(null);
 const [savedReview,setSavedReview]=useState<SavedReview|null>(null);
 const reviewRequest=useRef<string|null>(null);
 const [sourceProgress,setSourceProgress]=useState<SourceProgress|null>(null),[sourceMessage,setSourceMessage]=useState('');
 const [captureUnavailable,setCaptureUnavailable]=useState(false),[lateArchive,setLateArchive]=useState<LateArchive|null>(null);
 const [capture,setCapture]=useState<Capture|null>(null);
 const captureRequest=useRef<string|null>(null);
 const lateRequest=useRef<string|null>(null);
 const sourceRequest=useRef<string|null>(null);
 const generation=useRef(0);
 const controller=useRef<AbortController|null>(null);
 useEffect(()=>{generation.current++;controller.current?.abort();sourceRequest.current=null;lateRequest.current=null;captureRequest.current=null;reviewRequest.current=null;setCapture(null);setValidatedPacket(null);setSavedReview(null);setCaptureUnavailable(false);setLateArchive(null);setSourceProgress(null);setSourceMessage('');setPlan(null);setChoices({});setValidated(false);setError(false);setBusy(false);},[branch,periodStart,day]);
 useEffect(()=>()=>{generation.current++;controller.current?.abort();onBoundDay(null);},[onBoundDay]);
 const label=(a:string,b:string)=>ar?a:b;
 const nextOpeningDay=()=>{const d=new Date(day+'T00:00:00Z');if(!Number.isFinite(d.getTime()))return null;d.setUTCDate(d.getUTCDate()+1);return d.toISOString().slice(0,10);};
 async function prepareSources(){
  if(busy)return;
  const token=++generation.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;
  const requestId=sourceRequest.current??crypto.randomUUID();sourceRequest.current=requestId;
  setBusy(true);setError(false);setValidated(false);setValidatedPacket(null);setSavedReview(null);reviewRequest.current=null;setSourceMessage('');
  try{
   for(let batch=0;batch<10;batch++){
    const result=await accounting.advanceFiscalOwnerPeriodSourcePlan({p_branch_id:branch,p_period_start:periodStart,p_through_date:day,p_request_id:requestId,p_limit:20},abort.signal);
    if(token!==generation.current)return;
    const p=result.data;
    if(result.error||p?.success!==true){
     const code=p?.error||result.error?.message||'FISCAL_SOURCE_PLAN_UNAVAILABLE';
     if(code.includes('FISCAL_OPENING_CAPTURE_UNAVAILABLE')){setCaptureUnavailable(true);setPlan(null);setChoices({});setSourceProgress(null);onBoundDay(null);setSourceMessage(label('لا توجد لقطة مصدر معتمدة قبل نهاية الفترة. لم تُنشأ بيانات بديلة أو أرصدة صفرية.','No source capture is available from before the period cutoff. No substitute records or zero balances were created.'));}
     else if(code.includes('FISCAL_PERIOD_SELECTION_MISMATCH'))setSourceMessage(label('تاريخ بداية الفترة مختلف عن اللقطة المحفوظة. اختر الفترة الأصلية لعرضها؛ لم يُعتمد أي افتتاح.','The selected start differs from the saved capture. Select its original period to review; no opening was approved.'));
     else if(code.includes('FISCAL_PERIOD_PREDECESSOR_NOT_READY'))setSourceMessage(label('الفترة السابقة أو نطاق الفروع لم يُثبت إغلاقه بالكامل؛ لا يمكن تجهيز افتتاح تالٍ بعد.','The previous period or all branch scope is not confirmed closed; the next opening cannot be prepared yet.'));
     else setSourceMessage(label('تعذر استكمال المصادر أو تغيرت البيانات. أعد الفحص؛ لم يُفتح أي رصيد.','Source preparation could not complete or became stale. Review again; no opening was applied.'));
     sourceRequest.current=null;return;
    }
    const total=p.candidate_count,processed=p.processed,verified=p.verified_selected_sources,unresolved=p.unresolved_sources;
    if(p.requested_period_start!==periodStart||p.historical_range_certified!==false||typeof p.selected_start_bound!=='boolean'||p.ready!==false||p.whole_holdings_assessed!==false||p.opening_applied!==false||p.receipt_created!==false
      ||typeof total!=='number'||typeof processed!=='number'||typeof verified!=='number'||typeof unresolved!=='number'
      ||![total,processed,verified,unresolved].every(n=>Number.isInteger(n)&&n>=0)||processed>total||verified+unresolved!==processed
      ||(p.scan_complete===true&&(!p.coverage_available||processed!==total))){
     setSourceMessage(label('استجابة المصادر غير مؤكدة.','Source response not verified.'));return;
    }
    setSourceProgress(p);
    if(p.scan_complete===true){setPlan(null);setChoices({});onBoundDay(null);return;}
   }
  }catch{if(token===generation.current)setSourceMessage(label('تعذر استكمال المصادر.','Source preparation could not complete.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 async function prepareCapture(){
  if(busy)return;
  const token=++generation.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;
  const requestId=captureRequest.current??crypto.randomUUID();captureRequest.current=requestId;
  setBusy(true);setSourceMessage('');
  try{
   const result=await accounting.prepareFiscalPeriodCapture({p_branch_id:branch,p_period_start:periodStart,p_through_date:day,p_request_id:requestId},abort.signal);
   if(token!==generation.current)return;
   const p=result.data,s=p?.summary;
   if(result.error||p?.success!==true||!p.capture_reference||!p.captured_at||p.period_start!==periodStart||p.through_date!==day
    ||p.pre_cutoff_capture!==true||p.historically_certified!==false||p.whole_holdings_assessed!==false||p.ready!==false||p.owner_confirmation_available!==false||p.opening_applied!==false||p.receipt_created!==false
    ||!s||s.historical_nonoperation_certified!==false||![s.branches,s.expected_prior_days,s.pinned_prior_days,s.uncovered_prior_days].every(n=>Number.isInteger(n)&&n>=0)||s.branches===0||s.pinned_prior_days+s.uncovered_prior_days!==s.expected_prior_days){
    setSourceMessage(label('تعذر حفظ لقطة المصدر قبل نهاية الفترة؛ لم تُغلق الفترة.','Could not capture the source before cutoff; the period was not sealed.'));return;
   }
   setCapture(p);setSavedReview(null);setValidatedPacket(null);reviewRequest.current=null;setCaptureUnavailable(false);setLateArchive(null);setSourceProgress(null);setPlan(null);setChoices({});setValidated(false);onBoundDay(null);
   sourceRequest.current=null;lateRequest.current=null;
  }catch{if(token===generation.current)setSourceMessage(label('تعذر حفظ لقطة المصدر.','Source capture could not be saved.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 async function prepareLateArchive(){
  if(busy||!captureUnavailable)return;
  const start=periodStart;
  const token=++generation.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;
  const requestId=lateRequest.current??crypto.randomUUID();lateRequest.current=requestId;
  setBusy(true);setLateArchive(null);setSourceMessage('');
  try{
   const r=await accounting.prepareFiscalLateObservedArchive({p_branch_id:branch,p_period_start:start,p_through_date:day,p_request_id:requestId},abort.signal);
   if(token!==generation.current)return;
   const p=r.data,s=p?.summary;
   const counts=s?[s.branch_count,s.expected_days,s.recorded_consistent,s.saved_unverified,s.saved_conflicting,s.missing_saved_close,s.terminal_consistent_branches]:[];
   if(r.error||p?.success!==true||p.archive_class!=='late_observed_saved_closes'||p.period_start!==start||p.through_date!==day
    ||!p.archive_reference||!p.observed_at||!p.source_digest||p.ready!==false||p.pre_cutoff_capture!==false||p.historically_certified!==false
    ||p.archive_complete_certified!==false||p.whole_holdings_assessed!==false||p.owner_confirmation_available!==false||p.opening_applied!==false||p.receipt_created!==false
    ||!s||counts.length!==7||!counts.every(n=>Number.isInteger(n)&&n>=0)||s.expected_days!==s.recorded_consistent+s.saved_unverified+s.saved_conflicting+s.missing_saved_close||s.terminal_consistent_branches>s.branch_count){
    setSourceMessage(label('تعذر حفظ الأرشيف المرصود؛ لم يُغلق أي حساب.','Late archive could not be saved; nothing was closed.'));return;
   }
   setLateArchive(p);
  }catch{if(token===generation.current)setSourceMessage(label('تعذر حفظ الأرشيف المرصود.','Late archive could not be saved.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 function validSavedReview(p:SavedReview|undefined|null,source:string,proposal?:string){
  return !!p&&p.success===true&&p.available===true&&!!p.review_reference&&!!p.saved_at&&p.period_start===periodStart&&p.through_date===day
   &&p.source_digest===source&&typeof p.proposal_digest==='string'&&(!proposal||p.proposal_digest===proposal)
   &&typeof p.choice_count==='number'&&Number.isInteger(p.choice_count)&&p.choice_count>0
   &&typeof p.category_count==='number'&&Number.isInteger(p.category_count)&&p.category_count>=p.choice_count
   &&p.coverage_rechecked===true&&p.current_review_bound===true&&p.ready===false&&p.historically_certified===false&&p.whole_holdings_assessed===false
   &&p.committed_fence_complete===false&&p.archive_complete===false&&p.owner_confirmation_available===false&&p.opening_applied===false&&p.receipt_created===false;
 }
 async function saveReview(){
  if(busy||!validated||!validatedPacket||!plan?.source_digest||!plan.proposal_digest||plan.selected_start_bound!==true||plan.coverage_available!==true)return;
  const token=++generation.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;
  const requestId=reviewRequest.current??crypto.randomUUID();reviewRequest.current=requestId;
  setBusy(true);setSourceMessage('');
  try{
   const result=await accounting.saveFiscalOwnerPeriodReview({p_branch_id:branch,p_period_start:periodStart,p_through_date:day,p_expected_source_digest:plan.source_digest,
    p_expected_proposal_digest:plan.proposal_digest,p_choices:validatedPacket,p_request_id:requestId},abort.signal);
   if(token!==generation.current)return;
   const p=result.data;
   const count=Object.values(validatedPacket).reduce((n,rows)=>n+Object.keys(rows).length,0);
   if(result.error||!validSavedReview(p,plan.source_digest,plan.proposal_digest)||p?.choice_count!==count){
    setSourceMessage(label('تعذر حفظ المراجعة أو تغير المصدر. لم يُفتح أي رصيد.','Review could not be saved or the source changed. No opening was applied.'));return;
   }
   setSavedReview(p);setValidated(false);setValidatedPacket(null);
  }catch{if(token===generation.current)setSourceMessage(label('تعذر حفظ المراجعة.','Review could not be saved.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 async function request(check:boolean){
  if(busy)return;
  const packet:Record<string,Record<string,Choice>>={};
  if(check){
   if(!plan?.source_digest)return;
   for(const [id,entries] of Object.entries(choices)){
    for(const [category,input] of Object.entries(entries)){
     if(!input.mode)continue;
     const evidence=plan.proposals?.[id]?.[category];
     const reason=input.reason.trim();
     if(!evidence||!reason){setError(true);setValidated(false);return;}
     let choice:Choice;
     if(input.mode==='carry_known'&&evidence.known_evidence_protected)choice={mode:'carry_known',reason};
     else if(category==='bank'&&!evidence.known_evidence_protected&&(input.mode==='owner_adjusted'||input.mode==='default_zero_unverified')){
      const minor=input.mode==='default_zero_unverified'?0:proposedMinor(input.amount);
      if(minor===null||minor<0){setError(true);setValidated(false);return;}
      choice={mode:input.mode,reason,amount:minor/100};
     }else if((category==='cash'&&input.mode==='owner_cash_count_candidate')||((category==='bank'||category==='card')&&input.mode==='owner_external_statement_candidate')){
      const minor=proposedMinor(input.amount),openingDate=nextOpeningDay();
      if(minor===null||minor<0||!openingDate||(input.mode==='owner_external_statement_candidate'&&evidence.known_evidence_protected&&minor===0)){setError(true);setValidated(false);return;}
      choice={mode:input.mode,reason,amount:minor/100,opening_date:openingDate};
     }else{setError(true);setValidated(false);return;}
     (packet[id]??={})[category]=choice;
    }
   }
  }
  const token=++generation.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;
  setBusy(true);setError(false);setValidated(false);setValidatedPacket(null);setSavedReview(null);reviewRequest.current=null;
  try{
   const result=await accounting.previewFiscalOwnerPeriodOpening({p_branch_id:branch,p_period_start:periodStart,p_through_date:day,p_expected_digest:check?plan!.source_digest!:null,p_choices:packet},abort.signal);
   if(token!==generation.current)return;
   const p=result.data;
   if(p?.error==='FISCAL_OPENING_CAPTURE_UNAVAILABLE')setCaptureUnavailable(true);
   if(result.error||p?.success!==true||p.requested_period_start!==periodStart||p.historical_range_certified!==false||typeof p.selected_start_bound!=='boolean'||p.through_date!==day||p.ready!==false||p.owner_confirmation_available!==false||p.opening_applied!==false||p.receipt_created!==false||!p.source_digest||!p.proposals?.[branch]||Object.keys(p.proposals).some(id=>!branches.some(b=>b.id===id&&b.is_active))){
    setPlan(null);onBoundDay(null);setChoices({});setError(true);return;
   }
   if(check&&(!p.proposal_digest||p.source_digest!==plan?.source_digest||Object.entries(packet).some(([id,entries])=>Object.entries(entries).some(([category,choice])=>{
    const echoed=p.proposals?.[id]?.[category]?.proposal as Record<string,unknown>|null|undefined;
    return !echoed||Object.keys(echoed).length!==Object.keys(choice).length||Object.entries(choice).some(([key,value])=>echoed[key]!==value);
   })))){
    setPlan(null);onBoundDay(null);setChoices({});setError(true);return;
   }
   setPlan(p);onBoundDay(day);
   if(check){setValidated(true);setValidatedPacket(packet);}
   else{
    setChoices({});
    if(p.selected_start_bound===true&&p.coverage_available===true){
     try{
     const previous=await accounting.getFiscalOwnerPeriodReview({p_branch_id:branch,p_period_start:periodStart,p_through_date:day,p_expected_source_digest:p.source_digest},abort.signal);
     if(token!==generation.current)return;
     const saved=previous.data;
     if(saved?.error==='FISCAL_OWNER_REVIEW_SOURCE_CHANGED'||saved?.error==='FISCAL_OWNER_REVIEW_COVERAGE_UNVERIFIED')
      setSourceMessage(label('المراجعة المحفوظة لم تعد مطابقة للمصدر. راجع الاختيارات من جديد.','Saved review no longer matches the source. Review the choices again.'));
     if(!previous.error&&validSavedReview(saved,p.source_digest)&&saved?.choices){
      const restored:Record<string,Record<string,{mode:string;reason:string;amount:string}>>={};let count=0;let valid=true;
      for(const [id,entries] of Object.entries(saved.choices)){
       for(const [category,choice] of Object.entries(entries)){
        if(!p.proposals?.[id]?.[category]||!['carry_known','owner_adjusted','default_zero_unverified','owner_cash_count_candidate','owner_external_statement_candidate'].includes(choice.mode)
         ||typeof choice.reason!=='string'||!choice.reason.trim()||(choice.amount!==undefined&&(!Number.isFinite(choice.amount)||choice.amount<0))){valid=false;break;}
        (restored[id]??={})[category]={mode:choice.mode,reason:choice.reason,amount:choice.amount===undefined?'':String(choice.amount)};count++;
       }
      }
      if(valid&&count===saved.choice_count){setChoices(restored);setSavedReview(saved);}
     }
     }catch{/* A saved draft lookup must not discard the current read-only source review. */}
    }
   }
  }catch{if(token===generation.current){setPlan(null);onBoundDay(null);setChoices({});setError(true);}}
  finally{if(token===generation.current)setBusy(false);}
 }
 function edit(id:string,category:string,patch:Partial<{mode:string;reason:string;amount:string}>){
  setValidated(false);setValidatedPacket(null);setSavedReview(null);reviewRequest.current=null;setError(false);setChoices(old=>({...old,[id]:{...old[id],[category]:{...(old[id]?.[category]??{mode:'',reason:'',amount:''}),...patch}}}));
 }
 return <section data-testid="bound-owner-opening-review" className="space-y-2 rounded border border-ui-border p-3">
  <h3 className="font-bold">{label('مراجعة افتتاح المؤسسة من المصدر','Review organization opening from source')}</h3>
  <p>{label('مراجعة الأرصدة المرتبطة بالمصدر فقط. يمكن حفظ اقتراح للمراجعة، دون اعتماد أي إغلاق.','Source-bound review only. A review proposal may be saved, but no close or opening is approved here.')}</p>
  <p className="text-sm">{label('يمكن للمالك اقتراح النقدي المجرد عند بداية الفترة أو مبلغ كشف البنك وتسوية الفيزا. الاقتراح لا يغيّر قفلة أو مديونية مثبتة.','The owner may propose counted opening cash or a bank/card statement amount. The proposal never changes a recorded closing or obligation.')}</p>
  <button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={()=>void prepareCapture()}>{label('حفظ لقطة المصدر قبل نهاية الفترة','Capture source before cutoff')}</button>
  {capture?.summary&&<p role="status" data-testid="fiscal-period-precutoff-capture">{label('لقطة مصدر محفوظة قبل النهاية؛ لم يُغلق أي حساب','Pre-cutoff source captured; no account closed')} · {capture.captured_at} · {label('أيام سابقة مثبتة','Pinned prior dates')}: {capture.summary.pinned_prior_days} / {capture.summary.expected_prior_days} · {label('أيام بلا إثبات','Uncovered dates')}: {capture.summary.uncovered_prior_days}</p>}
  <button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={()=>void prepareSources()}>{sourceProgress&&!sourceProgress.scan_complete?label('استكمال تجهيز المصادر','Continue source preparation'):label('تجهيز المصادر المتاحة','Prepare available sources')}</button>
  {sourceProgress&&<p role="status" data-testid="fiscal-source-plan-progress">{label('المصادر المفحوصة','Sources checked')}: {sourceProgress.processed} / {sourceProgress.candidate_count} · {label('أدلة محددة مثبتة','Selected proofs verified')}: {sourceProgress.verified_selected_sources} · {label('غير محسومة','Unresolved')}: {sourceProgress.unresolved_sources}. {sourceProgress.scan_complete?label('انتهى فحص المصادر؛ لم تُثبت كل الأرصدة.','Source scan complete; not all holdings verified.'):label('يمكن استكمال الفحص.','Preparation can continue.')}</p>}
  {sourceMessage&&<p role="alert">{sourceMessage}</p>}
  {captureUnavailable&&<button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={()=>void prepareLateArchive()}>{label('حفظ أرشيف القفلات الأصلية المرصودة الآن','Save original closings observed now')}</button>}
  {lateArchive?.summary&&<section data-testid="fiscal-late-observed-archive" className="rounded border p-2 text-sm"><p>{label('أرشيف مرصود بعد نهاية الفترة، وليس إثباتًا تاريخيًا أو إغلاقًا.','Observed after the period cutoff; not historical certification or a seal.')} · {lateArchive.observed_at}</p><p>{label('الفروع','Branches')}: {lateArchive.summary.branch_count} · {label('قفلات متسقة مسجلة','Consistent saved closings')}: {lateArchive.summary.recorded_consistent} / {lateArchive.summary.expected_days} · {label('مفقودة','Missing')}: {lateArchive.summary.missing_saved_close} · {label('غير مثبتة أو متعارضة','Unverified or conflicting')}: {lateArchive.summary.saved_unverified+lateArchive.summary.saved_conflicting}</p><p>{label('لم تُفترض أرصدة صفرية، ولم يُعتمد أي افتتاح أو تُغلق الفترة.','No zero balances were assumed, no opening was approved and the period was not sealed.')}</p></section>}
  {lateArchive?.archive_reference&&lateArchive.source_digest&&<LateOwnerOpeningDraft key={lateArchive.archive_reference} branch={branch} archiveReference={lateArchive.archive_reference} sourceDigest={lateArchive.source_digest} ar={ar}/>}
  <button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={()=>void request(false)}>{label('فحص خطة الافتتاح','Review opening plan')}</button>
  {busy&&<span role="status">{label('جارٍ الفحص','Checking…')}</span>}
  {error&&<p role="alert">{label('المصدر أو النطاق أو الاختيار غير مؤكد. أعد الفحص؛ لم يُعتمد أي رصيد.','Source, scope or choice not verified. Review again; no balance approved.')}</p>}
  {plan&&<><section data-testid="whole-scope-coverage-review" className="rounded border p-3">
   <h4 className="font-bold">{label('تغطية مصادر المؤسسة','Organization source coverage')}</h4>
   {plan.coverage_available===true&&plan.coverage_summary&&plan.coverage_current_certified===false?<>
    <p>{label('رصد محفوظ فقط؛ لا يُثبت اكتمال الأرصدة أو القفل','Stored observation only; does not certify complete holdings or closure')} · {plan.coverage_observed_at??label('وقت غير متاح','Time unavailable')}</p>
    <dl className="grid grid-cols-2 gap-2 text-sm">{([
      ['branch_count','الفروع','Branches'],['coordinate_count','مصادر الحسابات والأصناف','Account/catalog coordinates'],
      ['saved_missing_dates','أيام قفلات مفقودة','Missing saved closing days'],['saved_duplicate_dates','أيام مكررة','Duplicate closing days'],['saved_invalid_dates','أيام متعارضة','Conflicting closing days'],
      ['treasury_coordinates_without_selected_proof','حسابات بلا إثبات محدد','Accounts without selected proof'],['party_documents_without_selected_proof','مستندات أطراف بلا إثبات محدد','Party documents without selected proof'],['current_lots_without_selected_proof','دفعات مخزون بلا إثبات محدد','Lots without selected proof']
    ] as const).map(([key,a,b])=><div key={key}><dt>{label(a,b)}</dt><dd>{typeof plan.coverage_summary?.[key]==='number'?plan.coverage_summary[key]:label('غير متاح','Unavailable')}</dd></div>)}</dl>
   </>:<p role="status">{label('لا يوجد رصد كامل محفوظ للنطاق والإصدار الحالي؛ لا تُفترض أرصدة صفرية.','No stored whole-scope observation for this scope and revision; no zero balances inferred.')}</p>}
   </section><p role="status">{label('المصادر المحددة مرتبطة؛ الرصيد الكلي غير مثبت.','Selected sources bound; complete holdings not verified.')}</p>
   {Object.entries(plan.proposals??{}).map(([id,rows])=><div className="rounded border p-2" key={id}>
    <h4 className="font-bold">{branches.find(b=>b.id===id)?.name??label('الفرع','Branch')}</h4>
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><tbody>{categories.map(([category,arabic,english])=>{
     const row=rows[category];if(!row)return null;
     const input=choices[id]?.[category]??{mode:'',reason:'',amount:''};
     const name=label(arabic,english);
     return <tr key={category}><th scope="row" className="p-2 text-start">{name}</th><td className="p-2">{row.known_evidence_protected?label('دليل موجود؛ يحفظ دون تعديل','Evidence protected; retain unchanged'):label('لم يُثبت','Not established')}</td>
      <td><select aria-label={name+' '+label('اختيار الخطة','plan choice')} value={input.mode} disabled={busy} onChange={e=>edit(id,category,{mode:e.target.value,amount:''})}>
       <option value="">{label('بدون اقتراح','No proposal')}</option>
       {row.known_evidence_protected&&<option value="carry_known">{label('الاحتفاظ بالمثبت','Keep evidence')}</option>}
       {category==='cash'&&<option value="owner_cash_count_candidate">{label('اقتراح جرد افتتاحي فعلي','Propose counted opening cash')}</option>}
       {(category==='bank'||category==='card')&&<option value="owner_external_statement_candidate">{label('اقتراح مبلغ كشف أو تسوية','Propose statement amount')}</option>}
       {!row.known_evidence_protected&&category==='bank'&&<><option value="default_zero_unverified">{label('اقتراح صفر افتتاحي غير مثبت','Propose unverified zero')}</option><option value="owner_adjusted">{label('اقتراح رصيد افتتاحي','Propose opening amount')}</option></>}
      </select></td>
      <td>{['owner_adjusted','owner_cash_count_candidate','owner_external_statement_candidate'].includes(input.mode)&&<input aria-label={name+' amount'} inputMode="decimal" value={input.amount} disabled={busy} onChange={e=>edit(id,category,{amount:e.target.value})}/>}</td>
      <td>{input.mode&&<input aria-label={name+' '+label('السبب','plan reason')} value={input.reason} placeholder={input.mode==='owner_cash_count_candidate'?label('جرد فعلي قبل أول حركة','Counted before first movement'):input.mode==='owner_external_statement_candidate'?label('مرجع الكشف أو التسوية','Statement or settlement reference'):undefined} disabled={busy} onChange={e=>edit(id,category,{reason:e.target.value})}/>}</td>
     </tr>;
    })}</tbody></table></div>
   </div>)}
   <button type="button" disabled={busy} onClick={()=>void request(true)} className="rounded border px-3 py-2">{label('مراجعة الاختيارات مع المصدر','Check choices against source')}</button>
   {validated&&<p role="status">{label('تمت مراجعة الاختيارات؛ لم تُحفظ ولم يُفتح أي رصيد.','Choices checked; nothing saved and no opening applied.')}</p>}
   {validated&&validatedPacket&&Object.keys(validatedPacket).length>0&&plan.selected_start_bound===true&&plan.coverage_available===true&&<button type="button" disabled={busy} onClick={()=>void saveReview()} className="rounded border px-3 py-2">{label('حفظ المراجعة فقط','Save review only')}</button>}
   {savedReview&&<p role="status" data-testid="fiscal-selected-owner-review-saved">{label('المراجعة محفوظة فقط؛ لم يُعتمد أي افتتاح ولم تُغلق الفترة.','Review saved only; no opening approved and no period sealed.')} · {savedReview.choice_count} / {savedReview.category_count} · {savedReview.saved_at}</p>}
   {savedReview?.review_reference&&savedReview.source_digest&&<OwnerHoldingsEvidenceDraft key={savedReview.review_reference} branch={branch} sourceClass="selected_period_review" reviewReference={savedReview.review_reference} sourceDigest={savedReview.source_digest} ar={ar}/>} 
  </>}
 </section>;
}
