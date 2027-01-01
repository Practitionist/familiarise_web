/**
 * @vitest-environment jsdom
 */
/**
 * The actions on a person's and an organisation's record: each sends the URL,
 * method and body its route parses, shows a refusal in the route's words with
 * the dialog still open, is absent for staff, and sends once on a double press.
 * Only `fetch` is stubbed.
 */
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { z } from "zod";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/dashboard/admin/users/u-1",
  useSearchParams: () => new URLSearchParams(),
}));

import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { OrgCreditLimit } from "@/components/dashboard/backoffice/organizations/OrgCreditLimit";
import { OrgInvoiceDialog } from "@/components/dashboard/backoffice/organizations/OrgInvoiceDialog";
import { ExpertTab } from "@/components/dashboard/backoffice/users/ExpertTab";
import { SignInsTab } from "@/components/dashboard/backoffice/users/SignInsTab";
import { resolveBackofficeCapability } from "@/lib/backoffice/capability";
import type { OrgDetail } from "@/lib/backoffice/org-detail";
import type { OrgInvoiceRow } from "@/lib/backoffice/org-detail-schemas";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { receivedOnSchema } from "@/schemas/backoffice/invoice-receipt";

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

// Each mirrors its route's body; strict, so an extra key fails here too.
const reasonOnly = z.strictObject({ reason: opsReasonSchema });
const unfreezeBody = z.strictObject({
  payee: z.enum(["EXPERT", "ORG"]),
  payeeId: z.string().min(1),
  reason: opsReasonSchema,
});
const amountPaise = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const repaymentBody = z.strictObject({
  amountPaise,
  bankReference: z.string().regex(/^[A-Za-z0-9]{6,35}$/),
  receivedOn: z.string().date(),
  reason: opsReasonSchema,
});
const writeOffBody = z.strictObject({
  amountPaise,
  idempotencyKey: z.string().uuid(),
  reason: opsReasonSchema,
});
const creditLimitBody = z.strictObject({
  creditLimitPaise: z.number().int().min(0).nullable(),
  reason: opsReasonSchema,
});
const transferBody = z.strictObject({
  utr: z.string().regex(/^[A-Za-z0-9]{6,32}$/),
  amountPaise: z.number().int().positive().max(1_000_000_000),
  receivedOn: receivedOnSchema,
  reason: opsReasonSchema,
});
const voidBody = z.strictObject({
  mode: z.enum(["REBILL", "FORGIVE"]),
  reason: opsReasonSchema,
});

const EXPERT = {
  expertProfileId: "ep-1",
  earnings: { pendingPaise: 100, paidPaise: 200 },
  payouts: [],
  verifications: [],
  pan: null,
  panFailed: false,
  payoutsFrozen: true as boolean | null,
  strikes: { windowDays: 90, count: 0, reviewAt: 3, recent: [] },
  collaborations: [],
};
const SESSIONS = {
  sessions: [
    {
      id: "s1",
      label: "Chrome on Windows",
      ipAddress: null,
      createdAt: "2026-12-01T04:00:00.000Z",
      lastSeenAt: "2026-12-02T04:00:00.000Z",
    },
  ],
  companySignIn: {
    identities: [
      {
        providerId: "acme-okta",
        organizationName: "Acme",
        linkedAt: "2026-06-01T04:00:00.000Z",
      },
    ],
    lastSignInAt: "2026-12-01T04:00:00.000Z",
    bookings: 3,
    payments: 2,
  },
  addressMoves: [],
  addressCheck: {
    onCompanyAddress: false,
    facts: { ownOnly: false, kinds: [] },
    moveObjectedAt: null,
  },
  addressMoveRequest: null,
  erasureToAgree: null,
};

interface Write {
  url: string;
  method: string;
  body: Record<string, unknown>;
}
let writes: Write[] = [];
const originalFetch = global.fetch;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** Reads answer from the fixtures; each write is recorded and answered by `answer`. */
function serve({
  answer = () => Promise.resolve(json({})),
  expert = EXPERT,
}: {
  answer?: () => Promise<Response>;
  expert?: typeof EXPERT;
} = {}) {
  writes = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method && init.method !== "GET") {
      writes.push({
        url,
        method: init.method,
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      });
      return answer();
    }
    if (url.endsWith("/sections/expert")) return json(expert);
    if (url.endsWith("/debt")) return json({ owedPaise: 72_000 });
    if (url.endsWith("/sessions")) return json(SESSIONS);
    return json({});
  }) as unknown as typeof fetch;
}
const refuse = (error: string) => () =>
  Promise.resolve(json({ error, code: "REFUSED" }, 409));
