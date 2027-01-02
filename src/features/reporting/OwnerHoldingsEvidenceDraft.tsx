import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import type {FiscalOwnerHoldingsEvidence,FiscalOwnerHoldingsRow,FiscalOwnerAtomicDryRun,FiscalOwnerReportingOpeningPlan,FiscalProgramBalanceRow} from '@/api/domains/accounting';
import {useBranches} from '@/hooks/useBranches';
import {OwnerOfflineDrainBarrier} from './OwnerOfflineDrainBarrier';
import {OwnerProgramBalanceReview,programBalanceLabel,programNeedsNoReentry} from './OwnerProgramBalanceReview';
import {OwnerFinalReviewBinding} from './OwnerFinalReviewBinding';

type Props={branch:string;sourceClass:'selected_period_review'|'late_coordinate_review';reviewReference:string;sourceDigest:string;ar:boolean};
type Input={mode:''|'document_candidate'|'unavailable';date:string;reference:string;amount:string;currency:string};
type Entry={mode:'unavailable'}|{mode:'document_candidate';document_date:string;reference:string;document_amount?:string;document_currency?:string};
const kinds=[['treasury','الخزائن والحسابات','Treasury accounts'],['warehouse','المخازن','Warehouses'],['customer','العملاء','Customers'],['supplier','الموردون','Suppliers'],['settlement','تسويات الدفع','Payment settlements'],['unscoped_stock','خامات غير موزعة','Unallocated stock'],['gl','الحسابات','General ledger'],['open_work','العمليات المفتوحة','Open work'],['unallocated','نطاق غير مطابق','Unmatched scope']] as const;
const docs:Record<string,[string,string]>={cash_count:['محضر جرد النقدية','Cash count document'],bank_statement:['كشف حساب البنك','Bank statement'],settlement_document:['كشف تسوية طرق الدفع','Payment settlement document'],warehouse_count:['محضر جرد المخزن','Warehouse count document'],customer_statement:['كشف حساب العميل','Customer statement'],supplier_statement:['كشف حساب المورد','Supplier statement'],unallocated_stock_review:['تسوية نطاق المخزون','Stock scope reconciliation'],gl_document:['كشف الحسابات','Ledger document'],open_work_register:['كشف العمليات المفتوحة','Open work register'],scope_reconciliation:['تدقيق النطاق','Scope reconciliation']};
const blank:Input={mode:'',date:'',reference:'',amount:'',currency:''};
const amountPattern=/^-?\d{1,12}(\.\d{1,2})?$/;
const currencyPattern=/^[A-Z]{3}$/;
const monetary=(r:FiscalOwnerHoldingsRow)=>r.kind==='treasury'&&['cash_count','bank_statement'].includes(r.document_type);
const size=25;
const datePattern=/^\d{4}-\d{2}-\d{2}$/;
const keyPattern=/^[0-9a-f]{32}$/;
const positiveInt=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
function seedInput(rows:FiscalOwnerHoldingsRow[]){
 return Object.fromEntries(rows.map(x=>[x.key,x.candidate?{mode:x.candidate.mode,date:x.candidate.document_date??'',reference:x.candidate.reference??'',amount:x.candidate.document_amount??'',currency:x.candidate.document_currency??''}:{...blank}]));
}
export function OwnerHoldingsEvidenceDraft({branch,sourceClass,reviewReference,sourceDigest,ar}:Props){
 const {branches}=useBranches();const l=(a:string,b:string)=>ar?a:b;
 const [scope,setScope]=useState<FiscalOwnerHoldingsEvidence|null>(null),[page,setPage]=useState<FiscalOwnerHoldingsEvidence|null>(null);
 const [filterBranch,setFilterBranch]=useState(''),[kind,setKind]=useState(''),[offset,setOffset]=useState(0);
 const [input,setInput]=useState<Record<string,Input>>({}),[dirty,setDirty]=useState<string[]>([]);
 const [dryRun,setDryRun]=useState<FiscalOwnerAtomicDryRun|null>(null);
 const dryRequest=useRef<string|null>(null);
 const [programRows,setProgramRows]=useState<Record<string,FiscalProgramBalanceRow>>({});
 const [openingPlan,setOpeningPlan]=useState<FiscalOwnerReportingOpeningPlan|null>(null);
 const openingIntent=useRef<{digest:string;request:string}|null>(null);
 const [busy,setBusy]=useState(false),[message,setMessage]=useState(''),[saved,setSaved]=useState(false);
 const generation=useRef(0),controller=useRef<AbortController|null>(null),prepareRequest=useRef<string|null>(null),saveRequest=useRef<{id:string;payload:string}|null>(null);
 useEffect(()=>{generation.current++;controller.current?.abort();prepareRequest.current=null;saveRequest.current=null;dryRequest.current=null;setDryRun(null);openingIntent.current=null;setOpeningPlan(null);setProgramRows({});setScope(null);setPage(null);setInput({});setDirty([]);setFilterBranch('');setKind('');setOffset(0);setBusy(false);setMessage('');setSaved(false);
 return()=>{generation.current++;controller.current?.abort();};},[branch,sourceClass,reviewReference,sourceDigest]);
 function begin(){const token=++generation.current;controller.current?.abort();const abort=new AbortController();controller.current=abort;setBusy(true);setMessage('');return{token,abort};}
 function validScope(p:FiscalOwnerHoldingsEvidence|null|undefined){
  return !!p&&p.success===true&&!!p.scope_reference&&typeof p.scope_digest==='string'&&keyPattern.test(p.scope_digest)&&p.source_class===sourceClass&&p.review_reference===reviewReference&&p.source_digest===sourceDigest
   &&!!p.period_start&&datePattern.test(p.period_start)&&!!p.through_date&&datePattern.test(p.through_date)&&!!p.opening_date&&datePattern.test(p.opening_date)&&!!p.observed_at&&Number.isFinite(Date.parse(p.observed_at))
   &&Array.isArray(p.branch_scope)&&p.branch_scope.includes(branch)&&p.branch_scope.every(id=>branches.some(b=>b.id===id&&b.is_active))&&positiveInt(p.coordinate_count)&&p.coordinate_count<=20000
   &&p.record_counts_not_balances===true&&p.known_obligations_preserved===true&&p.owner_documents_verified===false&&p.historically_certified===false&&p.whole_holdings_assessed===false
   &&p.owner_confirmation_available===false&&p.ready===false&&p.opening_applied===false&&p.receipt_created===false;
 }
 function validPage(p:FiscalOwnerHoldingsEvidence|null|undefined,s:FiscalOwnerHoldingsEvidence,at:number){
  return validScope(p)&&p?.scope_reference===s.scope_reference&&p?.scope_digest===s.scope_digest&&p?.offset===at&&p?.limit===size&&p?.current_source_rechecked===false
   &&positiveInt(p?.filtered_count)&&positiveInt(p?.document_candidate_count)&&positiveInt(p?.unavailable_count)&&Array.isArray(p?.rows)&&p.rows.length<=size&&new Set(p.rows.map(r=>r.key)).size===p.rows.length
   &&p.rows.every(r=>keyPattern.test(r.key)&&s.branch_scope?.includes(r.branch_id)&&kinds.some(k=>k[0]===r.kind)&&!!docs[r.document_type]&&typeof r.scope_valid==='boolean'&&r.verified===false
    &&(r.label===null||typeof r.label==='string')&&(r.scope_valid?positiveInt(r.record_count):r.record_count===null)
    &&(r.candidate===null||(r.candidate.verified===false&&['unavailable','document_candidate'].includes(r.candidate.mode)
     &&(r.candidate.document_amount===undefined?r.candidate.document_currency===undefined&&r.candidate.amount_status===undefined:monetary(r)&&r.candidate.mode==='document_candidate'&&r.candidate.amount_status==='owner_document_candidate'&&amountPattern.test(r.candidate.document_amount)&&typeof r.candidate.document_currency==='string'&&currencyPattern.test(r.candidate.document_currency)))));
 }
 async function loadPage(s:FiscalOwnerHoldingsEvidence,at:number,b:string,k:string,token:number,signal:AbortSignal){
  const r=await accounting.getFiscalOwnerHoldingsEvidencePage({p_branch_id:branch,p_scope_id:s.scope_reference!,p_scope_digest:s.scope_digest!,p_filter_branch_id:b||null,p_kind:k||null,p_offset:at,p_limit:size},signal);
  if(token!==generation.current)return;
  if(r.error||!validPage(r.data,s,at)||!r.data?.rows){setMessage(l('تعذر عرض قائمة المستندات.','Evidence checklist could not be displayed.'));return;}
  setPage(r.data);setInput(seedInput(r.data.rows));setDirty([]);saveRequest.current=null;setOffset(at);setFilterBranch(b);setKind(k);
 }
 async function prepare(){
  if(busy||dirty.length)return;
  const {token,abort}=begin();setProgramRows({});setSaved(false);setDryRun(null);dryRequest.current=null;openingIntent.current=null;setOpeningPlan(null);
  const req=prepareRequest.current??crypto.randomUUID();prepareRequest.current=req;
  try{
   const r=await accounting.prepareFiscalOwnerHoldingsEvidence({p_branch_id:branch,p_source_class:sourceClass,p_review_id:reviewReference,p_source_digest:sourceDigest,p_request_id:req},abort.signal);
   if(token!==generation.current)return;
   if(r.error||!validScope(r.data)||!r.data){prepareRequest.current=null;setScope(null);setPage(null);setMessage(l('تعذر تجهيز القائمة أو تغيرت المصادر. راجع المصدر أولًا.','The checklist could not be prepared or the source changed. Review the source first.'));return;}
   setScope(r.data);await loadPage(r.data,0,'','',token,abort.signal);
  }catch{if(token===generation.current)setMessage(l('تعذر تجهيز القائمة.','Checklist could not be prepared.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 async function navigate(at:number,b:string,k:string){
  if(busy||!scope||dirty.length)return;
  const {token,abort}=begin();setSaved(false);
  try{await loadPage(scope,at,b,k,token,abort.signal);}
  catch{if(token===generation.current)setMessage(l('تعذر عرض القائمة.','Checklist could not be displayed.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 function edit(key:string,patch:Partial<Input>){setDryRun(null);dryRequest.current=null;openingIntent.current=null;setOpeningPlan(null);setInput(old=>({...old,[key]:{...(old[key]??blank),...patch}}));setDirty(old=>old.includes(key)?old:[...old,key]);setSaved(false);saveRequest.current=null;}
 function discard(){setDryRun(null);dryRequest.current=null;openingIntent.current=null;setOpeningPlan(null);if(page?.rows)setInput(seedInput(page.rows));setDirty([]);setSaved(false);saveRequest.current=null;}
 async function save(){
  if(busy||!scope||!page?.rows||!dirty.length)return;
  const entries:Record<string,Entry>={};
  for(const key of dirty){
   const row=page.rows.find(x=>x.key===key),v=input[key];if(!row||!v||!v.mode){setMessage(l('اختر مستندًا أو غير متاح لكل صف تعدله.','Choose a document or unavailable for each edited row.'));return;}
   if(v.mode==='unavailable'){entries[key]={mode:'unavailable'};continue;}
   if(!row.scope_valid||!v.reference.trim()||!datePattern.test(v.date)||v.date<scope.through_date!){setMessage(l('أدخل تاريخ المستند الفعلي ومرجعه، وليس تاريخًا مفترضًا.','Enter the actual document date and reference, not an assumed date.'));return;}
   const amount=v.amount.trim(),currency=v.currency.trim().toUpperCase();
   if(amount||currency){
    if(!monetary(row)||!amountPattern.test(amount)||!currencyPattern.test(currency)||(row.document_type==='cash_count'&&Number(amount)<0)){
      setMessage(l('أدخل مبلغ المستند وعملته كما هما، أو اتركهما فارغين.','Enter the actual document amount and currency, or leave both blank.'));return;
    }
    entries[key]={mode:'document_candidate',document_date:v.date,reference:v.reference.trim(),document_amount:amount,document_currency:currency};
   }else entries[key]={mode:'document_candidate',document_date:v.date,reference:v.reference.trim()};
  }
  const payload=JSON.stringify(entries);const req=saveRequest.current?.payload===payload?saveRequest.current.id:crypto.randomUUID();saveRequest.current={id:req,payload};
  const {token,abort}=begin();setSaved(false);
  try{
   const r=await accounting.saveFiscalOwnerHoldingsEvidence({p_branch_id:branch,p_scope_id:scope.scope_reference!,p_scope_digest:scope.scope_digest!,p_request_id:req,p_entries:entries},abort.signal);
   if(token!==generation.current)return;
   const p=r.data;
   if(r.error||!validScope(p)||p?.scope_reference!==scope.scope_reference||p?.scope_digest!==scope.scope_digest||p?.current_source_rechecked!==true||!p.submission_digest
    ||!positiveInt(p.saved_document_candidates)||!positiveInt(p.saved_unavailable)||p.saved_document_candidates+p.saved_unavailable!==Object.keys(entries).length){
    setMessage(l('تعذر حفظ المستندات أو تغير النطاق. لم يتم تعديل أي رصيد.','Documents could not be saved or the scope changed. No balance was changed.'));return;
   }
   setDryRun(null);dryRequest.current=null;openingIntent.current=null;setOpeningPlan(null);setSaved(true);await loadPage(scope,offset,filterBranch,kind,token,abort.signal);
  }catch{if(token===generation.current)setMessage(l('تعذر حفظ المستندات.','Documents could not be saved.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 async function checkAtomicReadiness(){
  if(!scope||busy||dirty.length)return;
  const {token,abort}=begin();setDryRun(null);setOpeningPlan(null);
  const req=dryRequest.current??crypto.randomUUID();dryRequest.current=req;
  try{
   const r=await accounting.prepareFiscalOwnerAtomicDryRun({p_branch_id:branch,p_scope_id:scope.scope_reference!,p_scope_digest:scope.scope_digest!,p_request_id:req},abort.signal);
   if(token!==generation.current)return;
   const p=r.data;
   if(r.error||!p?.success){
    dryRequest.current=null;
    const msg=p?.error==='FISCAL_ATOMIC_COORDINATE_CHOICES_REQUIRED'?l('احفظ اختيارات الحسابات أولاً.','Save the account choices first.'):
      l('تعذر فحص الجاهزية أو تغيرت المصادر. حدّث المراجعة والمستندات.','Readiness could not be checked or sources changed. Refresh the review and evidence.');
    setMessage(msg);return;
   }
   if(p.scope_reference!==scope.scope_reference||p.scope_digest!==scope.scope_digest||p.review_reference!==reviewReference||p.source_digest!==sourceDigest||p.source_class!==sourceClass
    ||p.period_start!==scope.period_start||p.through_date!==scope.through_date||p.opening_date!==scope.opening_date||p.coordinate_count!==scope.coordinate_count
    ||!p.dry_run_reference||typeof p.dry_run_digest!=='string'||!keyPattern.test(p.dry_run_digest)||!p.prepared_at||!Number.isFinite(Date.parse(p.prepared_at))
    ||![p.current_source_coordinates_bound,p.owner_document_candidates,p.owner_reporting_document_choices_bound,p.owner_reporting_zero_choices_bound,p.treasury_choices_unresolved,p.known_obligation_coordinates_preserved_unassessed,p.invalid_scope_coordinates].every(v=>positiveInt(v)&&v<=scope.coordinate_count!)
    ||![p.pinned_consistent_days,p.recorded_gl_branch_count,p.unresolved_old_dates].every(v=>v===null||positiveInt(v))
    ||p.known_obligations_preserved!==true||p.owner_document_independently_verified!==false||p.historical_amounts_verified!==false||p.whole_holdings_assessed!==false
    ||typeof p.registry_revision_scope_complete!=='boolean'||p.writer_fence_complete!==false||p.archive_complete!==false||p.owner_confirmation_available!==false||p.ready!==false||p.opening_applied!==false||p.receipt_created!==false){
      dryRequest.current=null;setMessage(l('نتيجة الفحص غير مؤكدة. لم يتم إغلاق الفترة.','The readiness result is not verified. No period was sealed.'));return;
   }
   setDryRun(p);
  }catch{if(token===generation.current)setMessage(l('تعذر فحص جاهزية الإغلاق.','Could not check period closure readiness.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 async function materializeReportingOpenings(){
  if(!scope||!dryRun?.dry_run_reference||!dryRun.dry_run_digest||busy||dirty.length||sourceClass!=='late_coordinate_review')return;
  const digest=dryRun.dry_run_digest,req=openingIntent.current?.digest===digest?openingIntent.current.request:crypto.randomUUID();
  openingIntent.current={digest,request:req};
  const {token,abort}=begin();setOpeningPlan(null);
  try{
   const r=await accounting.prepareFiscalOwnerReportingOpenings({p_branch_id:branch,p_dry_run_id:dryRun.dry_run_reference,p_dry_run_digest:digest,p_request_id:req},abort.signal);
   if(token!==generation.current)return;
   const p=r.data;
   if(r.error||!p?.success){
    setMessage(p?.error==='FISCAL_OPENING_DRY_RUN_STALE'?l('تغير المستند أو المصدر. أعد فحص الجاهزية.','Evidence or source changed. Check readiness again.'):
     p?.error==='FISCAL_OPENING_CURRENCY_UNVERIFIED'?l('عملة افتتاح الحساب غير مثبتة.','The account opening currency is not verified.'):
     l('تعذر تجهيز افتتاح التقارير من المصادر المطابقة.','Could not prepare reporting openings from the matched sources.'));return;
   }
   if(p.dry_run_reference!==dryRun.dry_run_reference||p.dry_run_digest!==digest||p.opening_date!==scope.opening_date
    ||!p.plan_reference||typeof p.line_manifest_digest!=='string'||!keyPattern.test(p.line_manifest_digest)||!positiveInt(p.line_count)||p.line_count===0||p.line_count>2000
    ||!positiveInt(p.unresolved_count)||p.line_count+p.unresolved_count!==scope.coordinate_count||!Array.isArray(p.rows)||p.rows.length!==p.line_count
    ||!p.rows.every(x=>scope.branch_scope?.includes(x.branch_id)&&typeof x.account_label==='string'&&['cash','bank'].includes(x.account_type)&&typeof x.amount==='number'&&Number.isFinite(x.amount)
      &&currencyPattern.test(x.currency)&&['owner_document_reporting_opening','owner_missing_terminal_reporting_zero'].includes(x.source_mode))
    ||p.reporting_openings_materialized!==true||p.historical_amounts_verified!==false||p.operational_balance_changed!==false||p.known_obligations_preserved!==true
    ||p.whole_holdings_assessed!==false||p.archive_complete!==false||p.writer_fence_complete!==false||p.owner_confirmation_available!==false||p.ready!==false||p.opening_applied!==false||p.receipt_created!==false){
     setMessage(l('تعذر التأكد من مادة الافتتاح. لم يُعتمد أي رصيد.','The opening materialization was not verified. No opening was approved.'));return;
   }
   setOpeningPlan(p);
  }catch{if(token===generation.current)setMessage(l('تعذر تجهيز افتتاح التقارير.','Could not prepare reporting openings.'));}
  finally{if(token===generation.current)setBusy(false);}
 }
 return <section data-testid="owner-holdings-evidence-draft" className="space-y-3 rounded border border-ui-border p-3 text-sm">
  <h3 className="font-bold">{l('مستندات الأرصدة الفعلية','Actual holdings documents')}</h3>
  <p>{l('يجهز المالك محاضر الجرد وكشوف الحسابات لكل مخزن وطرف وحساب. الأعداد المعروضة هي سجلات وليست أرصدة أو كميات.','The owner prepares count documents and statements for each warehouse, party and account. Displayed counts are records, not balances or quantities.')}</p>
  <p>{l('التاريخ هو تاريخ المستند الحقيقي. المستندات المقدمة لاحقًا ليست إثباتًا تاريخيًا تلقائيًا، وتظل كل الالتزامات المسجلة محفوظة.','Use the actual document date. Later documents do not automatically verify historical holdings; all recorded obligations remain protected.')}</p>
  <p>{l('يمكن تسجيل مبلغ مستند الخزنة أو البنك وعملته فقط إن كان معروفًا. الصفر المدخل صراحة يختلف عن عدم معرفة المبلغ. لا يعتمد كرصيد افتتاحي تلقائيًا.','Enter a cash-count or bank-statement amount and currency only if known. Explicit zero is different from unknown. Neither applies an opening balance.')}</p>
  <button type="button" disabled={busy||dirty.length>0} onClick={()=>void prepare()} className="rounded border px-3 py-2">{l('تجهيز قائمة المستندات','Prepare documentary evidence checklist')}</button>
  {scope&&<p role="status" data-testid="holdings-evidence-scope">{scope.period_start} → {scope.through_date} · {l('بداية الفترة الجديدة','New period starts')} {scope.opening_date} · {l('النطاق المرصود','Observed scope')} {scope.coordinate_count} · {scope.observed_at}</p>}
  {scope&&sourceClass==='late_coordinate_review'&&scope.scope_reference&&scope.scope_digest&&<OwnerProgramBalanceReview key={scope.scope_reference} branch={branch} scopeReference={scope.scope_reference} scopeDigest={scope.scope_digest} visibleKeys={page?.rows?.map(r=>r.key)??[]} ar={ar} disabled={busy||dirty.length>0} onRows={setProgramRows}/>}
  {scope&&sourceClass==='late_coordinate_review'&&scope.scope_reference&&scope.scope_digest&&<OwnerOfflineDrainBarrier key={scope.scope_reference} branch={branch} scopeReference={scope.scope_reference} scopeDigest={scope.scope_digest} ar={ar} disabled={busy||dirty.length>0}/>}
  {page&&scope&&<>
   <div className="flex flex-wrap items-center gap-2">
    <label>{l('الفرع','Branch')} <select aria-label={l('فرع المستند','Document branch')} value={filterBranch} disabled={busy||dirty.length>0} onChange={e=>void navigate(0,e.target.value,kind)}><option value="">{l('الكل','All')}</option>{scope.branch_scope?.map(id=><option key={id} value={id}>{branches.find(b=>b.id===id)?.name??l('الفرع','Branch')}</option>)}</select></label>
    <label>{l('النوع','Type')} <select aria-label={l('نوع المستند','Document type')} value={kind} disabled={busy||dirty.length>0} onChange={e=>void navigate(0,filterBranch,e.target.value)}><option value="">{l('الكل','All')}</option>{kinds.map(([id,a,b])=><option key={id} value={id}>{l(a,b)}</option>)}</select></label>
    <span>{l('مستندات مقترحة','Document candidates')}: {page.document_candidate_count} · {l('غير متاح','Unavailable')}: {page.unavailable_count}</span>
   </div>
   <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><thead><tr><th className="p-2 text-start">{l('النطاق','Scope')}</th><th className="p-2 text-start">{l('المستند المطلوب','Required document')}</th><th className="p-2">{l('السجلات','Records')}</th><th className="p-2">{l('الحالة','Status')}</th><th className="p-2">{l('التاريخ','Date')}</th><th className="p-2">{l('المرجع','Reference')}</th><th className="p-2">{l('مبلغ المستند (اختياري)','Document amount (optional)')}</th><th className="p-2">{l('العملة','Currency')}</th></tr></thead><tbody>
    {(page.rows??[]).map(r=>{const v=input[r.key]??blank;const k=kinds.find(x=>x[0]===r.kind);const name=r.label??(k?l(k[1],k[2]):l('النطاق','Scope'));const d=docs[r.document_type],assessment=programRows[r.key],hideReentry=programNeedsNoReentry(assessment?.status)&&!r.candidate&&!v.mode&&!dirty.includes(r.key);return <tr key={r.key} data-testid="holdings-evidence-row"><th className="p-2 text-start">{branches.find(b=>b.id===r.branch_id)?.name} · {name}</th><td className="p-2">{l(d[0],d[1])}{!r.scope_valid&&<span className="block text-red-600">{l('تعارض في النطاق','Scope issue')}</span>}</td><td className="p-2 text-center">{r.record_count??'—'}</td><td className="p-2">{assessment&&<p className="text-xs" data-testid="program-coordinate-status">{programBalanceLabel(assessment.status,ar)}{assessment.recorded_old_book_candidate!==null?' · '+assessment.recorded_old_book_candidate:''}</p>}{!hideReentry&&<select aria-label={name+' '+l('حالة المستند','document status')} value={v.mode} disabled={busy} onChange={e=>edit(r.key,{mode:e.target.value as Input['mode'],date:'',reference:'',amount:'',currency:''})}><option value="">{l('لم يحدد','Not selected')}</option>{r.scope_valid&&<option value="document_candidate">{l('مستند مرجعي','Document reference')}</option>}<option value="unavailable">{l('غير متاح','Unavailable')}</option></select>}</td>
     <td className="p-2">{v.mode==='document_candidate'&&<input type="date" aria-label={name+' '+l('تاريخ المستند','document date')} min={scope.through_date} value={v.date} disabled={busy} onChange={e=>edit(r.key,{date:e.target.value})}/>}</td>
     <td className="p-2">{v.mode==='document_candidate'&&<input maxLength={200} aria-label={name+' '+l('مرجع المستند','document reference')} value={v.reference} disabled={busy} onChange={e=>edit(r.key,{reference:e.target.value})}/>}</td>
     <td className="p-2">{monetary(r)&&v.mode==='document_candidate'&&<input inputMode="decimal" maxLength={16} aria-label={name+' '+l('مبلغ المستند','document amount')} value={v.amount} disabled={busy} onChange={e=>edit(r.key,{amount:e.target.value})}/>}</td>
     <td className="p-2">{monetary(r)&&v.mode==='document_candidate'&&<input maxLength={3} aria-label={name+' '+l('عملة المستند','document currency')} value={v.currency} disabled={busy} onChange={e=>edit(r.key,{currency:e.target.value.toUpperCase()})}/>}</td></tr>;})}
   </tbody></table></div>
   <div className="flex flex-wrap items-center gap-2"><button type="button" disabled={busy||dirty.length>0||offset===0} onClick={()=>void navigate(Math.max(0,offset-size),filterBranch,kind)}>{l('السابق','Previous')}</button>
    <span>{page.filtered_count?offset+1:0}–{Math.min(offset+size,page.filtered_count??0)} / {page.filtered_count}</span>
    <button type="button" disabled={busy||dirty.length>0||offset+size>=(page.filtered_count??0)} onClick={()=>void navigate(offset+size,filterBranch,kind)}>{l('التالي','Next')}</button>
    {dirty.length>0&&<><button type="button" disabled={busy} onClick={discard} className="rounded border px-3 py-2">{l('إلغاء التعديلات','Discard edits')}</button><button type="button" disabled={busy} onClick={()=>void save()} className="rounded border px-3 py-2">{l('حفظ المستندات للمراجعة فقط','Save evidence candidates only')}</button></>}
   </div>
  </>}
  {scope&&<button type="button" disabled={busy||dirty.length>0} onClick={()=>void checkAtomicReadiness()} className="rounded border px-3 py-2" data-testid="owner-atomic-readiness-check">{l('فحص جاهزية الإغلاق دون إغلاق','Check closure readiness without sealing')}</button>}
  {dryRun&&<section data-testid="owner-atomic-readiness-result" className="rounded border border-ui-border p-3">
   <h4 className="font-bold">{l('الإغلاق غير جاهز بعد','Closure is not ready yet')}</h4>
   <p>{l('المصادر المطابقة للنطاق الحالي','Sources matching the current scope')}: {dryRun.current_source_coordinates_bound} / {dryRun.coordinate_count}</p>
   <p>{l('اختيارات افتتاح مرتبطة بمستندات المالك (غير متحققة مستقلاً)','Opening choices bound to owner documents (not independently verified)')}: {dryRun.owner_reporting_document_choices_bound} · {l('صفر اختاره المالك للتقارير فقط','Owner-selected reporting zeros')}: {dryRun.owner_reporting_zero_choices_bound}</p>
   <p>{l('الخزائن والحسابات غير المحسومة','Unresolved treasury accounts')}: {dryRun.treasury_choices_unresolved} · {l('الالتزامات المحفوظة التي لم تُثبت أرصدتها','Preserved obligations with unverified holdings')}: {dryRun.known_obligation_coordinates_preserved_unassessed} · {l('تعارض النطاق','Scope conflicts')}: {dryRun.invalid_scope_coordinates}</p>
   <p>{l('أيام الإقفالات المحفوظة المطابقة','Consistent saved close days')}: {dryRun.pinned_consistent_days??'—'} · {l('فروع بمصادر قيود مسجلة','Branches with recorded GL sources')}: {dryRun.recorded_gl_branch_count??'—'} · {l('أيام سابقة غير محسومة','Unresolved former-period dates')}: {dryRun.unresolved_old_dates??'—'}</p>
   {!dryRun.registry_revision_scope_complete&&<p>{l('سجل حماية الفروع غير مكتمل ولم يُنشأ تلقائيًا.','The branch revision registry is incomplete and was not initialized automatically.')}</p>}
   <p>{l('المتبقي: إثبات الأرصدة، واكتمال الأرشيف، وحماية كل مسارات التسجيل. لم يتغير أي رصيد أو فترة.','Remaining: verify holdings, complete the archive, and fence every posting route. No balance or period was changed.')}</p>
   {sourceClass==='late_coordinate_review'&&(dryRun.owner_reporting_document_choices_bound??0)+(dryRun.owner_reporting_zero_choices_bound??0)>0&&<button type="button" disabled={busy||dirty.length>0} onClick={()=>void materializeReportingOpenings()} data-testid="owner-materialize-reporting-openings" className="rounded border px-3 py-2">{l('تجهيز افتتاح التقارير من الاختيارات المطابقة (بدون اعتماد)','Prepare matched reporting openings (without approval)')}</button>}
   {openingPlan&&<section data-testid="owner-reporting-opening-plan" className="rounded border p-3">
    <h4 className="font-bold">{l('افتتاح تقارير مجهز فقط، لم يُعتمد','Prepared reporting openings only, not approved')}</h4>
    <p>{l('تاريخ بداية التقارير','Reporting opening date')}: {openingPlan.opening_date} · {l('نطاقات خارج خطة النقد والبنك','Coordinates outside cash and bank plan')}: {openingPlan.unresolved_count}</p>
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><thead><tr><th className="p-2 text-start">{l('الفرع / الحساب','Branch / account')}</th><th className="p-2">{l('افتتاح تقارير مقترح','Prepared reporting opening')}</th><th className="p-2">{l('مصدر الاختيار','Choice source')}</th></tr></thead><tbody>{openingPlan.rows?.map((row,i)=><tr key={i} className="border-t"><td className="p-2">{branches.find(b=>b.id===row.branch_id)?.name} · {row.account_label}</td>
    <td className="p-2 text-end">{new Intl.NumberFormat(ar?'ar-EG-u-nu-latn':'en',{minimumFractionDigits:2,maximumFractionDigits:2}).format(row.amount)} {row.currency}</td><td className="p-2">{row.source_mode==='owner_document_reporting_opening'?l('مستند اختاره المالك، غير متحقق مستقلاً','Owner-selected document, not independently verified'):l('صفر اختاره المالك للتقارير فقط','Owner-selected reporting zero only')}</td></tr>)}</tbody></table></div>
    <p>{l('لم يتغير أي رصيد فعلي أو دين أو مخزون. القفل النهائي غير متاح.','No operational balance, debt or stock changed. Final close is unavailable.')}</p>
    {openingPlan.plan_reference&&openingPlan.line_manifest_digest&&<OwnerFinalReviewBinding key={openingPlan.plan_reference} branch={branch} planReference={openingPlan.plan_reference} planDigest={openingPlan.line_manifest_digest} ar={ar} disabled={busy||dirty.length>0}/>}
   </section>}

  </section>}
  {busy&&<p role="status">{l('جارٍ الفحص','Checking…')}</p>}{message&&<p role="alert">{message}</p>}
  {saved&&<p role="status" data-testid="holdings-candidates-saved">{l('تم حفظ مراجع المستندات للمراجعة فقط. لم يتم التحقق من الأرصدة أو إغلاق الفترة.','Evidence references saved for review only. Holdings are not verified and no period was sealed.')}</p>}
 </section>;
}
