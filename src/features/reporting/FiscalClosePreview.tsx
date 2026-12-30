import { useEffect, useRef, useState } from 'react';
import { accounting } from '@/api';
import { useAuth } from '@/context/AuthContext';
import { useLanguage } from '@/context/LanguageContext';
import { useSettings } from '@/context/SettingsContext';
import { useBranches } from '@/hooks/useBranches';
import { useCan } from '@/lib/permissions';

export type CarryDecision = '' | 'keep' | 'revise' | 'zero';
export function proposedMinor(value: string): number | null {
  if (!/^-?\d{1,12}(?:\.\d{1,2})?$/.test(value.trim())) return null;
  const [whole, fraction=''] = value.trim().replace(/^-/, '').split('.');
  const n=Number(whole)*100+Number(fraction.padEnd(2,'0'));
  return Number.isSafeInteger(n) ? (value.trim().startsWith('-') ? -n : n) : null;
}
type CloseResult=NonNullable<Awaited<ReturnType<typeof accounting.getBranchTreasuryFinalCloses>>['data']>;
type CloseRow=NonNullable<CloseResult['rows']>[number];
export function savedYearEvidence(data: CloseResult | null, branch: string): CloseRow | null {
  if (!data?.success || data.branch_id!==branch || !Array.isArray(data.rows)) return null;
  const matches=data.rows.filter(row=>row.kind==='close'&&row.business_date==='2026-12-31'&&row.daily_close_id);
  return matches.length===1?matches[0]:null;
}
const categories=[
 {id:'cash',ar:'نقدي الفرع',en:'Branch cash'},
 {id:'bank',ar:'البنك',en:'Bank'},
 {id:'card',ar:'فيزا لم تُسوَّ',en:'Unsettled card'},
 {id:'receivable',ar:'مديونيات العملاء والموظفين',en:'Customer and employee receivables'},
 {id:'payable',ar:'مديونيات الموردين',en:'Supplier payables'},
 {id:'stock',ar:'المخزون (لكل صنف ودفعة ووحدة)',en:'Inventory (per item, batch, unit)'},
 {id:'transit',ar:'تحويلات ومخزون بالطريق',en:'Transfers and stock in transit'},
 {id:'main',ar:'الخزنة الرئيسية',en:'Main treasury'},
 {id:'accounts',ar:'الحسابات والأرصدة الختامية',en:'Accounts and closing balances'},
] as const;
type Category=typeof categories[number]['id'];
type Choice={decision:CarryDecision;value:string;reason:string;evidence:string};
const initial:Choice={decision:'',value:'',reason:'',evidence:''};

/** Preview-only. Role display narrows UI; existing RPC permissions remain authoritative.
 * No confirmation/commit API exists in this draft. No new grants or reads across branches.
 */
