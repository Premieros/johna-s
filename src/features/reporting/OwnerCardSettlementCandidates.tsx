import {useEffect,useRef,useState} from 'react';
import {accounting} from '@/api';
import type {FiscalCardSettlementInput,FiscalCardSettlementMode,FiscalCardSettlementSave,FiscalCardSettlementScope,FiscalCardSettlementScopeMode} from '@/api/domains/accounting';
type ProviderDraft={label:string;amount:string;date:string;reference:string};
type Draft={mode:FiscalCardSettlementMode|'';all:boolean;providers:ProviderDraft[];date:string;reference:string};
const blank=(date=''):Draft=>({mode:'',all:false,providers:[{label:'',amount:'',date,reference:''}],date,reference:''});
const digest=/^[0-9a-f]{32}$/;
const short=(value:string,max:number)=>value.trim().length>0&&value.trim().length<=max&&!value.includes('@')&&!value.includes('://')&&!Array.from(value).some(c=>c.charCodeAt(0)<32||c.charCodeAt(0)===127)&&!(/\d{10,}/.test(value.replace(/[\s-]/g,'')));
const safe=(x:{proposal_only?:boolean;operational_balance_changed?:boolean;period_sealed?:boolean;historically_certified?:boolean})=>x.proposal_only===true&&x.operational_balance_changed===false&&x.period_sealed===false&&x.historically_certified===false;
export function OwnerCardSettlementCandidates({branch,from,to,ar,accountScopeDigest}:{branch:string;from:string;to:string;ar:boolean;accountScopeDigest:string}){
 const l=(a:string,b:string)=>ar?a:b;
 const [scope,setScope]=useState<FiscalCardSettlementScope|null>(null),[mode,setMode]=useState<FiscalCardSettlementScopeMode>('branches'),[draft,setDraft]=useState<Record<string,Draft>>({});
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[saved,setSaved]=useState<FiscalCardSettlementSave|null>(null);
 const life=useRef(0),ctrl=useRef<AbortController|null>(null),request=useRef<string|null>(null);
 useEffect(()=>()=>{life.current++;ctrl.current?.abort();},[]);
 function invalidate(){request.current=null;setSaved(null);setError('');}
 function edit(key:string,patch:Partial<Draft>){invalidate();setDraft(old=>({...old,[key]:{...blank(scope?.opening_date),...old[key],...patch}}));}
 function editProvider(key:string,index:number,patch:Partial<ProviderDraft>){
  const d=draft[key]??blank(scope?.opening_date);edit(key,{providers:d.providers.map((p,i)=>i===index?{...p,...patch}:p)});
 }
 function begin(){const n=++life.current;ctrl.current?.abort();const c=new AbortController();ctrl.current=c;setBusy(true);setError('');setSaved(null);return {n,c};}
 function valid(s:FiscalCardSettlementScope|null|undefined){
  return !!s?.success&&safe(s)&&s.provider_population_recorded_in_system===false&&s.account_scope_digest===accountScopeDigest&&typeof s.scope_digest==='string'&&digest.test(s.scope_digest)
   &&typeof s.opening_date==='string'&&Date.parse(s.opening_date)-Date.parse(to)===86400000&&Array.isArray(s.branches)&&s.branches.length>0&&s.branches.length<=100
   &&new Set(s.branches.map(x=>x.key)).size===s.branches.length&&s.branches.every(x=>digest.test(x.key)&&typeof x.branch_id==='string'&&typeof x.label==='string'&&typeof x.eligible==='boolean'&&(!x.eligible||typeof x.currency==='string'&&/^[A-Z]{3}$/.test(x.currency)))
   &&(!s.organization_row||digest.test(s.organization_row.key)&&s.organization_row.eligible===true&&typeof s.organization_row.currency==='string'&&/^[A-Z]{3}$/.test(s.organization_row.currency));
 }
 async function load(){
  const {n,c}=begin();
  try{
   const r=await accounting.getOwnerPeriodCardSettlementCandidates({p_branch_id:branch,p_from_date:from,p_to_date:to},c.signal);
   if(n!==life.current)return;
   if(r.error||!valid(r.data)){setScope(null);setDraft({});setError(l('تعذر قراءة نطاق البطاقات. أعد قراءة الحسابات والإقفالات.','Could not read the card scope. Reload the accounts and closings.'));return;}
   const value=r.data!,restored:Record<string,Draft>={};
   const keys=new Set([...(value.branches??[]).map(x=>x.key),...(value.organization_row?[value.organization_row.key]:[])]);
   if(value.latest?.scope_current===true&&Array.isArray(value.latest.choices)){
    for(const x of value.latest.choices){
     if(!keys.has(x.key))continue;
     if(x.mode==='statements'&&x.all_providers===true&&Array.isArray(x.providers)&&x.providers.length&&x.providers.length<=20&&x.providers.every(p=>typeof p.provider_label==='string'&&Number.isFinite(p.amount)&&typeof p.document_date==='string'&&typeof p.reference==='string'))restored[x.key]={...blank(value.opening_date),mode:x.mode,all:true,providers:x.providers.map(p=>({label:p.provider_label,amount:String(p.amount),date:p.document_date,reference:p.reference}))};
     else if(x.mode==='documented_none'&&x.all_providers===true&&typeof x.document_date==='string'&&typeof x.reference==='string')restored[x.key]={...blank(value.opening_date),mode:x.mode,all:true,date:x.document_date,reference:x.reference};
     else if(x.mode==='unavailable')restored[x.key]={...blank(value.opening_date),mode:x.mode};
    }
   }
   setMode(value.latest?.scope_current===true&&value.latest.scope_mode==='organization'&&value.organization_row?'organization':'branches');setScope(value);setDraft(restored);request.current=null;
  }catch{if(n===life.current){setScope(null);setError(l('تعذر قراءة نطاق البطاقات.','Could not read the card scope.'));}}
  finally{if(n===life.current)setBusy(false);}
 }
 const rows=mode==='organization'?(scope?.organization_row?[scope.organization_row]:[]):scope?.branches??[];
 const dates=[to,scope?.opening_date];
 function build(){
  const choices:Record<string,FiscalCardSettlementInput>={};
  for(const row of rows){
   const x=draft[row.key];if(!x?.mode)continue;
   if(x.mode==='unavailable'){choices[row.key]={mode:'unavailable'};continue;}
   if(!row.eligible||!x.all)return null;
   if(x.mode==='documented_none'){
    if(!dates.includes(x.date)||!short(x.reference,80))return null;
    choices[row.key]={mode:x.mode,all_providers:true,document_date:x.date,reference:x.reference.trim()};
   }else if(x.mode==='statements'){
    if(!x.providers.length||x.providers.length>20||new Set(x.providers.map(p=>p.label.trim().toLowerCase())).size!==x.providers.length||
     x.providers.some(p=>!short(p.label,50)||!short(p.reference,80)||!dates.includes(p.date)||!(/^-?\d+(\.\d{1,2})?$/.test(p.amount))||!Number.isFinite(Number(p.amount))||Math.abs(Number(p.amount))>999999999999.99))return null;
    choices[row.key]={mode:x.mode,all_providers:true,providers:x.providers.map(p=>({provider_label:p.label.trim(),amount:Number(p.amount),document_date:p.date,reference:p.reference.trim()}))};
   }else return null;
  }
  return Object.keys(choices).length?choices:null;
 }
 async function save(){
  const choices=build();if(!scope?.scope_digest||!choices||busy)return;
  const {n,c}=begin();
  try{
   request.current??=crypto.randomUUID();
   const r=await accounting.saveOwnerPeriodCardSettlementCandidates({p_branch_id:branch,p_from_date:from,p_to_date:to,p_scope_digest:scope.scope_digest,p_request_id:request.current,p_scope_mode:mode,p_choices:choices},c.signal);
   if(n!==life.current)return;
   const docs=Object.values(choices).filter(x=>x.mode!=='unavailable').length;
   if(r.error||!r.data?.success||!safe(r.data)||r.data.scope_digest!==scope.scope_digest||typeof r.data.reference!=='string'||r.data.documented_count!==docs||r.data.expected_count!==rows.length||r.data.scope_complete!==(docs===rows.length)){
    const stale=r.data?.error==='OWNER_CARD_SCOPE_CHANGED';if(stale){setScope(null);setDraft({});request.current=null;}
    setError(stale?l('تغير نطاق الإقفالات أو الحسابات. أعد القراءة قبل الحفظ.','Closing or account scope changed. Reload before saving.'):l('لم يحفظ المقترح. راجع المستندات وأعد المحاولة.','Proposal was not saved. Review documents and retry.'));return;
   }
   setSaved(r.data);
  }catch{if(n===life.current)setError(l('لم يتأكد الحفظ. أعد المحاولة بنفس الإدخال.','Save not confirmed. Retry the same entries.'));}
  finally{if(n===life.current)setBusy(false);}
 }
 return <section className="space-y-3 border-t border-ui-border pt-4" data-testid="owner-card-settlement-candidates">
  <h4 className="font-bold">{l('أرصدة البطاقات غير المحصلة عند نهاية الفترة','Unsettled card balances at period boundary')}</h4>
  <p>{l('لا تدخل إجمالي مبيعات الفيزا؛ أدخل فقط ما لم يُحوّل للبنك أو ما بقي مستحقًا، من كشف مزود الدفع الفعلي. إذا أثبتت المستندات عدم وجود مبالغ معلقة، اختر «لا يوجد مثبت».','Do not enter total card sales; enter only actual unpaid or outstanding amounts from payment-provider statements. If documents confirm nothing is outstanding, select “Documented none”.')}</p>
  <button type="button" className="rounded border px-3 py-2" disabled={busy} onClick={()=>void load()}>{l('قراءة نطاق تسويات البطاقات','Load card settlement scope')}</button>
  {error&&<p role="alert">{error}</p>}
  {scope&&<>
   <p>{l('تاريخ الحد الفاصل','Boundary date')}: {to} / {scope.opening_date}</p>
   {scope.latest?.scope_current===false&&<p role="alert">{l('المقترح السابق لنطاق مختلف؛ لن يُطبق تلقائيًا.','A prior proposal has a different scope; it is not applied automatically.')}</p>}
   {scope.organization_row&&(scope.branches?.length??0)>1&&<label>{l('نطاق كشف مزود الدفع','Provider statement scope')} <select disabled={busy} value={mode} onChange={e=>{invalidate();setMode(e.target.value as FiscalCardSettlementScopeMode);}}>
    <option value="branches">{l('كشوف منفصلة للفروع','Separate branch statements')}</option>
    <option value="organization">{l('كشف شامل للمؤسسة دون تكرار','One combined organization statement')}</option>
   </select></label>}
   {rows.map(row=>{
    const v=draft[row.key]??blank(scope.opening_date),label=row.label??l('المؤسسة بالكامل','Whole organization');
    return <fieldset key={row.key} className="space-y-2 rounded border p-3" disabled={busy}>
     <legend className="font-bold">{label} · {row.currency??l('عملة غير مثبتة','Currency unavailable')}</legend>
     <label>{l('حالة المستند','Evidence status')} <select value={v.mode} aria-label={l('حالة مستند البطاقات','Card evidence status')+' '+label} onChange={e=>edit(row.key,{...blank(scope.opening_date),mode:e.target.value as Draft['mode']})}>
      <option value="">{l('لم يتم الاختيار','Not selected')}</option>
      {row.eligible&&<><option value="statements">{l('كشوف مزودي الدفع','Provider statements')}</option><option value="documented_none">{l('لا يوجد مثبت','Documented none')}</option></>}
      <option value="unavailable">{l('المستند غير متاح','Document unavailable')}</option>
     </select></label>
     {v.mode==='statements'&&<>
      {v.providers.map((p,i)=><div key={i} className="flex flex-wrap items-end gap-3 border-b border-ui-border pb-2">
       <label>{l('اسم مزود الدفع المختصر','Short provider label')} <input className="rounded border p-2 w-44" maxLength={50} value={p.label} onChange={e=>editProvider(row.key,i,{label:e.target.value})}/></label>
       <label>{l('المبلغ غير المحصل','Unsettled amount')} <input className="rounded border p-2 w-36" inputMode="decimal" value={p.amount} onChange={e=>editProvider(row.key,i,{amount:e.target.value})}/></label>
       <label>{l('تاريخ المستند','Document date')} <input type="date" className="rounded border p-2" min={to} max={scope.opening_date} value={p.date} onChange={e=>editProvider(row.key,i,{date:e.target.value})}/></label>
       <label>{l('مرجع المستند الداخلي','Internal statement reference')} <input className="rounded border p-2" maxLength={80} value={p.reference} onChange={e=>editProvider(row.key,i,{reference:e.target.value})}/></label>
       {v.providers.length>1&&<button type="button" className="rounded border px-3 py-2" onClick={()=>edit(row.key,{providers:v.providers.filter((_,index)=>index!==i)})}>{l('إزالة','Remove')}</button>}
      </div>)}
      <button type="button" className="rounded border px-3 py-2" disabled={v.providers.length>=20} onClick={()=>edit(row.key,{providers:[...v.providers,{label:'',amount:'',date:scope.opening_date!,reference:''}]})}>{l('إضافة مزود دفع','Add payment provider')}</button>
     </>}
     {v.mode==='documented_none'&&<div className="flex flex-wrap gap-3">
      <label>{l('تاريخ مستند عدم وجود مبالغ','None-confirming document date')} <input type="date" className="rounded border p-2" min={to} max={scope.opening_date} value={v.date} onChange={e=>edit(row.key,{date:e.target.value})}/></label>
      <label>{l('مرجع إثبات عدم وجود مبالغ','Documented-none reference')} <input className="rounded border p-2" maxLength={80} value={v.reference} onChange={e=>edit(row.key,{reference:e.target.value})}/></label>
     </div>}
     {(v.mode==='statements'||v.mode==='documented_none')&&<label className="flex gap-2"><input type="checkbox" checked={v.all} onChange={e=>edit(row.key,{all:e.target.checked})}/>{l('راجعت جميع مزودي الدفع لهذا النطاق دون تكرار أي مبلغ، حسب المستندات الفعلية.','I reviewed all payment providers for this scope without double-counting, using the actual documents.')}</label>}
    </fieldset>;
   })}
   <button type="button" className="rounded bg-ui-primary px-3 py-2 text-ui-primary-fg" disabled={busy||!build()} onClick={()=>void save()}>{l('حفظ مستندات البطاقات كمقترح فقط','Save card evidence proposal only')}</button>
   {saved&&<p role="status">{l('حُفظ مقترح مستندات البطاقات دون تغيير الرصيد أو إغلاق الفترة.','Card evidence proposal saved; no balance changed or period sealed.')} {saved.documented_count}/{saved.expected_count}</p>}
  </>}
 </section>;
}
