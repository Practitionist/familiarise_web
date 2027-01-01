/**
 * Invoices and tax: the two invoice lists with the amounts as stored, noting a
 * bank transfer against an invoice, the monthly GST file, and the TDS quarters
 * with the filing an admin records.
 */
import { describe, expect, it } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { z } from "zod";
import "./route-body";
import {
  confirm,
  dialog,
  press,
  reads,
  refusal,
  renderConsole,
  reply,
  row,
  sent,
  serve,
  toast,
  type,
} from "./console-page";
import { bodyOf } from "./route-body";

import { InvoicesTaxPage } from "@/components/dashboard/backoffice/invoices/InvoicesTaxPage";
import { POST as sendDraft } from "@/app/api/admin/organizations/[orgId]/invoices/[invoiceId]/issue/route";
import { POST as notePayment } from "@/app/api/admin/organizations/[orgId]/invoices/[invoiceId]/payments/route";
import { invoiceTaxTabs } from "@/lib/backoffice/invoice-tax-tabs";
import { tdsFilingShape } from "@/lib/backoffice/tds-schemas";
import { istDateKey } from "@/lib/compliance/ist-period";

const INVOICES = "/api/admin/invoices";
const TDS = "/api/admin/tds";
const NOTE = "/api/admin/organizations/org-1/invoices/inv-o1/payments";

const toLearner = (over: object = {}) => ({
  id: "inv-c1",
  paymentId: "pay-1",
  invoiceNumber: "FAM/26-27/000041",
  issuedAt: "2026-10-05T06:30:00.000Z",
  buyer: { id: "u-1", name: "Asha Rao", email: "asha@example.test" },
  taxableValuePaise: 100_000,
  cgstPaise: 9_000,
  sgstPaise: 9_100,
  igstPaise: 0,
  totalPaise: 118_100,
  currency: "INR",
  status: "ISSUED",
  creditNotes: [],
  booking: { id: "a-1", type: "CONSULTATION", title: "Career coaching" },
  pdfUrl: "/api/payments/pay-1/invoice/pdf",
  ...over,
});
const toOrg = (over: object = {}) => ({
  id: "inv-o1",
  invoiceNumber: "ACME-2026-001",
  status: "OVERDUE",
  issuedAt: "2026-10-02T06:30:00.000Z",
  createdAt: "2026-10-01T06:30:00.000Z",
  dueDate: "2026-11-01T06:30:00.000Z",
  paidAt: null,
  organization: { id: "org-1", name: "Acme Learning" },
  gstin: "29ABCDE1234F1Z5",
  taxableValuePaise: 500_000,
  cgstPaise: 0,
  sgstPaise: 0,
  igstPaise: 90_000,
  totalPaise: 590_000,
  outstandingPaise: 240_000,
  settledByCreditNote: false,
  creditTaken: [],
  creditSent: [],
  currency: "INR",
  pdfUrl: "/pdf",
  ...over,
});
const paged = (invoices: object[], more: object = {}) => ({
  invoices,
  total: invoices.length,
  page: 1,
  limit: 20,
  totalPages: 1,
  ...more,
});
const quarterTwo = {
  financialYear: "2026-27",
  quarter: 2,
  totalExperts: 1,
  totalAmountCredited: 4_000_000,
  totalTDSDeducted: 35_000,
  totalRecords: 3,
  unfiledRecords: 1,
};
const deductee = {
  id: "expert:cp-a",
  kind: "EXPERT",
  name: "Asha Rao",
  email: "asha@example.test",
  userId: "u-a",
  organizationId: null,
  panLast4: "234F",
  isPanVerified: true,
  sections: ["194O"],
  creditedPaise: 4_000_000,
  tdsPaise: 35_000,
  challans: ["0510308/00042"],
  certificates: [],
  recordCount: 3,
  unfiledCount: 1,
};
const tdsReads =
  (over: Record<string, unknown> = {}) =>
  (url: URL) => {
    const view = url.searchParams.get("view") ?? "summary";
    const answers: Record<string, unknown> = {
      summary: { financialYear: "2026-27", quarters: [quarterTwo] },
      quarter: {
        financialYear: "2026-27",
        quarter: 2,
        rows: [deductee],
        total: 1,
        page: 1,
        pageSize: 20,
        cappedDeductees: null,
      },
      due: {
        quarters: [
          {
            financialYear: "2026-27",
            quarter: 1,
            tdsPaise: 50_000,
            recordCount: 3,
          },
        ],
      },
      export: {
        export: { exportedAt: "2026-10-05T01:55:00.000Z", recordCount: 3 },
      },
      ...over,
    };
    const answer = answers[view];
    return typeof answer === "function" ? (answer() as unknown) : answer;
  };

