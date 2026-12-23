/**
 * Why a bucket sweep must not delete the unnamed objects of a listing, or null:
 * no row names any of it, or more than half of the `keys` old enough to delete
 * would go. A wrong bucket or database looks like this, and a delete is final.
 */
export function orphanPageRefusal(
  page: { keys: number; named: number; orphans: number },
  counted = "keys",
): string | null {
  if (page.orphans === 0) return null;
  if (page.named === 0) {
    return `no row names any of the ${page.keys} ${counted}`;
  }
  if (page.orphans * 2 > page.keys) {
    return `${page.orphans} of the ${page.keys} ${counted} would be deleted`;
  }
  return null;
}
