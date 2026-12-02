import { useId, useMemo, useRef, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { Button } from '@/components/Button';
import type { RawMaterial } from '@/lib/types';

type PurchaseRawOption = Pick<RawMaterial, 'id' | 'name' | 'code'>;

const RESULT_LIMIT = 12;

function searchKey(value: string) {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/ـ/g, '')
    .replace(/[ى]/g, 'ي')
    .trim()
    .toLowerCase();
}

export function PurchaseRawQuickPicker({
  materials,
  selectedIds,
  onAdd,
  onStartQuantities,
  lang,
}: {
  materials: PurchaseRawOption[];
  selectedIds: ReadonlySet<string>;
  onAdd: (rawMaterialId: string) => void;
  onStartQuantities: () => void;
  lang: 'ar' | 'en';
}) {
  const ar = lang === 'ar';
  const searchLabel = ar ? 'ابحث عن خامة بالاسم أو الكود' : 'Find a raw material by name or code';
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');

  const indexed = useMemo(() => materials.map(material => ({
    material,
    searchable: searchKey(`${material.name} ${material.code ?? ''}`),
  })), [materials]);

  const terms = searchKey(search).split(/\s+/).filter(Boolean);
  const matches = terms.length ? indexed.filter(({ searchable, material }) =>
    !selectedIds.has(material.id) && terms.every(term => searchable.includes(term))) : [];
  const results = matches.slice(0, RESULT_LIMIT);

  function add(id: string) {
    onAdd(id);
    inputRef.current?.focus();
    inputRef.current?.select();
  }

  return (
    <section aria-label={ar ? 'إضافة خامات للفاتورة' : 'Add raw materials to the invoice'} className="mb-3 space-y-2 rounded-md border border-ui-border bg-ui-surface p-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor={inputId} className="mb-1 block text-sm font-medium text-ui-muted">{searchLabel}</label>
          <div className="flex items-center gap-2 rounded-md border border-ui-border px-2 focus-within:ring-2 focus-within:ring-ui-ring">
            <Search className="h-4 w-4 shrink-0 text-ui-subtle" aria-hidden="true" />
            <input
              ref={inputRef}
              id={inputId}
              type="search"
              autoComplete="off"
              value={search}
              onChange={event => setSearch(event.target.value)}
              onKeyDown={event => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                event.preventDefault();
                if (results[0]) add(results[0].material.id);
              }}
              className="w-full bg-transparent py-1.5 text-sm outline-none"
            />
          </div>
        </div>
        <Button size="sm" variant="outline" onClick={onStartQuantities} disabled={!selectedIds.size}>
          {ar ? 'إدخال الكميات' : 'Enter quantities'}
        </Button>
      </div>
      {terms.length > 0 && (
        <>
          <p role="status" className="text-xs text-ui-subtle">
            {results.length
              ? (matches.length > RESULT_LIMIT
                  ? (ar ? 'ضيّق البحث لعرض نتائج أخرى.' : 'Refine your search to find more matches.')
                  : (ar ? 'اختر الخامات المطلوبة، أو اضغط Enter لإضافة أول نتيجة.' : 'Choose materials, or press Enter to add the first match.'))
              : (ar ? 'لا توجد خامات مطابقة متاحة للإضافة.' : 'No matching materials available to add.')}
          </p>
          {results.length > 0 && (
            <ul className="max-h-36 space-y-1 overflow-y-auto">
              {results.map(({ material }) => (
                <li key={material.id}>
                  <button
                    type="button"
                    onClick={() => add(material.id)}
                    className="flex min-h-9 w-full items-center gap-2 rounded-md px-2 text-start text-sm hover:bg-ui-page-alt focus-visible:outline focus-visible:outline-ui-ring"
                  >
                    <Plus className="h-4 w-4 shrink-0 text-ui-info" aria-hidden="true" />
                    <span className="min-w-0 flex-1 break-words">{material.name}</span>
                    {material.code && <bdi className="text-xs text-ui-subtle">{material.code}</bdi>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <p role="status" className="text-xs text-ui-subtle">
        {ar
          ? `الخامات المضافة: ${selectedIds.size}. استخدم ↑ و↓ للتنقل بين خانات الكمية فقط.`
          : `Materials added: ${selectedIds.size}. Use ↑ and ↓ to move between quantity fields only.`}
      </p>
    </section>
  );
}