function open(
  query: string,
  routes: object,
  { tdsEnabled = true, role = "ADMIN" as "ADMIN" | "STAFF" } = {},
) {
  serve(routes as Record<string, unknown>);
  renderConsole(<InvoicesTaxPage tdsEnabled={tdsEnabled} />, {
    path: query,
    role,
  });
}
const queryOf = (path: string) =>
  Object.fromEntries(reads(path)[0].searchParams);

describe("which tabs a viewer has", () => {
  it("follows the permission and the flag behind each", () => {
    const can =
      (...held: string[]) =>
      (surface: string) =>
        held.includes(surface);
    const on = { tdsEnabled: true };
    expect(invoiceTaxTabs(can("tds.read", "compliance.manage"), on)).toEqual([
      "b2c",
      "b2b",
      "gst-register",
      "tds",
    ]);
    expect(invoiceTaxTabs(can("tds.read"), { tdsEnabled: false })).toEqual([
      "b2c",
      "b2b",
    ]);
    expect(invoiceTaxTabs(can("compliance.manage"), on)).toEqual([
      "b2c",
      "b2b",
      "gst-register",
    ]);
  });

  it("opens the first tab for one the viewer is not shown, and never reads it", async () => {
    open("?tab=tds", { [INVOICES]: paged([toLearner()]) }, { role: "STAFF" });
    await row("Asha Rao");
    expect(screen.getAllByRole("tab")).toHaveLength(2);
    expect(reads(TDS)).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Download CSV/ })).toBeNull();
  });
});

describe("invoices to learners", () => {
  it("shows the stored amounts, the payment each bills, its PDF, and which credit note gave tax back", async () => {
    open("", {
      [INVOICES]: paged([
        toLearner({
          status: "CREDIT_NOTED",
          creditNotes: [
            { number: "CN/7", commercial: false },
            { number: "CN/9", commercial: true },
          ],
        }),
      ]),
    });
    const item = await row("Asha Rao");
    expect(
      item.getByText("₹1,000 before tax · CGST ₹90 · SGST ₹91"),
    ).toBeInTheDocument();
    expect(item.getByText("₹1,181")).toBeInTheDocument();
    expect(item.getByRole("link", { name: "Asha Rao" })).toHaveAttribute(
      "href",
      "/dashboard/admin/payments/pay-1",
    );
    expect(
      item.getByRole("link", { name: "Download PDF for FAM/26-27/000041" }),
    ).toHaveAttribute("href", "/api/payments/pay-1/invoice/pdf");
    expect(item.getByText("CN/7").parentElement).toHaveTextContent(
      "Reversed by credit note CN/7, tax given back",
    );
    expect(item.getByText("CN/9").parentElement).toHaveTextContent(
      "too late to give the tax back",
    );
  });

  it("sends the address's filters, and exports them without the page", async () => {
    open("?status=CREDIT_NOTED&month=2026-10&q=asha&page=2", {
      [INVOICES]: paged([toLearner()]),
    });
    await row("Asha Rao");
    const filters = {
      scope: "b2c",
      status: "CREDIT_NOTED",
      month: "2026-10",
      q: "asha",
    };
    expect(queryOf(INVOICES)).toEqual({ ...filters, page: "2", limit: "20" });
    press("Download CSV");
    await waitFor(() => expect(reads(INVOICES)).toHaveLength(2));
    expect(Object.fromEntries(reads(INVOICES)[1].searchParams)).toEqual({
      ...filters,
      format: "csv",
    });
  });

  it("drops a month that is not one and a status this tab does not have", async () => {
    open("?status=PAID&month=2026-13", { [INVOICES]: paged([]) });
    await screen.findByText("No invoices yet");
    expect(queryOf(INVOICES)).toEqual({ scope: "b2c", page: "1", limit: "20" });
  });

  it("says a failed read failed", async () => {
    open("", { [INVOICES]: reply(500, {}) });
    await screen.findByText("Invoices could not be loaded");
    expect(screen.queryByText("No invoices yet")).toBeNull();
  });
});

