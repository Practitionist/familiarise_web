/**
 * @jest-environment jsdom
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import {
  useConsultants,
  type ConsultantsPage,
} from "@/app/explore/experts/hooks/useConsultants";
import {
  DEFAULT_EXPERT_FILTERS,
  type IExpertFilters,
} from "@/app/explore/experts/utils";

const page = (id: string): ConsultantsPage => ({
  data: [{ id } as ConsultantsPage["data"][number]],
  meta: { total: 1, page: 1, limit: 10, totalPages: 1 },
});

const fetchMock = jest.fn(
  async () => ({ ok: true, json: async () => page("fetched") }) as Response,
);

beforeEach(() => {
  fetchMock.mockClear();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

function setup(filters: IExpertFilters) {
  const client = new QueryClient();
  return renderHook(() => useConsultants(filters, page("seeded")), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

describe("useConsultants seeded with the page's first list", () => {
  it("shows it on the first render and sends no request", async () => {
    const { result } = setup(DEFAULT_EXPERT_FILTERS);
    expect(result.current.consultants.map((c) => c.id)).toEqual(["seeded"]);
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never shows the unfiltered seed under a filter", async () => {
    const { result } = setup({ ...DEFAULT_EXPERT_FILTERS, sort: "rating" });
    expect(result.current.consultants).toEqual([]);
    await waitFor(() =>
      expect(result.current.consultants.map((c) => c.id)).toEqual(["fetched"]),
    );
  });
});
