/** @vitest-environment node */

/** The year's TDS file reads every page, and a list keeps old rows only while its page changes. */
import { describe, expect, it, vi } from "vitest";

import { collectExpertPages } from "@/components/dashboard/backoffice/tds/year-summary-export";
import { keepPreviousPageOnly } from "@/components/dashboard/shared/paged-list-filters";

it("reads every year-summary page by the page size the server answered, and stops at an empty page", async () => {
  const pages = [
    { experts: [{ id: 1 }, { id: 2 }], total: 9, pageSize: 2 },
    { experts: [{ id: 3 }], total: 9, pageSize: 2 },
    { experts: [], total: 9, pageSize: 2 },
  ];
  const read = vi.fn(async (page: number) => pages[page - 1]);
  expect(await collectExpertPages(read)).toEqual([
    { id: 1 },
    { id: 2 },
    { id: 3 },
  ]);
  expect(read).toHaveBeenCalledTimes(3);
});

describe("keepPreviousPageOnly", () => {
  const prev = { rows: ["old"] };

  it("keeps the previous rows while only the page changes", () => {
    const keep = keepPreviousPageOnly(["payments", 2, "PENDING"], 1);
    expect(keep(prev, { queryKey: ["payments", 1, "PENDING"] })).toBe(prev);
  });

  it("drops them when a filter changes", () => {
    const keep = keepPreviousPageOnly(["payments", 1, "FAILED"], 1);
    expect(
      keep(prev, { queryKey: ["payments", 1, "PENDING"] }),
    ).toBeUndefined();
    expect(keep(prev, undefined)).toBeUndefined();
  });
});
