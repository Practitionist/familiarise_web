/**
 * Why a bucket sweep must delete nothing from a listed page, or null: no row
 * names any key on it, or more than half of the `keys` counted would go. A wrong
 * bucket or database looks like this, and a deleted object cannot be recovered.
 */
export function orphanPageRefusal(
  page: { keys: number; named: number; orphans: number },
  counted = "keys",
): string | null {
  if (page.orphans === 0) return null;
  if (page.named === 0) {
    return `no row names any of the page's ${page.keys} ${counted}`;
  }
  if (page.orphans * 2 > page.keys) {
    return `${page.orphans} of the page's ${page.keys} ${counted} would be deleted`;
  }
  return null;
}
