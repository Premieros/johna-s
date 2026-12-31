import { useState } from 'react';
import { addIsoDays } from '@/lib/businessTime';

const moneyCategories=[
 {id:'cash',ar:'نقدي الفرع',en:'Branch cash'},
 {id:'bank',ar:'البنك',en:'Bank'},
 {id:'card',ar:'فيزا لم تُسوَّ',en:'Unsettled card'},
] as const;
const preserved=[
 {ar:'مديونيات العملاء والموظفين',en:'Customer and employee receivables'},
 {ar:'مديونيات الموردين',en:'Supplier payables'},
 {ar:'المخزون بكل صنف ودفعة ووحدة',en:'Inventory per item, batch and unit'},
 {ar:'التحويلات والمخزون بالطريق',en:'Transfers and inventory in transit'},
 {ar:'الخزنة الرئيسية والحسابات',en:'Main treasury and accounts'},
] as const;
type MoneyCategory=typeof moneyCategories[number]['id'];
export type ProspectiveOpeningMode=''|'carried_known'|'owner_adjusted'|'default_zero_unverified';
type Choice={mode:ProspectiveOpeningMode;value:string;reason:string};
type Assessment={status:'not_assessed'|'assessed_missing'|'assessed_known';historical_amount:number|null;source_reference:string|null};
const unknown:Assessment={status:'not_assessed',historical_amount:null,source_reference:null};
const empty:Choice={mode:'',value:'',reason:''};
const asObject=(v:unknown):Record<string,unknown>|null=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:null;

export function proposedMinor(value:string):number|null {
 if(!/^-?\d{1,12}(?:\.\d{1,2})?$/.test(value.trim()))return null;
 const [whole,fraction='']=value.trim().replace(/^-/,'').split('.');
 const n=Number(whole)*100+Number(fraction.padEnd(2,'0'));
 return Number.isSafeInteger(n)?(value.trim().startsWith('-')?-n:n):null;
}
function clock(time:string|null):{normalized:string;seconds:number}|null{
 if(!time)return null;
 const m=/^(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,6})?)?$/.exec(time);
 if(!m||Number(m[1])>23||Number(m[2])>59||Number(m[3]??0)>59)return null;
 return {normalized:m[1]+':'+m[2]+':'+(m[3]??'00')+(m[4]??''),seconds:Number(m[1])*3600+Number(m[2])*60+Number(m[3]??0)+Number(m[4]??0)};
}
/** Present CURRENT configured local date/time only. Not historical cutoff proof. */
export function prospectiveConfiguredCutoff(day:string,mode:string|null,start:string|null,end:string|null):string|null {
 if(mode!=='fixed_time'||!/^\d{4}-\d{2}-\d{2}$/.test(day))return null;
 const parsed=new Date(day+'T12:00:00Z');
 if(!Number.isFinite(parsed.getTime())||parsed.toISOString().slice(0,10)!==day)return null;
 const a=clock(start),b=clock(end);
 if(!a||!b)return null;
 return (b.seconds<=a.seconds?addIsoDays(day,1):day)+' '+b.normalized;
}
/** Shape of the future PRIVATE preparation observation. Current app has no
 * endpoint/grant to this source; the caller passes null in current runtime.
 * Exact scoped synthetic observations exercise the presentation in tests.
 */
