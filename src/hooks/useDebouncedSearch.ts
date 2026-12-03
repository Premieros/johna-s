import { useEffect, useState } from 'react';

/** Keep the input responsive without sending a new directory query for each keystroke. */
export function useDebouncedSearch(delayMs = 250) {
  const [search, setSearch] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const nextTerm = search.trim();
  useEffect(() => {
    const timer = setTimeout(() => setSearchTerm(nextTerm), delayMs);
    return () => clearTimeout(timer);
  }, [nextTerm, delayMs]);
  return { search, setSearch, searchTerm, applyingSearch: nextTerm !== searchTerm };
}
