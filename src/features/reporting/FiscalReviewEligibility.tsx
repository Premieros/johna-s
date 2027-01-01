import {createContext,useContext,useEffect,useState,type ReactNode} from 'react';
import {accounting} from '@/api';
import {useAuth} from '@/context/AuthContext';
import {useCan} from '@/lib/permissions';
import {useReportPermissionVersion} from '@/hooks/useReportPermissionVersion';

type Eligibility={branch:string;allowed:boolean;deny:()=>void};
const SharedFiscalReviewEligibility=createContext<Eligibility|null>(null);

// Mount both owner review surfaces under one scoped eligibility read. Each
// explicit server operation still rechecks its own authority before use.
export function FiscalReviewEligibilityProvider({branch,children}:{branch:string|null;children:ReactNode}){
 const {user}=useAuth();const can=useCan();const version=useReportPermissionVersion();
 if(!branch||user?.role!=='owner'||user.is_active!==true||!can('history.unlimited')||!can('reports.financial')||!can('accounts.view')||!can('accounting.reconciliation.manage'))return null;
 return <ScopedProvider key={JSON.stringify([user.id,branch,version])} branch={branch}>{children}</ScopedProvider>;
}
function ScopedProvider({branch,children}:{branch:string;children:ReactNode}){
 const state=useScopedEligibility(branch,true);
 return <SharedFiscalReviewEligibility.Provider value={state}>{children}</SharedFiscalReviewEligibility.Provider>;
}
function useScopedEligibility(branch:string,enabled:boolean):Eligibility{
 const [allowed,setAllowed]=useState(false);
 useEffect(()=>{
  if(!enabled)return;
  const c=new AbortController();let current=true;
  void accounting.canReviewFiscalPeriod({p_branch_id:branch},c.signal).then(r=>{if(current)setAllowed(!r.error&&r.data===true);}).catch(()=>{if(current)setAllowed(false);});
  return()=>{current=false;c.abort();};
 },[branch,enabled]);
 return {branch,allowed,deny:()=>setAllowed(false)};
}
export function useFiscalReviewEligibility(branch:string):Eligibility{
 const shared=useContext(SharedFiscalReviewEligibility);
 const local=useScopedEligibility(branch,shared===null);
 if(!shared)return local;
 return shared.branch===branch?shared:{branch,allowed:false,deny:shared.deny};
}
