/**
 * The activity log: the filters the address holds and the download send, the
 * first page read on the server, who may see whose rows, and one action in full.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import {
  dialog,
  press,
  reads,
  renderConsole,
  reply,
  row,
  serve,
} from "./console-page";

import { AuditTab } from "@/components/dashboard/backoffice/money/AuditTab";
import type { OpsLogFilters } from "@/schemas/ops-log";

const API = "/api/admin/ops-actions";
const LOG = {
  id: "log-1",
  createdAt: "2026-12-09T04:00:00.000Z",
  actorUserId: "staff-1",
  actorName: "Asha",
  actorRole: "STAFF",
  surface: "supportRefunds.executeBounded",
  action: "refund.issue",
  targetKind: "Payment",
  targetId: "payment-1",
  target: {
    person: { id: "u-1", name: "Priya Anderson", email: null },
    booking: { id: "a-1", type: "CONSULTATION", title: "Career coaching" },
  },
  reason: "the session never happened",
  before: { status: "PENDING", amountPaise: 120_000 },
  after: { status: "SUCCEEDED", amountPaise: 120_000 },
};
const pageOf = (rows: object[], total = rows.length) => ({
  rows,
  total,
  page: 1,
  pageSize: 50,
  refundPaise: null,
  fetchedAt: new Date().toISOString(),
});
const open = (
  query = "",
  {
    role = "ADMIN" as "ADMIN" | "STAFF",
    initialFilters = undefined as OpsLogFilters | undefined,
    answer = pageOf([LOG]) as unknown,
  } = {},
) => {
  serve({ [API]: answer });
  renderConsole(
    <AuditTab
      initial={pageOf([]) as Parameters<typeof AuditTab>[0]["initial"]}
      initialFilters={initialFilters}
      options={{
        actions: ["refund.issue", "payout.approve"],
        targetKinds: ["Payment", "ExpertPayout"],
      }}
      operators={role === "ADMIN" ? [{ id: "staff-1", name: "Asha" }] : []}
    />,
    { path: `/money/audit${query}`, role },
  );
};
const asked = () => Object.fromEntries(reads(API)[0].searchParams);

describe("the filters", () => {
  it("are sent as the address holds them, and shown in words", async () => {
    open(
      "?actorUserId=staff-1&action=refund.issue&targetKind=Payment&targetId=payment-1&since=2026-12-01&until=2026-12-09&page=2",
    );
    await row("“the session never happened”");
    expect(asked()).toEqual({
      actorUserId: "staff-1",
      action: "refund.issue",
      targetKind: "Payment",
      targetId: "payment-1",
      since: "2026-12-01",
      until: "2026-12-09",
      page: "2",
    });
    expect(
      screen.getByRole("combobox", { name: "What was done" }),
    ).toHaveTextContent("Refunded a payment");
    expect(screen.getByRole("combobox", { name: "By" })).toHaveTextContent(
      "Asha",
    );
  });

  it("drop a day that isn't one", async () => {
    open("?since=2026-13-40&action=refund.issue");
    await waitFor(() => expect(reads(API)).toHaveLength(1));
    expect(asked()).toEqual({ action: "refund.issue", page: "1" });
  });

  it("use the server's page for the filters it was read with, and read again for others", async () => {
    open("?action=refund.issue", {
      initialFilters: { action: "refund.issue" },
    });
    expect(screen.getByText("Nothing matches these filters")).toBeVisible();
    expect(reads(API)).toHaveLength(0);
  });

  it("are what the download sends, without the page", async () => {
    open("?preset=staff-refunds&until=2026-12-09&page=3");
    await screen.findByText("1 refund or waiver action by staff");
    press("Download CSV");
    await waitFor(() => expect(reads(API)).toHaveLength(2));
    expect(Object.fromEntries(reads(API)[1].searchParams)).toEqual({
      preset: "staff-refunds",
      until: "2026-12-09",
      format: "csv",
    });
  });

  it("find the refunds staff made in one press", () => {
    open();
    const preset = screen.getByRole("button", { name: "Refunds by staff" });
    expect(preset).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(preset);
    expect(window.location.search).toBe("?preset=staff-refunds");
  });
});

it("shows staff their own work, with nobody to pick and nothing to download", async () => {
  open("?page=2", { role: "STAFF" });
  await screen.findByText("Refunded a payment");
  expect(screen.getByText(/^Everything you did here/)).toBeInTheDocument();
  expect(screen.queryByRole("combobox", { name: "By" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Download/ })).toBeNull();
});

it("opens one action with who, why, what it was about and what changed", async () => {
  open("?page=2");
  const item = await row("Refunded a payment");
  expect(
    item.getByText("Asha (Staff) · Priya Anderson, Career coaching"),
  ).toBeInTheDocument();
  press("Refunded a payment", item);
  const drawer = await dialog();
  expect(drawer.getByRole("link", { name: "Career coaching" })).toHaveAttribute(
    "href",
    "/dashboard/admin/appointments/a-1",
  );
  expect(drawer.getByText("Succeeded")).toBeInTheDocument();
  expect(drawer.getByText("It was Pending")).toBeInTheDocument();
  // A value that did not change is not called a change.
  expect(drawer.queryByText("It was ₹1,200")).toBeNull();
  expect(drawer.getByText("refund.issue")).toBeInTheDocument();
});

it("says a value only the earlier record holds was not recorded, never that it is empty now", async () => {
  const check = {
    ...LOG,
    before: { bankName: "R KAPOOR" },
    after: { note: "" },
  };
  open("?page=2", { answer: pageOf([check]) });
  press("Refunded a payment", await row("Refunded a payment"));
  const drawer = await dialog();
  const line = (label: string) =>
    drawer.getByText(label).closest("div") as HTMLElement;
  expect(line("Bank name")).toHaveTextContent("Not recorded");
  expect(line("Bank name")).toHaveTextContent("It was R KAPOOR");
  expect(line("Note")).toHaveTextContent("nothing");
});

it("says a failed read failed, never that nothing was done", async () => {
  open("?page=2", { answer: reply(500, {}) });
  expect(
    await screen.findByText("The activity log could not be loaded"),
  ).toBeInTheDocument();
  expect(screen.queryByText("Nothing has been done yet")).toBeNull();
});