/** A write that stays in flight, so a second press meets a pending door. */
const hang = () => new Promise<Response>(() => {});

afterEach(() => {
  global.fetch = originalFetch;
});

function show(ui: ReactNode, role: "ADMIN" | "STAFF" = "ADMIN") {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider
        value={resolveBackofficeCapability(
          role,
          role === "ADMIN" ? "admin" : "staff",
        )!}
        viewerId="op-1"
      >
        {ui}
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

const signIns = <SignInsTab userId="u-1" name="Sana" />;
const expertTab = (
  <ExpertTab userId="u-1" name="Rohan" verification="VERIFIED" />
);
const org = (
  over: Partial<NonNullable<OrgDetail["billingAccount"]>> = {},
): OrgDetail =>
  ({
    id: "org-1",
    name: "Acme",
    status: "ACTIVE",
    billingAccount: {
      id: "ba-1",
      fundingSource: "INVOICE",
      currency: "INR",
      walletBalancePaise: null,
      creditLimitPaise: 500_000_00,
      ...over,
    },
  }) as OrgDetail;
const invoice = (status: OrgInvoiceRow["status"]): OrgInvoiceRow => ({
  id: "inv-1",
  invoiceNumber: "ACME/26-27/0007",
  outstandingPaise: 1_800_000,
  settledByCreditNote: false,
  creditTaken: [],
  creditSent: [],
  status,
  totalPaise: 1_800_000,
  currency: "INR",
  issuedAt: "2026-12-01T04:00:00.000Z",
  dueDate: "2026-12-20T04:00:00.000Z",
});
const invoiceDialog = (status: OrgInvoiceRow["status"], onClose = vi.fn()) => (
  <OrgInvoiceDialog
    orgId="org-1"
    orgName="Acme"
    invoice={invoice(status)}
    onClose={onClose}
    onDone={vi.fn()}
  />
);

const dialog = () => within(screen.getByRole("dialog"));
const press = (name: string) =>
  fireEvent.click(dialog().getByRole("button", { name }));
const fill = (label: string | RegExp, value: string) =>
  fireEvent.change(dialog().getByLabelText(label), { target: { value } });
const pick = (name: RegExp) =>
  fireEvent.click(dialog().getByRole("radio", { name }));
const open = async (name: string) => {
  fireEvent.click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog");
};

/** The one write, checked against its route: URL, method and parsed body. */
async function sent(url: string, method: string, schema: z.ZodTypeAny) {
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0].url).toBe(url);
  expect(writes[0].method).toBe(method);
  return schema.parse(writes[0].body) as Record<string, unknown>;
}

/** The route's own words appear and the dialog stays. */
async function refusedWith(words: string) {
  expect(await screen.findByText(words)).toBeInTheDocument();
  expect(screen.getByRole("dialog")).toBeInTheDocument();
}

interface Action {
  name: string;
  url: string;
  method: string;
  schema: z.ZodTypeAny;
  ui: ReactNode;
  /** Opens the dialog and fills it, up to but not including the last press. */
  prepare: () => Promise<void>;
  submit: string;
  body: Record<string, unknown>;
}

