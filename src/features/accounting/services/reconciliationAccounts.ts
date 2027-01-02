import { supabase } from '@/api';
import type { TreasuryAccount } from '@/lib/types';

export async function fetchActiveTreasuryAccounts(branchId: string): Promise<TreasuryAccount[]> {
  const { data,error } = await supabase
    .from('treasury_accounts')
    .select('*')
    .eq('branch_id', branchId)
    .eq('is_active', true)
    .eq('account_type','bank')
    .eq('kind','bank')
    .eq('scope','branch')
    .order('account_name');
  if(error)throw error;
  return (data as TreasuryAccount[] | null) || [];
}