export function FiscalClosePreview({branch}: {branch:string|null}) {
 const {user}=useAuth(); const {lang}=useLanguage(); const ar=lang==='ar';
 const can=useCan();
 const permitted=user?.role==='owner'&&user.is_active===true&&can('history.unlimited')&&can('reports.financial')&&can('accounts.view')&&can('accounting.reconciliation.manage');
 if(!permitted)return null;
 return <OwnerPreview branch={branch} userId={user?.id??''} ar={ar}/>;
}
function OwnerPreview({branch,userId,ar}:{branch:string|null;userId:string;ar:boolean}){
 const {branches}=useBranches(); const {branchSettingsMap,effectiveSettings}=useSettings();
 const selected=branch?branches.find(b=>b.id===branch):undefined;
 return <Preview key={JSON.stringify([userId,branch,selected?.id,selected?.organization_id,ar])} branch={selected?.id??null} name={selected?.name??null} currency={selected?effectiveSettings(selected.id)?.currency??null:null} cutoff={selected?branchSettingsMap[selected.id]?.business_day_end??null:null} mode={selected?branchSettingsMap[selected.id]?.business_day_mode??null:null} ar={ar}/>;
}
function Preview({branch,name,currency,cutoff,mode,ar}:{branch:string|null;name:string|null;currency:string|null;cutoff:string|null;mode:string|null;ar:boolean}){
 const [open,setOpen]=useState(false);const [busy,setBusy]=useState(false);
 const [status,setStatus]=useState<'idle'|'unavailable'|'missing'|'saved'>('idle');
 const [record,setRecord]=useState<CloseRow|null>(null);const [choices,setChoices]=useState<Partial<Record<Category,Choice>>>({});
 const revision=useRef(0);
 useEffect(()=>()=>{revision.current++},[]);
 async function load(){
  if(!branch||busy)return;
  const token=++revision.current;setBusy(true);setRecord(null);setStatus('idle');
  try {
   const response=await accounting.getBranchTreasuryFinalCloses({p_branch_id:branch,p_limit:365});
   if(token!==revision.current)return;
   if(response.error||!response.data?.success||response.data.branch_id!==branch){setStatus('unavailable');return;}
   const row=savedYearEvidence(response.data,branch);setRecord(row);setStatus(row?'saved':'missing');
  }catch{if(token===revision.current)setStatus('unavailable');}
  finally{if(token===revision.current)setBusy(false);}
 }
 function change(id:Category,patch:Partial<Choice>){setChoices(old=>({...old,[id]:{...(old[id]??initial),...patch}}));}
 const money=(v:number|null|undefined)=>typeof v==='number'&&Number.isFinite(v)&&currency?new Intl.NumberFormat(ar?'ar-EG-u-nu-latn':'en',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v)+' '+currency:(ar?'غير متاح':'Unavailable');
 return <section className="space-y-3 rounded border border-ui-border bg-ui-surface p-4" data-testid="annual-close-preview">
   <button type="button" className="rounded border border-ui-border px-4 py-2 font-bold" onClick={()=>setOpen(v=>!v)}>{ar?'معاينة إغلاق الفترة وبدء سنة جديدة':'Preview fiscal close and new year'}</button>
   {open&&<>
    <p role="alert" className="rounded bg-ui-warning-soft p-3">{ar?'معاينة 2026 ← 2027 فقط. لا تُحفظ المقترحات، ولا يمكن إغلاق الفترة من هذه النسخة. لا تُعتبر القفلات القديمة رصيدًا افتتاحيًا مؤكدًا.':'2026 → 2027 preview only. Proposals are not saved and closing is unavailable in this version. Historic closes do not establish a verified opening.'}</p>
    <p>{ar?'الفرع:':'Branch:'} {name??(ar?'اختر فرعًا مصرحًا به':'Select an authorized branch')} · {ar?'عملة العرض:':'Currency:'} {currency??(ar?'غير متاحة':'Unavailable')}</p>
    <p>{ar?'نهاية يوم العمل حسب الإعداد الحالي:':'Current configured day cutoff:'} {mode==='fixed_time'&&cutoff?cutoff:(ar?'تحتاج تحقق':'Needs verification')} · {ar?'لا تعتبر التوقيت الحالي دليلاً على قفلة السنة.':'Current cutoff is not year-close evidence.'}</p>
    <button type="button" onClick={()=>void load()} disabled={!branch||busy} className="rounded border border-ui-border px-4 py-2 font-bold disabled:opacity-50">{busy?(ar?'جارٍ التحميل…':'Loading…'):(ar?'عرض قفلة 31/12/2026 المحفوظة':'Read saved 2026-12-31 close')}</button>
    {status==='missing'&&<p role="alert">{ar?'لا توجد قفلة 31/12/2026 ضمن النتائج المسترجعة؛ الرصيد غير مؤكد.':'No 2026-12-31 close in returned results; balance is unverified.'}</p>}
    {status==='unavailable'&&<p role="alert">{ar?'تعذر قراءة المصدر المصرح به. لا تُستخدم أي أرقام بديلة.':'Authorized source unavailable. No substitute values used.'}</p>}
    {record&&<div className="rounded border border-ui-border p-3"><p>{ar?'أرقام اليوم المحفوظة (ليست أرصدة افتتاحية معتمدة):':'Saved daily amounts (not verified opening balances):'} {record.business_date}</p><p>{ar?'صافي النقدي':'Net cash'}: {money(record.cash_after_outflows)} · {ar?'الفيزا المسجلة باليوم':'Recorded daily card'}: {money(record.card)}</p></div>}
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><thead className="bg-ui-page-alt"><tr>{(ar?['البند','الرصيد المؤكد آخر 2026','الاختيار','المقترح أول 2027','الفرق','السبب','مرجع الإثبات']:['Item','Verified 2026 ending','Choice','Proposed 2027 opening','Difference','Reason','Evidence reference']).map(h=><th key={h} className="p-3 text-start">{h}</th>)}</tr></thead>
    <tbody>{categories.map(cat=>{const c=choices[cat.id]??initial;const editable=cat.id==='cash'||cat.id==='bank';const p=c.decision==='zero'?0:c.decision==='revise'?proposedMinor(c.value):null;return <tr key={cat.id} className="border-t border-ui-border"><th scope="row" className="p-3 text-start">{ar?cat.ar:cat.en}</th><td className="p-3">{ar?'غير مؤكد':'Unverified'}</td><td className="p-3"><select aria-label={(ar?cat.ar:cat.en)+' '+(ar?'اختيار':'choice')} value={c.decision} onChange={e=>change(cat.id,{decision:e.target.value as CarryDecision})} className="rounded border border-ui-border bg-ui-surface p-2"><option value="">{ar?'اختر':'Choose'}</option><option value="keep">{ar?'استمرار':'Keep'}</option><option value="revise">{ar?'تعديل':'Revise'}</option><option value="zero">{ar?'بداية بصفر':'Start at zero'}</option></select></td><td className="p-3">{editable&&c.decision==='revise'?<input inputMode="decimal" value={c.value} aria-label={(ar?cat.ar:cat.en)+' '+(ar?'مقترح':'proposal')} onChange={e=>change(cat.id,{value:e.target.value})} aria-invalid={c.value!==''&&p===null} className="w-32 rounded border border-ui-border p-2" />:editable&&p===0?money(0):(ar?'يحتاج تفاصيل المصدر':'Needs source details')}</td><td className="p-3">{ar?'غير متاح دون أصل مؤكد':'Unavailable without verified original'}</td><td className="p-3"><input aria-label={(ar?cat.ar:cat.en)+' '+(ar?'سبب':'reason')} value={c.reason} onChange={e=>change(cat.id,{reason:e.target.value})} className="w-44 rounded border border-ui-border p-2"/></td><td className="p-3"><input aria-label={(ar?cat.ar:cat.en)+' '+(ar?'إثبات':'evidence')} value={c.evidence} onChange={e=>change(cat.id,{evidence:e.target.value})} className="w-44 rounded border border-ui-border p-2"/></td></tr>})}</tbody></table></div>
    <p>{ar?'البدء بصفر أو التعديل مجرد اقتراح. لا يمحو مخزونًا أو دينًا أو حركة بنكية، ويلزم إثبات وتسوية منفصلة.':'Zero or revise is only a proposal; it never erases stock, debt, or bank movements and requires separate reconciled evidence.'}</p>
    <p role="alert">{ar?'الإغلاق الشامل متوقف: يلزم اكتمال إقفالات كل الفروع، إثبات الأرصدة والمخزون والمديونيات والعمليات المفتوحة، والصلاحية الفعلية للإغلاق.':'Full close blocked: all branch closes, verified balances, stock, obligations, outstanding operations and actual close authorization are required.'}</p>
    <button type="button" disabled className="rounded bg-ui-primary px-4 py-2 text-ui-primary-fg opacity-50">{ar?'اعتماد الإغلاق (غير متاح)':'Confirm close (unavailable)'}</button>
   </>}
 </section>;
}