describe("invoices to organisations", () => {
  const list = (rows: object[], overdueCount = 0) => ({
    [INVOICES]: paged(rows, { overdueCount }),
  });

  it("says which earlier invoice's credit paid part of one, on the row and where a transfer is noted", async () => {
    open("?tab=b2b", {
      [INVOICES]: paged(
        [
          toOrg({
            creditTaken: [
              {
                invoiceId: "inv-0",
                invoiceNumber: "ACME/26-27/0006",
                amountPaise: 350_000,
              },
            ],
          }),
        ],
        { overdueCount: 0 },
      ),
    });
    const words =
      "Credit from earlier invoices: ₹3,500.00 from ACME/26-27/0006";
    const item = await row("Acme Learning");
    expect(item.getByText(words)).toBeInTheDocument();
    press("Note a transfer");
    expect((await dialog()).getByText(words)).toBeInTheDocument();
    expect((await dialog()).getByText(/₹2,400 still owed/)).toBeInTheDocument();
  });

  it("says what is still owed only where something is, and links to exactly the late ones", async () => {
    open(
      "?tab=b2b",
      list(
        [
          toOrg(),
          toOrg({
            id: "inv-o2",
            invoiceNumber: "ACME-2",
            organization: { id: "org-2", name: "Draft Co" },
            status: "DRAFT",
            issuedAt: null,
            gstin: null,
            pdfUrl: null,
          }),
        ],
        3,
      ),
    );
    const late = await row("Acme Learning");
    expect(late.getByText("₹2,400.00 owed")).toBeInTheDocument();
    expect(late.getByText(/GSTIN 29ABCDE1234F1Z5/)).toBeInTheDocument();
    // A draft is not owed yet, has no document, and can only be sent.
    const draft = await row("Draft Co");
    expect(draft.getByText(/made, not sent/)).toBeInTheDocument();
    expect(draft.queryByText(/owed/)).toBeNull();
    expect(draft.getAllByRole("button").map((b) => b.textContent)).toEqual([
      "Send it",
    ]);
    expect(draft.queryByRole("link", { name: /PDF/ })).toBeNull();
    expect(screen.getByText(/3 invoices are late/)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Show late ones" }),
    ).toHaveAttribute(
      "href",
      "/dashboard/admin/invoices?tab=b2b&status=OVERDUE",
    );
  });

  it("gives staff no way to note a transfer", async () => {
    open("?tab=b2b", list([toOrg()]), { role: "STAFF" });
    const late = await row("Acme Learning");
    expect(late.queryByRole("button", { name: "Note a transfer" })).toBeNull();
  });

  /** The invoice's own dialog opened on a transfer, its reference and day filled in. */
  async function note(answer: unknown) {
    open("?tab=b2b", { ...list([toOrg()]), [`POST ${NOTE}`]: answer });
    press("Note a transfer", await row("Acme Learning"));
    type("Bank reference (UTR)", "HDFCR52026101234");
    type("Date it arrived", "2026-10-20");
    type("Why", "on the October bank statement");
    return dialog();
  }

  it("notes part of what is owed, says no money moves and what stays owed", async () => {
    const shown = await note({ invoicePaid: false });
    expect(shown.getByText(/₹2,400 still owed/)).toBeInTheDocument();
    expect(shown.getByRole("note")).toHaveTextContent(
      /No money moves.*can’t be taken back/,
    );
    // It starts at all that is owed.
    expect(shown.getByText(/The invoice is then paid/)).toBeInTheDocument();
    type("Amount received", "2500");
    expect(
      shown.getByText("Enter rupees, at most ₹2,400."),
    ).toBeInTheDocument();
    expect(
      shown.getByRole("button", { name: "Save the bank transfer" }),
    ).toBeDisabled();
    type("Amount received", "1000.50");
    expect(
      shown.getByText("₹1,399.50 is still owed after this."),
    ).toBeInTheDocument();
    await confirm("Save the bank transfer");
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith({
        title: "Saved. The rest of the invoice is still owed",
      }),
    );
    expect(sent()[0].body).toEqual({
      utr: "HDFCR52026101234",
      amountPaise: 100_050,
      receivedOn: "2026-10-20",
      reason: "on the October bank statement",
    });
    expect(bodyOf(notePayment).safeParse(sent()[0].body).success).toBe(true);
  });

  it("sends a draft after saying what it starts, and offers no document it doesn't have yet", async () => {
    const draft = toOrg({ status: "DRAFT", issuedAt: null, pdfUrl: null });
    open("?tab=b2b", {
      ...list([draft]),
      "POST /api/admin/organizations/org-1/invoices/inv-o1/issue": {},
    });
    press("Send it", await row("Acme Learning"));
    const shown = await dialog();
    expect(shown.getByRole("note")).toHaveTextContent(
      /can only be cancelled, with a credit note/,
    );
    expect(shown.queryByRole("link")).toBeNull();
    type("Why", "their address is filled in");
    await confirm("Send the invoice");
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(bodyOf(sendDraft).safeParse(sent()[0].body).success).toBe(true);
  });

  it("takes no reference with a space and no day still to come", async () => {
    const shown = await note({});
    const save = shown.getByRole("button", { name: "Save the bank transfer" });
    await waitFor(() => expect(save).toBeEnabled());
    type("Bank reference (UTR)", "HDFC 123456");
    expect(save).toBeDisabled();
    type("Bank reference (UTR)", "HDFC123456");
    type("Date it arrived", "2999-01-01");
    expect(save).toBeDisabled();
  });

  it("says someone may have saved a payment meanwhile when less is owed now, and reads the list again", async () => {
    await note(refusal("RECEIPT_EXCEEDS_OUTSTANDING", "too much"));
    await confirm("Save the bank transfer");
    expect(
      await screen.findByText(/Someone may have saved a payment meanwhile/),
    ).toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    await waitFor(() => expect(reads(INVOICES)).toHaveLength(2));
  });
});

