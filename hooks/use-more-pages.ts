"use client";

import { useState } from "react";

/** One later page of a keyset list, or null when it could not be read. */
export type FetchedPage<T> = { items: T[]; nextCursor: string | null } | null;

/** "Show more" state after a server-rendered first page: appends each next page, never repeating a row. */
export function useMorePages<T extends { id: string }>(
  firstIds: readonly string[],
  firstCursor: string,
  fetchPage: (cursor: string) => Promise<FetchedPage<T>>,
) {
  const [more, setMore] = useState<T[]>([]);
  const [cursor, setCursor] = useState<string | null>(firstCursor);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = async (from: string) => {
    setBusy(true);
    setFailed(false);
    try {
      const page = await fetchPage(from);
      if (!page) {
        setFailed(true);
        return;
      }
      setMore((shown) => {
        const seen = new Set([...firstIds, ...shown.map((r) => r.id)]);
        return [...shown, ...page.items.filter((r) => !seen.has(r.id))];
      });
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return { more, setMore, cursor, busy, failed, load };
}