export function prospectiveAssessments(raw:unknown,branch:string,periodEnd:string):Record<MoneyCategory,Assessment>{
 const result={cash:unknown,bank:unknown,card:unknown};
 const root=asObject(raw);
 const scope=asObject(root?.branches);
 const b=asObject(scope?.[branch]);
 if(root?.success!==true||root.ready!==false||root.observed_only!==true||root.through_date!==periodEnd
  ||b?.branch_id!==branch||typeof b.prepared_capture_id!=='string'||!b.prepared_capture_id
  ||!Number.isSafeInteger(b.evidence_revision)||Number(b.evidence_revision)<0)return result;
 const assessed=asObject(b.opening_assessments);
 for(const {id} of moneyCategories){
  const a=asObject(assessed?.[id]);
  if(a?.status==='assessed_known'&&typeof a.historical_amount==='number'&&Number.isFinite(a.historical_amount)&&Number.isSafeInteger(Math.round(a.historical_amount*100))
   &&typeof a.source_reference==='string'&&a.source_reference.trim()){
    result[id]={status:a.status,historical_amount:a.historical_amount,source_reference:a.source_reference};
  }else if(a?.status==='assessed_missing'&&a.historical_amount===null&&a.source_reference===null){
    result[id]={status:a.status,historical_amount:null,source_reference:null};
  }
 }
 return result;
}
export function ProspectiveOpeningDraft({branch,periodEnd,currency,ar,observation=null}:{
 branch:string;periodEnd:string;currency:string|null;ar:boolean;observation?:unknown;
}){
 const assessed=prospectiveAssessments(observation,branch,periodEnd);
 const selected=asObject(asObject(asObject(observation)?.branches)?.[branch]);
 return <OpeningTable key={JSON.stringify([branch,periodEnd,currency,selected?.prepared_capture_id,selected?.evidence_revision,assessed])} assessed={assessed} currency={currency} ar={ar}/>;
}
function OpeningTable({assessed,currency,ar}:{assessed:Record<MoneyCategory,Assessment>;currency:string|null;ar:boolean}){
 const [choices,setChoices]=useState<Partial<Record<MoneyCategory,Choice>>>({});
 const money=(v:number)=>new Intl.NumberFormat(ar?'ar-EG-u-nu-latn':'en',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v)+(currency?' '+currency:(ar?' (العملة غير متاحة)':' (currency unavailable)'));
 function change(id:MoneyCategory,patch:Partial<Choice>){setChoices(old=>({...old,[id]:{...(old[id]??empty),...patch}}));}
 return <section className="space-y-3" data-testid="prospective-opening-draft">
  <h3 className="font-bold">{ar?'اقتراح افتتاح التقارير الجديدة فقط':'Proposed new reporting opening only'}</h3>
  <p>{ar?'لا تُعدّل هذه الاختيارات أي رصيد فعلي أو تقرير قديم. غياب الإثبات التاريخي لا يعني أن الرصيد الحقيقي صفر.':'These choices change neither an operational holding nor any original report. Missing historical evidence does not establish a real zero balance.'}</p>
  <div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-sm"><thead className="bg-ui-page-alt"><tr>{(ar?['البند','الإثبات التاريخي','اختيار المالك','افتتاح التقرير المقترح','السبب','مرجع الإثبات']:['Item','Historical evidence','Owner choice','Proposed reporting opening','Reason','Evidence reference']).map(h=><th key={h} className="p-3 text-start">{h}</th>)}</tr></thead>
  <tbody>{moneyCategories.map(cat=>{
   const a=assessed[cat.id],known=a.status==='assessed_known',c=choices[cat.id]??empty;
   const mode=(known&&c.mode==='default_zero_unverified')||(!known&&(c.mode==='carried_known'||c.mode==='owner_adjusted'))?'':c.mode;
   return <tr key={cat.id} className="border-t border-ui-border"><th scope="row" className="p-3 text-start">{ar?cat.ar:cat.en}</th>
    <td className="p-3">{known?<>{new Intl.NumberFormat(ar?'ar-EG-u-nu-latn':'en',{minimumFractionDigits:2,maximumFractionDigits:2}).format(a.historical_amount!)} · {ar?'عملة الإثبات غير مؤكدة':'source currency not verified'}</>:a.status==='assessed_missing'?(ar?'الإثبات التاريخي مفقود':'Historical evidence missing'):(ar?'الإثبات لم يُراجع':'Historical evidence not assessed')}</td>
    <td className="p-3"><select aria-label={(ar?cat.ar:cat.en)+' '+(ar?'اختيار':'choice')} value={mode} className="rounded border border-ui-border bg-ui-surface p-2" onChange={e=>{
     const next=e.target.value as ProspectiveOpeningMode;
     if((next==='carried_known'||next==='owner_adjusted')&&!known||next==='default_zero_unverified'&&known)return;
     change(cat.id,{mode:next,value:''});
    }}>
     <option value="">{ar?'اختر':'Choose'}</option>
     <option value="carried_known" disabled={!known}>{ar?'ترحيل الرصيد المثبت':'Carry evidenced amount'}</option>
     <option value="owner_adjusted" disabled={!known}>{ar?'تعديل افتتاح التقرير':'Adjust reporting opening'}</option>
     <option value="default_zero_unverified" disabled={known}>{ar?'صفر عند غياب الإثبات (اقتراح)':'Zero if evidence missing (proposal)'}</option>
    </select></td>
    <td className="p-3">{mode==='carried_known'&&known?money(a.historical_amount!):mode==='owner_adjusted'&&known?
     <input inputMode="decimal" value={c.value} aria-label={(ar?cat.ar:cat.en)+' '+(ar?'مقترح':'proposal')} onChange={e=>change(cat.id,{value:e.target.value})} aria-invalid={c.value!==''&&proposedMinor(c.value)===null} className="w-32 rounded border border-ui-border p-2"/>:
     mode==='default_zero_unverified'?<>{money(0)} · {a.status==='not_assessed'?(ar?'مشروط بتقييم الإثبات':'Conditional on evidence assessment'):(ar?'افتتاح تقرير فقط':'Reporting opening only')}</>:(ar?'غير متاح':'Unavailable')}</td>
    <td className="p-3"><input value={c.reason} disabled={!mode} aria-label={(ar?cat.ar:cat.en)+' '+(ar?'سبب':'reason')} onChange={e=>change(cat.id,{reason:e.target.value})} className="w-44 rounded border border-ui-border p-2"/></td>
    <td className="p-3">{a.source_reference??(ar?'غير متاح':'Unavailable')}</td>
   </tr>;
  })}</tbody></table></div>
  <p className="text-sm">{ar?'الاختيارات محلية للمعاينة فقط، ولم يُحفظ أو يُعتمد أي اقتراح.':'Choices are local review only; no proposal is saved or approved.'}</p>
  <div className="rounded border border-ui-border p-3" data-testid="prospective-preserved-obligations">
   <h3 className="font-bold">{ar?'أرصدة والتزامات محفوظة ولا تُصفّر':'Holdings and obligations preserved, never reset'}</h3>
   <ul className="list-disc ps-5">{preserved.map(item=><li key={item.en}>{ar?item.ar:item.en}</li>)}</ul>
   <p>{ar?'تستمر الالتزامات الحقيقية وتُثبت التسويات بحركة صحيحة في الفترة الجديدة مع الحفاظ على المصادر القديمة. لا توجد خيارات حذف أو تصفير لهذه الأرصدة.':'Real obligations continue; their settlements must be posted in the new period while preserving original sources. There is no reset or deletion option for these holdings.'}</p>
  </div>
 </section>;
}