it("downloads one month's GST file, and nothing until a month is picked", async () => {
  open("?tab=gst-register", {});
  expect(screen.getByRole("button", { name: "Download" })).toBeDisabled();
  type("Month (India)", "2026-10");
  expect(screen.getByRole("link", { name: "Download" })).toHaveAttribute(
    "href",
    "/api/admin/compliance/gst-register?period=2026-10",
  );
});

describe("TDS", () => {
  const at = "?tab=tds&fy=2026-27&quarter=2";

  it("leads with what is not filed, then the quarter's people with their papers", async () => {
    open(at, { [TDS]: tdsReads() });
    const waiting = await row(/FY 2026-27 Q1/);
    expect(
      waiting.getByText("₹500 held back, in 3 records not filed"),
    ).toBeInTheDocument();
    const person = await row("Asha Rao");
    expect(person.getByText("₹350")).toBeInTheDocument();
    expect(person.getByText("of ₹40,000")).toBeInTheDocument();
    expect(person.getByText(/PAN .*234F, checked/)).toBeInTheDocument();
    expect(person.getByText("Challan 0510308/00042")).toBeInTheDocument();
    expect(
      await screen.findByText(
        /1 person or organisation · ₹40,000 earned · ₹350 held back · 1 record not filed/,
      ),
    ).toBeInTheDocument();
    press("Look at it", waiting);
    expect(window.location.search).toContain("quarter=1");
  });

  it("says when the quarter holds more people than it read", async () => {
    const quarter = {
      ...(tdsReads()(new URL("http://x/?view=quarter")) as object),
      cappedDeductees: 4980,
    };
    open(at, { [TDS]: tdsReads({ quarter }) });
    expect(
      await screen.findByText(/This shows the first 4,980 people/),
    ).toBeInTheDocument();
  });

  it("says the totals failed, never ₹0 or filed, and reads them again", async () => {
    let ok = false;
    const summary = () =>
      ok
        ? { financialYear: "2026-27", quarters: [quarterTwo] }
        : reply(500, {});
    open(at, { [TDS]: tdsReads({ summary }) });
    const alert = await screen.findByText(
      /The quarter’s totals could not be loaded/,
    );
    expect(screen.queryByText(/all filed|₹0 /)).toBeNull();
    ok = true;
    fireEvent.click(
      alert.querySelector("button") ?? document.createElement("i"),
    );
    expect(await screen.findByText(/1 record not filed/)).toBeInTheDocument();
  });

  it("tells the operator when the year's file could not be read whole", async () => {
    open(at, { [TDS]: tdsReads({ experts: reply(500, {}) }) });
    const year = await screen.findByRole("button", {
      name: "Download the year",
    });
    await waitFor(() => expect(year).toBeEnabled());
    fireEvent.click(year);
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "destructive" }),
      ),
    );
  });

  async function file(routes: Record<string, unknown>, over = {}) {
    open(at, { [TDS]: tdsReads(over), ...routes });
    await screen.findByText(/1 record not filed/);
    press("Say it’s filed", await row(/FY 2026-27 Q1/));
    type("Acknowledgement number", " ACK-77 ");
    type("Reason", "filed on TRACES");
  }

  it("records a filing against the return file it marks", async () => {
    await file({ [`POST ${TDS}`]: { message: "Updated 3 records" } });
    await screen.findByText(
      /Marks the 3 records in the return file of 5 Oct 2026, 7:25 am IST/,
    );
    await confirm("Save the filing");
    await waitFor(() => expect(sent()).toHaveLength(1));
    // The route's own schema, which refuses a key it does not take.
    expect(
      z
        .object({ ...tdsFilingShape, reason: z.string() })
        .strict()
        .safeParse(sent()[0].body).success,
    ).toBe(true);
    expect(sent()[0].body).toEqual({
      financialYear: "2026-27",
      quarter: 1,
      filingDate: istDateKey(new Date()),
      ackNumber: "ACK-77",
      isReportedInForm26Q: true,
      exportedAt: "2026-10-05T01:55:00.000Z",
      reason: "filed on TRACES",
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("records nothing for a quarter with no return file", async () => {
    await file({ [`POST ${TDS}`]: {} }, { export: { export: null } });
    await screen.findByText(/has no return file yet/);
    await confirm("Save the filing");
    await screen.findByRole("alert");
    expect(sent()).toHaveLength(0);
  });

  it("keeps the dialog with the refusal when a newer return file replaced it", async () => {
    await file({
      [`POST ${TDS}`]: refusal("EXPORT_CHANGED", "A newer file was made."),
    });
    await screen.findByText(/Marks the 3 records/);
    await confirm("Save the filing");
    expect(
      await screen.findByText("A newer file was made."),
    ).toBeInTheDocument();
  });
});
