import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
const page = readFileSync('src/features/catalog/pages/KitchenStationsPage.tsx', 'utf8');
describe('kitchen assignment selection eligibility', () => {
  it('intersects existing assignments with the live editor context', () => {
    expect(page).toContain("(current?.user_ids || []).filter((id) => (context.users || []).some((user) => user.id === id))");
    expect(page).toContain("(current?.category_ids || []).filter((id) => (context.categories || []).some((category) => category.id === id))");
  });
  it('never submits invisible IDs and reports changed eligibility', () => {
    expect(page).toContain('p_user_ids: selectedUsers.filter((id) => branchUsers.some((user) => user.id === id))');
    expect(page).toContain('p_category_ids: selectedCategories.filter((id) => branchCategories.some((category) => category.id === id))');
    expect(page).toContain("res?.error === 'USER_BRANCH_MISMATCH'");
  });
});
