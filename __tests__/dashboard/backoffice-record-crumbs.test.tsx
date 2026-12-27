/**
 * A detail page's breadcrumb is its list, named as the sidebar names it, then
 * the record. The list name is read from the nav tree, so renaming a sidebar
 * item renames its crumb.
 */
import { expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";

import { Breadcrumbs } from "@/components/dashboard/PageScaffold";
import { resolveBackofficeCapability } from "@/lib/backoffice/capability";
import { buildBackofficeNav } from "@/lib/dashboard/backoffice-nav";
import {
  RECORD_LIST_PATHS,
  recordCrumbs,
  recordListCrumb,
  type RecordKind,
} from "@/lib/dashboard/backoffice-record-crumbs";

const BASE = "/dashboard/admin";
const adminItems = buildBackofficeNav(
  resolveBackofficeCapability("ADMIN", "admin")!,
).flatMap((group) => group.items);

const KINDS = Object.keys(RECORD_LIST_PATHS).filter(
  (kind): kind is RecordKind => kind in RECORD_LIST_PATHS,
);

it.each(KINDS)("names the %s list as its sidebar item does", (kind) => {
  const item = adminItems.find((it) => it.path === RECORD_LIST_PATHS[kind]);
  expect(item).toBeDefined();
  expect(recordListCrumb(kind, BASE)).toEqual({
    label: item?.name,
    href: `${BASE}/${item?.path}`,
  });
});

it("puts the record after its list", () => {
  expect(recordCrumbs("payment", BASE, "pay_ABC123")).toEqual([
    { label: "Payments", href: `${BASE}/money/payments` },
    { label: "pay_ABC123" },
  ]);
});

it("links back to the list as the operator left it when the page knows its filters", () => {
  const filtered = `${BASE}/moderation?type=REVIEW&page=2`;
  expect(recordCrumbs("report", BASE, "RPT-1", filtered)[0]).toEqual({
    label: "Reported content",
    href: filtered,
  });
});

it("renders one line: the list as a link, then the record as the current page", () => {
  render(<Breadcrumbs crumbs={recordCrumbs("dispute", BASE, "disp_9")} />);
  const nav = screen.getByRole("navigation", { name: "Breadcrumb" });
  expect(nav).toHaveTextContent("Disputes›disp_9");
  expect(within(nav).getByRole("link", { name: "Disputes" })).toHaveAttribute(
    "href",
    `${BASE}/money/disputes`,
  );
  expect(within(nav).getByText("disp_9")).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect(within(nav).queryByRole("link", { name: "disp_9" })).toBeNull();
});
