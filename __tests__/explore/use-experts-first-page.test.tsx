/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import {
  useExperts,
  type ExpertsPage,
} from "@/app/explore/experts/hooks/useExperts";
import {
  DEFAULT_EXPERT_FILTERS,
  type IExpertFilters,
} from "@/app/explore/experts/utils";

const page = (id: string): ExpertsPage => ({
  data: [{ id } as ExpertsPage["data"][number]],
  meta: { total: 1, page: 1, limit: 10, totalPages: 1 },
});

const fetchMock = vi.fn(
  async () => ({ ok: true, json: async () => page("fetched") }) as Response,
);

beforeEach(() => {
  fetchMock.mockClear();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

function setup(filters: IExpertFilters) {
  const client = new QueryClient();
  return renderHook(() => useExperts(filters, page("seeded")), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

describe("useExperts seeded with the page's first list", () => {
  it("shows it on the first render and sends no request", async () => {
    const { result } = setup(DEFAULT_EXPERT_FILTERS);
    expect(result.current.experts.map((c) => c.id)).toEqual(["seeded"]);
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never shows the unfiltered seed under a filter", async () => {
    const { result } = setup({ ...DEFAULT_EXPERT_FILTERS, sort: "rating" });
    expect(result.current.experts).toEqual([]);
    await waitFor(() =>
      expect(result.current.experts.map((c) => c.id)).toEqual(["fetched"]),
    );
  });
});
