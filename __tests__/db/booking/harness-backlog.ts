import type { AttentionQueueKey } from "../../../lib/backoffice/needs-attention";

/**
 * A Backlog queue's first page and its last two, which hold the rows a test
 * just made on a database other rows already fill.
 */
export async function backlogQueueItems(key: AttentionQueueKey) {
  const { BACKLOG_PAGE_SIZE, readNeedsAttention } =
    await import("../../../lib/backoffice/needs-attention");
  const page = async (n: number) => {
    const queue = (await readNeedsAttention(new Date(), { [key]: n })).find(
      (q) => q.key === key,
    );
    if (!queue?.items) throw new Error(`${key} read failed`);
    return queue.items;
  };
  const first = await page(1);
  const last = Math.ceil(first.total / BACKLOG_PAGE_SIZE);
  const rows = [...first.rows];
  for (const n of [last - 1, last]) {
    if (n > 1) rows.push(...(await page(n)).rows);
  }
  return rows;
}
