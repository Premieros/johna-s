import { supabase } from '@/api';
import type { Branch, RawMaterial, Warehouse } from '@/lib/types';

export type RawAdjustmentHandoff = { actorScope: string; branchId: string; warehouseId: string; materialId: string };
export type RawAdjustmentWarehouse = Pick<Warehouse, 'id' | 'name' | 'branch_id' | 'is_active'>;
export type RawAdjustmentTarget = { branch: Pick<Branch, 'id' | 'name' | 'is_active'>; warehouse: RawAdjustmentWarehouse; material: Pick<RawMaterial, 'id' | 'name' | 'branch_id' | 'is_active'> };
type Actor = { id: string; role?: string; branch_id?: string | null; is_active?: boolean } | null | undefined;

export function rawAdjustmentActorScope(user: Actor, sessionUserId: string | null | undefined): string | null {
  if (!user?.is_active || !sessionUserId || user.id !== sessionUserId) return null;
  return JSON.stringify([user.id, user.role || '', user.branch_id || '']);
}

export function readRawAdjustmentHandoff(state: unknown): RawAdjustmentHandoff | null {
  if (!state || typeof state !== 'object' || !('rawAdjustmentHandoff' in state)) return null;
  const raw = state.rawAdjustmentHandoff;
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const { actorScope, branchId, warehouseId, materialId } = record;
  if ([actorScope, branchId, warehouseId, materialId].some((value) => typeof value !== 'string' || !value.trim())) return null;
  return { actorScope: actorScope as string, branchId: branchId as string, warehouseId: warehouseId as string, materialId: materialId as string };
}

export function mayUseRawAdjustmentHandoff(request: RawAdjustmentHandoff, actorScope: string | null, activeBranch: string | null, canCount: boolean): boolean {
  return !!actorScope && !!activeBranch && canCount && request.actorScope === actorScope && request.branchId === activeBranch;
}

/** Only the explicitly selected, currently authorized branch; never load all warehouses for this action. */
export async function loadRawAdjustmentWarehouses(branchId: string): Promise<RawAdjustmentWarehouse[]> {
  if (!branchId) return [];
  const { data, error } = await supabase.from('warehouses').select('id,name,branch_id,is_active')
    .eq('branch_id', branchId).eq('is_active', true).order('name');
  if (error) throw error;
  return ((data || []) as RawAdjustmentWarehouse[]).filter((row) => row.branch_id === branchId && row.is_active === true && !!row.id);
}

/** The calling UI checks current session/permission/scope before and after this exact RLS read. */
export async function verifyRawAdjustmentTarget(request: RawAdjustmentHandoff): Promise<RawAdjustmentTarget | null> {
  const [branchRes, warehouseRes, materialRes] = await Promise.all([
    supabase.from('branches').select('id,name,is_active').eq('id', request.branchId).eq('is_active', true).maybeSingle(),
    supabase.from('warehouses').select('id,name,branch_id,is_active').eq('id', request.warehouseId).eq('branch_id', request.branchId).eq('is_active', true).maybeSingle(),
    supabase.from('raw_materials').select('id,name,branch_id,is_active').eq('id', request.materialId).eq('branch_id', request.branchId).eq('is_active', true).maybeSingle(),
  ]);
  const error = branchRes.error || warehouseRes.error || materialRes.error;
  if (error) throw error;
  const branch = branchRes.data as RawAdjustmentTarget['branch'] | null;
  const warehouse = warehouseRes.data as RawAdjustmentWarehouse | null;
  const material = materialRes.data as RawAdjustmentTarget['material'] | null;
  if (branch?.id !== request.branchId || branch.is_active !== true
    || warehouse?.id !== request.warehouseId || warehouse.branch_id !== request.branchId || warehouse.is_active !== true
    || material?.id !== request.materialId || material.branch_id !== request.branchId || material.is_active !== true) return null;
  return { branch, warehouse, material };
}