const BASE = "/api/admin/organizations/org-1";
const ACTIONS: Action[] = [
  {
    name: "remove a company sign-in",
    url: "/api/admin/users/u-1/sso-identity/unlink",
    method: "POST",
    schema: z.strictObject({
      providerId: z.string(),
      caseReference: z.string(),
      samePerson: z.literal(true),
      reason: opsReasonSchema,
    }),
    ui: signIns,
    prepare: async () => {
      await open("Remove company sign-in");
      fill("Support case the owner opened", "FAM-1");
      fill("How you checked it is the same person", "Video call");
      const remove = dialog().getByRole("button", { name: "Remove sign-in" });
      expect(remove).toBeDisabled();
      pick(/^No/);
      expect(remove).toBeDisabled();
      expect(dialog().getByRole("alert")).toHaveTextContent(
        "must not get into this account",
      );
      pick(/^Yes/);
    },
    submit: "Remove sign-in",
    body: {
      providerId: "acme-okta",
      caseReference: "FAM-1",
      samePerson: true,
      reason: "Video call",
    },
  },
  {
    name: "sign out everywhere",
    url: "/api/admin/users/u-1/sessions/revoke",
    method: "POST",
    schema: reasonOnly,
    ui: signIns,
    prepare: async () => {
      await open("Sign out everywhere");
      fill("Why", "Account was taken over");
    },
    submit: "Sign out everywhere",
    body: { reason: "Account was taken over" },
  },
  {
    name: "unfreeze payouts",
    url: "/api/admin/payout-accounts/unfreeze",
    method: "POST",
    schema: unfreezeBody,
    ui: expertTab,
    prepare: async () => {
      await open("Unfreeze");
      fill("How you checked it was them", "Called them back");
    },
    submit: "Unfreeze",
    body: { payee: "EXPERT", payeeId: "ep-1", reason: "Called them back" },
  },
  {
    name: "record a repayment",
    url: "/api/admin/experts/ep-1/debt/repayments",
    method: "POST",
    schema: repaymentBody,
    ui: expertTab,
    prepare: async () => {
      await open("Change");
      pick(/^They paid us back/);
      fill("Amount", "720");
      fill("Bank reference (UTR)", "UTR123456");
      fill("Date it arrived", "2026-12-01");
      fill("Why", "Paid by transfer");
    },
    submit: "Save",
    body: {
      amountPaise: 72_000,
      bankReference: "UTR123456",
      receivedOn: "2026-12-01",
      reason: "Paid by transfer",
    },
  },
  {
    name: "write off",
    url: "/api/admin/experts/ep-1/debt/write-offs",
    method: "POST",
    schema: writeOffBody,
    ui: expertTab,
    prepare: async () => {
      await open("Change");
      pick(/^We forgive it/);
      fill("Amount", "100.50");
      fill("Why", "Agreed with finance");
    },
    submit: "Save",
    body: { amountPaise: 10_050, reason: "Agreed with finance" },
  },
  {
    name: "change the credit limit",
    url: `${BASE}/billing-account`,
    method: "PATCH",
    schema: creditLimitBody,
    ui: <OrgCreditLimit org={org()} />,
    prepare: async () => {
      await open("Change");
      fill("The most it can owe", "250000");
      fill("Why", "Reviewed with finance");
    },
    submit: "Save",
    body: { creditLimitPaise: 25_000_000, reason: "Reviewed with finance" },
  },
  {
    name: "note a bank transfer",
    url: `${BASE}/invoices/inv-1/payments`,
    method: "POST",
    schema: transferBody,
    ui: invoiceDialog("ISSUED"),
    prepare: async () => {
      pick(/^They paid by bank transfer/);
      fill("Amount received", "18000");
      fill("Date it arrived", "2026-12-02");
      fill("Bank reference (UTR)", "HDFC0001234");
      fill("Why", "Seen on the statement");
    },
    submit: "Save the bank transfer",
    body: {
      utr: "HDFC0001234",
      amountPaise: 1_800_000,
      reason: "Seen on the statement",
    },
  },
  ...(
    [
      ["REBILL", /^Bill them again/],
      ["FORGIVE", /^Forgive the amount/],
    ] as const
  ).map(([mode, choice]): Action => ({
    name: `cancel an invoice (${mode})`,
    url: `${BASE}/invoices/inv-1/void`,
    method: "POST",
    schema: voidBody,
    ui: invoiceDialog("OVERDUE"),
    prepare: async () => {
      pick(/^Cancel the invoice/);
      pick(choice);
      fill("Why", "Raised in error");
    },
    submit: "Cancel the invoice",
    body: { mode, reason: "Raised in error" },
  })),
  {
    name: "send a held draft",
    url: `${BASE}/invoices/inv-1/issue`,
    method: "POST",
    schema: reasonOnly,
    ui: invoiceDialog("DRAFT"),
    prepare: async () => {
      fill("Why", "Address now filled in");
    },
    submit: "Send the invoice",
    body: { reason: "Address now filled in" },
  },
];

