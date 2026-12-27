/** A page the operator moved to is never clamped against the previous page's total while it loads. */

import { describe, expect, it } from "vitest";
import {
  QueryClient,
  QueryClientProvider,
  keepPreviousData,
  useQuery,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useState, type ReactNode } from "react";

import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";

const withQueries = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
};

describe("a page that is still loading", () => {
  it("is not clamped against the previous page's total", async () => {
    // Page 1 answered with 5 rows in all; page 3 (of 60 rows) is slow to answer.
    let answerPage3: (total: number) => void = () => undefined;
    const fetchPage = (page: number) =>
      page === 1
        ? Promise.resolve({ total: 5 })
        : new Promise<{ total: number }>((resolve) => {
            answerPage3 = (total) => resolve({ total });
          });
    const { result } = renderHook(
      () => {
        const [page, setPage] = useState(1);
        const query = useQuery({
          queryKey: ["clamp", page],
          queryFn: () => fetchPage(page),
          placeholderData: keepPreviousData,
        });
        // The callers' wiring: only a settled answer for this page clamps it.
        usePageWithinTotal(
          page,
          setPage,
          query.isPlaceholderData ? undefined : query.data?.total,
          20,
        );
        return { page, setPage, settled: !query.isPlaceholderData };
      },
      { wrapper: withQueries() },
    );
    await waitFor(() => expect(result.current.settled).toBe(true));
    act(() => result.current.setPage(3));
    // Page 1's stale "5 rows" would put page 3 past the end; it must not bounce.
    await act(async () => undefined);
    expect(result.current.page).toBe(3);
    await act(async () => answerPage3(60));
    await waitFor(() => expect(result.current.settled).toBe(true));
    expect(result.current.page).toBe(3);
  });

  it.each([
    "components/dashboard/backoffice/organizations/OrgVerificationQueue.tsx",
    "components/dashboard/shared/AnnouncementsPage.tsx",
    "components/dashboard/backoffice/moderation/ReportsTab.tsx",
    "components/dashboard/backoffice/moderation/ProductsTab.tsx",
  ])("%s clamps only on a settled answer", (file) => {
    const src = readFileSync(join(process.cwd(), file), "utf8");
    const calls = src.split("usePageWithinTotal(").slice(1);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.slice(0, 200)).toMatch(
        /[Pp]laceholder(Data)?\s*\?\s*undefined/,
      );
    }
  });
});
