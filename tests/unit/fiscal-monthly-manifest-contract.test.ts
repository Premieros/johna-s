import { describe, expect, it } from 'vitest';

// Test-only future acceptance model. Not imported by the application. The
// injected dates, receipts and actor are synthetic premises, not auth or ledger proof.
type Kind='MONTH'|'YEAR';
type Receipt={kind:Kind;start:string;end:string;branch:string;organization:string;id:string};
type Branch={id:string;organization:string;active:boolean;firstStart:string;sealedThrough:string|null;receipts:Receipt[]};
type Actor={id:string;role:'owner'|'manager';active:boolean;organization:string;branches:string[]};
type Manifest={kind:Kind;start:string;end:string;organization:string;owner:string;scope:{branch:string;priorSeal:string|null;receiptIds:string[]}[]};
const next=(d:string)=>{const x=new Date(d+'T00:00:00Z');x.setUTCDate(x.getUTCDate()+1);return x.toISOString().slice(0,10);};
const valid=(d:string)=>/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d+'T00:00:00Z')) && new Date(d+'T00:00:00Z').toISOString().slice(0,10)===d;
const monthEnd=(d:string)=>{const x=new Date(d+'T00:00:00Z');return new Date(Date.UTC(x.getUTCFullYear(),x.getUTCMonth()+1,0)).toISOString().slice(0,10);};
function buildPreview(actor:Actor,branch:Branch,kind:Kind,start:string,end:string):Manifest {
  if(actor.role!=='owner'||!actor.active||!branch.active||actor.organization!==branch.organization||!actor.branches.includes(branch.id)) throw Error('OWNER_SCOPE');
  if(!valid(start)||!valid(end)||start>end||!start.endsWith('-01')) throw Error('PERIOD_DATE');
  if(branch.receipts.some(r=>r.organization!==branch.organization||r.branch!==branch.id)) throw Error('RECEIPT_SCOPE');
  if(branch.receipts.some(r=>r.kind===kind&&r.start===start&&r.end===end)) throw Error('PERIOD_ALREADY_RECORDED');
  let ids:string[]=[];
  if(kind==='MONTH'){
    if(branch.receipts.some(r=>r.kind==='MONTH'&&r.start<=end&&r.end>=start)||monthEnd(start)!==end||start!==(branch.sealedThrough?next(branch.sealedThrough):branch.firstStart)) throw Error('PERIOD_GAP_OR_OVERLAP');
  }else{
    if(!start.endsWith('-01-01')||end!==start.slice(0,4)+'-12-31'||!branch.sealedThrough||branch.sealedThrough<end) throw Error('YEAR_MONTHS_INCOMPLETE');
    const monthly=branch.receipts.filter(r=>r.kind==='MONTH'&&r.start<=end&&r.end>=start).sort((a,b)=>a.start.localeCompare(b.start));
    let cursor=start;
    if(monthly.length!==12) throw Error('YEAR_MONTHS_INCOMPLETE');
    for(const r of monthly){if(r.start!==cursor||r.end!==monthEnd(cursor)) throw Error('YEAR_MONTHS_INCOMPLETE');cursor=next(r.end);}
    if(cursor!==next(end)||new Set(monthly.map(r=>r.id)).size!==12) throw Error('YEAR_MONTHS_INCOMPLETE');
    ids=monthly.map(r=>r.id); // annual review only, no repeated monthly close
  }
  const entry=Object.freeze({branch:branch.id,priorSeal:branch.sealedThrough,receiptIds:Object.freeze([...ids])});
  return Object.freeze({kind,start,end,organization:branch.organization,owner:actor.id,scope:Object.freeze([entry])}) as unknown as Manifest;
}
const owner:Actor={id:'owner',role:'owner',active:true,organization:'org',branches:['a']};
const branch:Branch={id:'a',organization:'org',active:true,firstStart:'2024-01-01',sealedThrough:'2024-01-31',receipts:[]};
function months():Receipt[]{
  return Array.from({length:12},(_,i):Receipt=>{
    const start='2024-'+String(i+1).padStart(2,'0')+'-01';
    return {kind:'MONTH',start,end:monthEnd(start),branch:'a',organization:'org',id:'receipt-'+i};
  });
}
describe('future fiscal manifest acceptance contract (pure synthetic fixtures)',()=>{
  it('accepts only the next complete calendar month; preserves the prior seal',()=>{
    const p=buildPreview(owner,branch,'MONTH','2024-02-01','2024-02-29');
    expect(p.scope[0].priorSeal).toBe('2024-01-31');
    expect(Object.isFrozen(p)&&Object.isFrozen(p.scope)&&Object.isFrozen(p.scope[0])).toBe(true);
    expect(()=>buildPreview(owner,branch,'MONTH','2024-03-01','2024-03-31')).toThrow('PERIOD_GAP_OR_OVERLAP');
    expect(()=>buildPreview(owner,branch,'MONTH','2024-01-01','2024-01-31')).toThrow('PERIOD_GAP_OR_OVERLAP');
    expect(()=>buildPreview(owner,branch,'MONTH','2024-02-01','2024-02-28')).toThrow('PERIOD_GAP_OR_OVERLAP');
    expect(()=>buildPreview(owner,branch,'MONTH','2024-02-01','2024-02-30')).toThrow('PERIOD_DATE');
  });
  it('requires an explicit initial period for an unsealed branch',()=>{
    const initial={...branch,sealedThrough:null};
    expect(buildPreview(owner,initial,'MONTH','2024-01-01','2024-01-31').scope[0].priorSeal).toBeNull();
    expect(()=>buildPreview(owner,initial,'MONTH','2024-02-01','2024-02-29')).toThrow('PERIOD_GAP_OR_OVERLAP');
  });
  it('requires active branch and active owner with exact organization/branch scope',()=>{
    for(const actor of [{...owner,active:false},{...owner,role:'manager' as const},{...owner,organization:'other'},{...owner,branches:[]}]) expect(()=>buildPreview(actor,branch,'MONTH','2024-02-01','2024-02-29')).toThrow('OWNER_SCOPE');
    expect(()=>buildPreview(owner,{...branch,active:false},'MONTH','2024-02-01','2024-02-29')).toThrow('OWNER_SCOPE');
    expect(()=>buildPreview(owner,{...branch,id:'b'},'MONTH','2024-02-01','2024-02-29')).toThrow('OWNER_SCOPE');
  });
  it('reviews the 12 immutable monthly receipts only; never recloses or resets January',()=>{
    const year={...branch,sealedThrough:'2024-12-31',receipts:months()};
    const p=buildPreview(owner,year,'YEAR','2024-01-01','2024-12-31');
    expect(p.scope[0].receiptIds).toEqual(months().map(r=>r.id));
    expect(p.scope[0].priorSeal).toBe('2024-12-31');
    expect(year.receipts).toHaveLength(12);
    expect(year.sealedThrough).toBe('2024-12-31');
    expect(buildPreview(owner,year,'MONTH','2025-01-01','2025-01-31').scope[0].priorSeal).toBe('2024-12-31');
  });
  it('rejects missing, duplicated, wrong-scope and already-recorded annual evidence',()=>{
    const year={...branch,sealedThrough:'2024-12-31',receipts:months()};
    expect(()=>buildPreview(owner,{...year,receipts:year.receipts.slice(0,11)},'YEAR','2024-01-01','2024-12-31')).toThrow('YEAR_MONTHS_INCOMPLETE');
    expect(()=>buildPreview(owner,{...year,receipts:[...year.receipts.slice(0,11),year.receipts[0]]},'YEAR','2024-01-01','2024-12-31')).toThrow('YEAR_MONTHS_INCOMPLETE');
    expect(()=>buildPreview(owner,{...year,receipts:[...year.receipts,{...year.receipts[0],id:'overlap',start:'2023-12-01'}]},'YEAR','2024-01-01','2024-12-31')).toThrow('YEAR_MONTHS_INCOMPLETE');
    expect(()=>buildPreview(owner,{...year,receipts:[...year.receipts.slice(0,11),{...year.receipts[11],organization:'other'}]},'YEAR','2024-01-01','2024-12-31')).toThrow('RECEIPT_SCOPE');
    expect(()=>buildPreview(owner,{...year,receipts:[...year.receipts,{kind:'YEAR',start:'2024-01-01',end:'2024-12-31',branch:'a',organization:'org',id:'annual'}]},'YEAR','2024-01-01','2024-12-31')).toThrow('PERIOD_ALREADY_RECORDED');
    expect(()=>buildPreview(owner,{...year,sealedThrough:'2024-11-30'},'YEAR','2024-01-01','2024-12-31')).toThrow('YEAR_MONTHS_INCOMPLETE');
  });
});