describe.each(ACTIONS)("$name", (action) => {
  it("sends what its route parses", async () => {
    serve();
    show(action.ui);
    await action.prepare();
    press(action.submit);
    const body = await sent(action.url, action.method, action.schema);
    expect(body).toMatchObject(action.body);
  });

  it("shows the route's refusal and keeps the dialog open", async () => {
    serve({ answer: refuse("That is not allowed right now.") });
    show(action.ui);
    await action.prepare();
    press(action.submit);
    await refusedWith("That is not allowed right now.");
  });

  it("sends once on a double press", async () => {
    serve({ answer: hang });
    show(action.ui);
    await action.prepare();
    const button = dialog().getByRole("button", { name: action.submit });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes).toHaveLength(1);
  });
});

describe("a write-off", () => {
  it("keeps one key when it is tried again", async () => {
    let tries = 0;
    serve({
      answer: () =>
        ++tries === 1
          ? refuse("Try again.")()
          : Promise.resolve(json({ status: "written_off" })),
    });
    show(expertTab);
    await ACTIONS.find((a) => a.name === "write off")!.prepare();
    press("Save");
    await refusedWith("Try again.");
    press("Save");
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1].body.idempotencyKey).toBe(writes[0].body.idempotencyKey);
  });
});

describe("a repayment's bank reference", () => {
  it.each(["12345", "UTR-123456", "A".repeat(36)])(
    "%s keeps Save off",
    async (reference) => {
      serve();
      show(expertTab);
      await ACTIONS.find((a) => a.name === "record a repayment")!.prepare();
      fill("Bank reference (UTR)", reference);
      expect(dialog().getByRole("button", { name: "Save" })).toBeDisabled();
    },
  );
});

describe("the credit limit", () => {
  const change = () =>
    ACTIONS.find((a) => a.name === "change the credit limit")!.prepare();

  it("refuses an emptied amount instead of removing the limit", async () => {
    serve();
    show(<OrgCreditLimit org={org()} />);
    await change();
    fill("The most it can owe", "");
    press("Save");
    await refusedWith("Enter the limit as an amount in rupees.");
    expect(writes).toEqual([]);
  });

  it("removes it only when No limit is chosen", async () => {
    serve();
    show(<OrgCreditLimit org={org()} />);
    await change();
    pick(/^No limit/);
    press("Save");
    const body = await sent(
      `${BASE}/billing-account`,
      "PATCH",
      creditLimitBody,
    );
    expect(body.creditLimitPaise).toBeNull();
  });

  it.each(["WALLET", "LICENSE", "PERSONAL"] as const)(
    "has no panel for %s funding, which never reads it",
    (fundingSource) => {
      serve();
      show(<OrgCreditLimit org={org({ fundingSource })} />);
      expect(screen.queryByText("Most it can owe us")).toBeNull();
    },
  );
});

describe("staff", () => {
  it("see the sign-ins with no sign-out", async () => {
    serve();
    show(signIns, "STAFF");
    await screen.findByText("Chrome on Windows");
    expect(
      screen.queryByRole("button", { name: "Sign out everywhere" }),
    ).toBeNull();
  });

  it("see the frozen payouts and the debt with no door", async () => {
    serve();
    show(expertTab, "STAFF");
    await screen.findByText("They owe us");
    expect(screen.getByText("An admin unfreezes")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unfreeze" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
  });

  it("see the credit limit with no change", () => {
    serve();
    show(<OrgCreditLimit org={org()} />, "STAFF");
    expect(screen.getByText("Most it can owe us")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
  });

  it.each([
    ["ISSUED", 1],
    ["OVERDUE", 1],
    // It has no document until it is sent.
    ["DRAFT", 0],
  ] as const)(
    "can only download a %s invoice (documents: %s)",
    (status, documents) => {
      serve();
      show(invoiceDialog(status), "STAFF");
      expect(
        dialog().queryAllByRole("link", { name: "Download the invoice" }),
      ).toHaveLength(documents);
      expect(dialog().queryByRole("radio")).toBeNull();
      expect(dialog().queryByLabelText("Why")).toBeNull();
      // The corner cross and the footer button, both only closing.
      for (const button of dialog().getAllByRole("button")) {
        expect(button).toHaveTextContent("Close");
      }
    },
  );
});

describe("frozen payouts that could not be read", () => {
  it("says they could not be checked, not that they are fine", async () => {
    serve({ expert: { ...EXPERT, payoutsFrozen: null } });
    show(expertTab);
    expect(
      await screen.findByText(
        "Whether their payouts are frozen could not be checked",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unfreeze" })).toBeNull();
  });
});
