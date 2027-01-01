import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import {OwnerCardSettlementCandidates} from './OwnerCardSettlementCandidates';
import type {FiscalOpeningCandidateInput,FiscalOpeningCandidateMode,FiscalOpeningCandidateScope,FiscalOpeningCandidateSave} from '@/api/domains/accounting';
type Draft={mode:FiscalOpeningCandidateMode|'';amount:string;date:string;reference:string};
const empty:Draft={mode:'',amount:'',date:'',reference:''};
const digest=/^[0-9a-f]{32}$/;
const iso=/^\d{4}-\d{2}-\d{2}$/;
const safe=(x:{proposal_only?:boolean;operational_balance_changed?:boolean;period_sealed?:boolean;historically_certified?:boolean})=>
 x.proposal_only===true&&x.operational_balance_changed===false&&x.period_sealed===false&&x.historically_certified===false;
export function OwnerOpeningCandidates({branch,from,to,ar}:{branch:string;from:string;to:string;ar:boolean}){
 const l=(a:string,b:string)=>ar?a:b;
 const [scope,setScope]=useState<FiscalOpeningCandidateScope|null>(null),[draft,setDraft]=useState<Record<string,Draft>>({});
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState<FiscalOpeningCandidateSave|null>(null);
 const request=useRef<string|null>(null),life=useRef(0),controller=useRef<AbortController|null>(null);
 useEffect(()=>()=>{life.current++;controller.current?.abort();},[]);
 function edit(key:string,patch:Partial<Draft>){request.current=null;setSaved(null);setError('');setDraft(prev=>({...prev,[key]:{...empty,...prev[key],...patch}}));}
 function valid(s:FiscalOpeningCandidateScope|null|undefined){
  return !!s?.success&&safe(s)&&typeof s.scope_digest==='string'&&digest.test(s.scope_digest)&&typeof s.opening_date==='string'&&iso.test(s.opening_date)&&
   Date.parse(s.opening_date)-Date.parse(to)===86400000&&Array.isArray(s.rows)&&s.rows.length<=500&&Number.isInteger(s.uncovered_accounts)&&s.uncovered_accounts!>=0&&
   new Set(s.rows.map(r=>r.key)).size===s.rows.length&&s.rows.every(r=>digest.test(r.key)&&typeof r.branch_id==='string'&&typeof r.branch_name==='string'&&
   typeof r.account_label==='string'&&['cash','bank'].includes(r.account_type)&&['branch','organization'].includes(r.account_scope)&&/^[A-Z]{3}$/.test(r.currency)&&typeof r.zero_eligible==='boolean');
 }
 async function load(){
  const n=++life.current;controller.current?.abort();const c=new AbortController();controller.current=c;setBusy(true);setError('');setSaved(null);
  try{
   const r=await accounting.getOwnerPeriodOpeningCandidates({p_branch_id:branch,p_from_date:from,p_to_date:to},c.signal);
   if(n!==life.current)return;
   if(r.error||!valid(r.data)){setScope(null);setDraft({});setError(r.data?.error==='OWNER_OPENING_PERIOD_NOT_ELAPSED'?l('هذه الفترة لم تنته بعد.','This period has not elapsed yet.'):l('تعذر قراءة الحسابات المؤهلة. لا توجد أرصدة بديلة.','Could not read eligible accounts. No substitute balances.'));return;}
   const value=r.data!;const existing:Record<string,Draft>={};
   if(value.latest?.scope_current===true&&Array.isArray(value.latest.choices)){
    for(const x of value.latest.choices){if(!value.rows!.some(y=>y.key===x.key))continue;
     if(x.mode==='document_candidate'&&typeof x.amount==='number'&&Number.isFinite(x.amount)&&typeof x.document_date==='string'&&typeof x.reference==='string')existing[x.key]={mode:x.mode,amount:String(x.amount),date:x.document_date,reference:x.reference};
     else if(x.mode==='unavailable'||(x.mode==='new_reporting_zero'&&value.rows!.some(y=>y.key===x.key&&y.zero_eligible)))existing[x.key]={...empty,mode:x.mode};
    }
   }
   setScope(value);setDraft(existing);request.current=null;
  }catch{if(n===life.current){setScope(null);setError(l('تعذر قراءة الحسابات.','Could not read accounts.'));}}
  finally{if(n===life.current)setBusy(false);}
 }
 function build(){
  const out:Record<string,FiscalOpeningCandidateInput>={};
  for(const row of scope?.rows??[]){
   const x=draft[row.key];if(!x?.mode)continue;
   if(x.mode==='document_candidate'){
    if(!/^-?\d+(\.\d{1,2})?$/.test(x.amount)||!Number.isFinite(Number(x.amount))||Math.abs(Number(x.amount))>999999999999.99||row.account_type==='cash'&&Number(x.amount)<0||![to,scope?.opening_date].includes(x.date)||!x.reference.trim()||x.reference.trim().length>80||(x.reference.includes('@')||Array.from(x.reference).some(c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127))||x.reference.includes('://')||/\d{10,}/.test(x.reference.replace(/[\s-]/g,'')))return null;
    out[row.key]={mode:x.mode,amount:Number(x.amount),document_date:x.date,reference:x.reference.trim()};
   }else if(x.mode==='unavailable')out[row.key]={mode:x.mode};
   else if(x.mode==='new_reporting_zero'&&row.zero_eligible)out[row.key]={mode:x.mode};
   else return null;
  }
  return Object.keys(out).length?out:null;
 }
 async function save(){
  const choices=build();if(!scope?.scope_digest||!choices||busy)return;
  const n=++life.current;controller.current?.abort();const c=new AbortController();controller.current=c;setBusy(true);setError('');setSaved(null);
  try{
   request.current??=crypto.randomUUID();
   const r=await accounting.saveOwnerPeriodOpeningCandidates({p_branch_id:branch,p_from_date:from,p_to_date:to,p_scope_digest:scope.scope_digest,p_request_id:request.current,p_choices:choices},c.signal);
   if(n!==life.current)return;
   if(r.error||!r.data?.success||!safe(r.data)||typeof r.data.reference!=='string'||r.data.count!==Object.keys(choices).length){
    const stale=r.data?.error==='OWNER_OPENING_SCOPE_CHANGED';
    if(stale){setScope(null);setDraft({});request.current=null;}
    setError(stale?l('تغيرت الحسابات أو الإقفالات. أعد قراءة الحسابات قبل الحفظ.','Accounts or saved closes changed. Reload before saving.'):l('لم يُحفظ المقترح. راجع الإدخالات وأعد المحاولة.','Proposal was not saved. Review entries and retry.'));return;
   }
   setSaved(r.data);
  }catch{if(n===life.current)setError(l('لم نتأكد من الحفظ. أعد المحاولة بنفس الإدخالات.','Save not confirmed. Retry with the same entries.'));}
  finally{if(n===life.current)setBusy(false);}
 }
 return <section className="space-y-3 rounded border border-ui-border p-3" data-testid="owner-opening-candidates">
  <h3 className="font-bold">{l('مقترحات أرصدة افتتاح الفترة الجديدة','Proposed opening balances')}</h3>
  <p>{l('لا تعِد إدخال المبيعات أو الإقفالات أو المديونيات الموجودة. أدخل فقط الرصيد الفعلي للخزنة أو البنك المثبت بمستند عند الحد الفاصل. مبيعات الفيزا ليست رصيد البنك؛ أدخل مستندات المبالغ غير المسوّاة في قسم البطاقات أدناه.','Do not enter sales, saved closes or recorded debts again. Enter only physical cash or bank holdings supported by a boundary document. Card sales are not a bank balance; enter the documents for unsettled payments in the card section below.')}</p>
  <p className="text-sm">{l('استخدم مرجعًا داخليًا قصيرًا للمستند فقط، لا رقم الحساب أو البطاقة أو بيانات شخصية.','Use a short internal document reference only, not bank/card numbers or personal details.')}</p>
  <button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={()=>void load()}>{l('قراءة الحسابات لمقترح الافتتاح','Load accounts for opening proposal')}</button>
  {error&&<p role="alert">{error}</p>}
  {scope&&<>
   <p>{l('تاريخ بداية الفترة الجديدة','New opening date')}: {scope.opening_date}</p>
   {scope.latest?.scope_current===false&&<p role="alert">{l('هناك مقترح سابق لنطاق تغير. أُبقي محفوظًا ولا يُطبق تلقائيًا.','A prior proposal belongs to a changed scope. It remains saved and is not applied automatically.')}</p>}
   {scope.latest?.scope_current===true&&<p>{l('تم استرجاع آخر مقترح محفوظ في النطاق الحالي.','Latest proposal for the current scope loaded.')}</p>}
   {!!scope.uncovered_accounts&&<p role="alert">{l('حسابات تحتاج تحقق ربط أو عملة إضافي','Accounts needing scope or currency review')}: {scope.uncovered_accounts}</p>}
   {scope.rows?.length===0&&<p>{l('لا توجد حسابات مؤهلة للإدخال الآن.','No eligible accounts for entry now.')}</p>}
   {scope.rows?.map((row)=>{
    const v=draft[row.key]??empty;return <fieldset key={row.key} className="space-y-2 rounded border p-3" disabled={busy}>
     <legend className="font-bold">{row.branch_name} · {row.account_label} · {row.currency}{row.account_scope==='organization'?' · '+l('حساب المؤسسة','Organization account'):''}</legend>
     <label>{l('اختيار المالك','Owner choice')} <select value={v.mode} aria-label={l('اختيار المالك','Owner choice')+' '+row.account_label} onChange={e=>edit(row.key,{mode:e.target.value as Draft['mode'],amount:'',reference:'',date:scope.opening_date!})}>
      <option value="">{l('لم يتم الاختيار','Not selected')}</option><option value="document_candidate">{l('رصيد مثبت بمستند','Documented amount')}</option><option value="unavailable">{l('المستند غير متاح','Document unavailable')}</option>
      {row.zero_eligible&&<option value="new_reporting_zero">{l('بداية بصفر للرصيد الجديد المفقود','Start missing new reporting balance at zero')}</option>}
     </select></label>
     {v.mode==='document_candidate'&&<div className="flex flex-wrap gap-3">
      <label>{l('المبلغ الفعلي','Actual amount')} <input className="rounded border p-2 w-36" inputMode="decimal" value={v.amount} onChange={e=>edit(row.key,{amount:e.target.value})}/></label>
      <label>{l('تاريخ المستند','Document date')} <input type="date" className="rounded border p-2" min={to} max={scope.opening_date} value={v.date} onChange={e=>edit(row.key,{date:e.target.value})}/></label>
      <label>{l('مرجع الجرد / كشف البنك','Count or statement reference')} <input className="rounded border p-2" maxLength={80} value={v.reference} onChange={e=>edit(row.key,{reference:e.target.value})}/></label>
     </div>}
     {v.mode==='new_reporting_zero'&&<p>{l('صفر مقترح للتقارير الجديدة فقط، ليس إثباتًا لرصيد تاريخي أو تصفيرًا فعليًا. المديونيات والمخزون المسجلان محفوظان.','Proposed zero for new reporting only, not historical evidence or a physical reset. Recorded debt and stock remain intact.')}</p>}
    </fieldset>;
   })}
   <button type="button" className="rounded bg-ui-primary px-3 py-2 text-ui-primary-fg" disabled={busy||!build()} onClick={()=>void save()}>{l('حفظ المقترح فقط','Save proposal only')}</button>
   {saved&&<p role="status">{l('تم حفظ المقترح، دون تعديل رصيد أو إغلاق فترة.','Proposal saved; no balance changed or period sealed.')} {saved.count} · {saved.reference}</p>}
  {scope.scope_digest&&<OwnerCardSettlementCandidates key={scope.scope_digest} branch={branch} from={from} to={to} ar={ar} accountScopeDigest={scope.scope_digest}/>}
  </>}
 </section>;
}
