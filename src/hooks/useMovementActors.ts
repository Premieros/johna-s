import { useEffect, useState } from 'react';
import { useAuth } from '@/context/AuthContext';
import { movementActors, type MovementActorSource, type MovementActorRow } from '@/api/domains/movementActors';
import type { Column } from '@/components/DataTable';

type RowId = string | number | undefined | null;
export type LabelMap = Map<string, MovementActorRow['actors']>;
const defaultId = (row: { id?: string | number }) => row.id;

export async function fetchMovementActors(source: MovementActorSource, ids: string[], signal?: AbortSignal): Promise<LabelMap> {
  const labels: LabelMap = new Map();
  const unique = [...new Set(ids)].filter(Boolean);
  for (let i = 0; i < unique.length; i += 100) {
    const { data, error } = await movementActors.getLabels({ p_source: source, p_ids: unique.slice(i, i + 100) }, signal);
    if (error) throw error;
    for (const row of Array.isArray(data) ? data : []) {
      labels.set(row.row_id, row.actors);
    }
  }
  return labels;
}

export function movementActorLabel(labels: LabelMap, id: RowId, field: string, ar: boolean): string {
  if (!labels.has(String(id))) return ar ? 'الاسم غير متاح' : 'Name unavailable';
  return labels.get(String(id))?.[field] || (ar ? 'غير مسجل' : 'Not recorded');
}

export function useMovementActors<T extends object>(source: MovementActorSource, rows: readonly T[], getId: (row: T) => RowId = defaultId as (row: T) => RowId) {
  const { user } = useAuth();
  const userId = user?.id || '';
  const ids = JSON.stringify([...new Set(rows.map(getId).filter((id): id is string | number => id != null).map(String))].sort());
  // A changed approval, reversal or actor refreshes the batch without refetching
  // on every React render. Do not retain labels across user/record scopes.
  const revisions = JSON.stringify(rows.map(row => {
    const r = row as Record<string, unknown>;
    return [String(getId(row)), r.status, r.updated_at, r.created_by, r.cashier_id, r.buyer_id,
      r.salesperson_id, r.requested_by, r.approved_by, r.submitted_by, r.voided_by,
      r.received_by, r.user_id, r.archived_by, r.approved_at, r.voided_at];
  }).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
  const scope = JSON.stringify([userId, source, ids, revisions]);
  const [result, setResult] = useState<{ scope: string; labels: LabelMap; failed: boolean } | null>(null);
  useEffect(() => {
    const wanted = JSON.parse(ids) as string[];
    if (!userId || wanted.length === 0) return;
    const controller = new AbortController();
    void fetchMovementActors(source, wanted, controller.signal)
      .then(labels => { if (!controller.signal.aborted) setResult({ scope, labels, failed: false }); })
      .catch(() => { if (!controller.signal.aborted) setResult({ scope, labels: new Map(), failed: true }); });
    return () => controller.abort();
  }, [userId, source, ids, scope]);

  const label = (row: T, field: string, ar: boolean) => {
    if (!userId) return ar ? 'الاسم غير متاح' : 'Name unavailable';
    if (result?.scope !== scope) return ar ? 'جارٍ التحقق…' : 'Loading…';
    if (result.failed) return ar ? 'الاسم غير متاح' : 'Name unavailable';
    return movementActorLabel(result.labels, getId(row), field, ar);
  };
  const column = (field: string, header: string, ar: boolean): Column<T> => ({
    key: 'actor_' + field, header, mobilePriority: true,
    render: row => label(row, field, ar),
    filterValue: row => label(row, field, ar),
    exportValue: row => label(row, field, ar),
  });
  return { label, column };
}
