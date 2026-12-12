import { useEffect, useState } from 'react';
import { useAuth } from '@/context/AuthContext';
import { movementActors, type MovementActorSource, type MovementActorRow } from '@/api/domains/movementActors';
import type { Column } from '@/components/DataTable';

type RowId = string | number | undefined | null;
type LabelMap = Map<string, MovementActorRow['actors']>;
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

export function useMovementActors<T extends object>(source: MovementActorSource, rows: readonly T[], getId: (row: T) => RowId = defaultId as (row: T) => RowId) {
  const { user } = useAuth();
  const userId = user?.id || '';
  const ids = JSON.stringify([...new Set(rows.map(getId).filter((id): id is string | number => id != null).map(String))].sort());
  const scope = JSON.stringify([userId, source, ids]);
  const [result, setResult] = useState<{ scope: string; labels: LabelMap; failed: boolean } | null>(null);
  useEffect(() => {
    const wanted = JSON.parse(ids) as string[];
    if (!userId || wanted.length === 0) return;
    const controller = new AbortController();
    void fetchMovementActors(source, wanted, controller.signal)
      .then(labels => { if (!controller.signal.aborted) setResult({ scope, labels, failed: false }); })
      .catch(() => { if (!controller.signal.aborted) setResult({ scope, labels: new Map(), failed: true }); });
    return () => controller.abort();
  }, [userId, source, ids, scope, rows]);

  const label = (row: T, field: string, ar: boolean) => {
    if (result?.scope !== scope) return ar ? 'جارٍ التحقق…' : 'Loading…';
    if (result.failed || !result.labels.has(String(getId(row)))) return ar ? 'الاسم غير متاح' : 'Name unavailable';
    return result.labels.get(String(getId(row)))?.[field] || (ar ? 'غير مسجل' : 'Not recorded');
  };
  const column = (field: string, header: string, ar: boolean): Column<T> => ({
    key: 'actor_' + field, header, mobilePriority: true,
    render: row => label(row, field, ar),
    filterValue: row => label(row, field, ar),
    exportValue: row => label(row, field, ar),
  });
  return { label, column };
}
