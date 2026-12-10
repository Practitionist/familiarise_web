/**
 * @jest-environment jsdom
 */

/**
 * A dispute's page: the header first, the owner only when a second admin
 * exists, the evidence as a list of what was sent, one deadline, and the links
 * out to Razorpay and the trace.
 */

import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let mockCanManage = true;
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => "/dashboard/admin/disputes/d1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      viewerId: "admin-1",
      can: (surface: string) =>
        surface === "disputes.manage" ? mockCanManage : true,
    }),
  }),
);
jest.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

import { DisputeDetailPage } from "../../components/dashboard/shared/DisputeDetailPage";

// jsdom has no media queries; the reason dialog reads one.
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const DAY = 24 * 60 * 60 * 1000;

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: "0199a1b2-0000-7000-8000-00000000000d",
    disputeId: "disp_Q1w2e3r4t5y6u7",
    amountPaise: 150_000,
    currency: "INR",
    status: "NEEDS_RESPONSE",
    reason: "fraudulent",
    paymentGateway: "RAZORPAY",
    paymentId: "pay-row-1",
    dueBy: new Date(Date.now() + 1.5 * DAY).toISOString(),
    isChargeRefundable: false,
    evidence: null,
    evidenceSubmittedAt: null,
    assignedToUserId: null,
    assignedTo: null,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-02T00:00:00Z",
    payment: {
      id: "pay-row-1",
      paymentIntent: "order_Q1w2e3r4t5y6u7",
      paymentStatus: "SUCCEEDED",
      amountPaise: 150_000,
      currency: "INR",
      paymentMethod: "CARD",
      createdAt: "2026-11-01T00:00:00Z",
      user: { id: "user-1", name: "Priya Anderson" },
      booking: { id: "appt-1", type: "CONSULTATION", title: "Career coaching" },
    },
    evidencePack: null,
    ...overrides,
  };
}

const originalFetch = global.fetch;
let calls: { url: string; init?: RequestInit }[] = [];
function renderDispute(
  body: unknown,
  props: { showOwner?: boolean } = {},
  patchStatus = 200,
) {
  calls = [];
  global.fetch = jest.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      if (init?.method === "PATCH") {
        return {
          ok: patchStatus < 400,
          status: patchStatus,
          json: async () => ({}),
        };
      }
      return { ok: true, status: 200, json: async () => body };
    },
  ) as unknown as typeof fetch;
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <DisputeDetailPage disputeId="d1" {...props} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mockCanManage = true;
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("the header", () => {
  it("comes first, with the state, the copyable dispute id and the links out", async () => {
    renderDispute(detail());
    const title = await screen.findByRole("heading", { level: 1 });
    expect(title.textContent).toBe("Dispute");
    const header = title.closest("header");
    expect(header).not.toBeNull();
    // Nothing renders above the header.
    expect(header?.previousElementSibling).toBeNull();

    const head = within(header as HTMLElement);
    expect(head.getByText("Needs response")).toBeInTheDocument();
    expect(
      head.getByRole("button", { name: "Copy dispute id" }),
    ).toBeInTheDocument();
    const razorpay = head.getByRole("link", { name: /Open in Razorpay/ });
    expect(razorpay).toHaveAttribute(
      "href",
      "https://dashboard.razorpay.com/app/disputes/disp_Q1w2e3r4t5y6u7",
    );
    expect(razorpay).toHaveAttribute("target", "_blank");
    expect(razorpay.getAttribute("rel")).toContain("noopener");
    expect(head.getByRole("link", { name: "Open in Trace" })).toHaveAttribute(
      "href",
      expect.stringContaining("pay-row-1"),
    );
    expect(head.getByRole("link", { name: "Disputes" })).toHaveAttribute(
      "href",
      "/dashboard/admin/money/disputes",
    );
  });

  it("shows no owner while there is one admin", async () => {
    renderDispute(
      detail({ assignedTo: { id: "admin-1", name: "Meera Iyer" } }),
    );
    await screen.findByRole("heading", { level: 1 });
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Owner");
    expect(text).not.toContain("Meera Iyer");
    expect(text).not.toMatch(/chargeback owner/i);
    expect(screen.queryByRole("button", { name: "Assign to me" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("names the owner in the header once a second admin exists, and claims with a reason through the same request", async () => {
    renderDispute(detail(), { showOwner: true });
    const title = await screen.findByRole("heading", { level: 1 });
    const head = within(title.closest("header") as HTMLElement);
    expect(head.getByText("Owner: Unassigned")).toBeInTheDocument();
    expect(head.queryByRole("button", { name: "Unassign" })).toBeNull();

    fireEvent.click(head.getByRole("button", { name: "Assign to me" }));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", {
      name: "Assign to me",
    });
    expect(confirm).toBeDisabled();
    fireEvent.change(within(dialog).getByRole("textbox"), {
      target: { value: "I filed the last response" },
    });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(calls.some((call) => call.init?.method === "PATCH")).toBe(true),
    );
    const patch = calls.find((call) => call.init?.method === "PATCH");
    expect(patch?.url).toBe("/api/admin/disputes/d1");
    expect(JSON.parse(String(patch?.init?.body))).toEqual({
      assignedToUserId: "admin-1",
      expectedUpdatedAt: "2026-11-02T00:00:00Z",
      reason: "I filed the last response",
    });
  });

  it("lets staff read the owner but not change it", async () => {
    mockCanManage = false;
    renderDispute(
      detail({
        assignedToUserId: "admin-2",
        assignedTo: { id: "admin-2", name: "Meera Iyer" },
      }),
      { showOwner: true },
    );
    expect(await screen.findByText("Owner: Meera Iyer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assign to me" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Unassign" })).toBeNull();
  });
});

describe("the evidence", () => {
  const submitted = {
    gateway: "RAZORPAY",
    action: "submit",
    summary: "The learner attended both sessions.",
    amountPaise: null,
    documents: {
      proof_of_service: ["doc_A1", "doc_A2"],
      others: [{ type: "Chat export", document_ids: ["doc_B1"] }],
    },
    savedAt: "2026-11-03T10:00:00.000Z",
    courier_reference: "BLR-7781",
  };

  it("lists what was sent by kind, with the note and when, and an unknown key as a plain line", async () => {
    renderDispute(
      detail({
        status: "UNDER_REVIEW",
        evidence: submitted,
        evidenceSubmittedAt: "2026-11-03T10:00:00.000Z",
      }),
    );
    const heading = await screen.findByRole("heading", { name: "Evidence" });
    const evidence = within(heading.closest("section") as HTMLElement);
    expect(evidence.getByText("Proof of service")).toBeInTheDocument();
    expect(evidence.getByText("doc_A1")).toBeInTheDocument();
    expect(evidence.getByText("doc_A2")).toBeInTheDocument();
    expect(evidence.getByText("Chat export")).toBeInTheDocument();
    expect(evidence.getByText("doc_B1")).toBeInTheDocument();
    expect(
      evidence.getByText("The learner attended both sessions."),
    ).toBeInTheDocument();
    expect(evidence.getByText(/^Sent/)).toBeInTheDocument();
    // A key with no known meaning reads "label: value".
    const unknown = evidence.getByText("BLR-7781").closest("li");
    expect(unknown?.textContent).toBe("Courier reference: BLR-7781");
    // Never the stored object.
    const text = heading.closest("section")?.textContent ?? "";
    expect(text).not.toMatch(/[{}]/);
    expect(text).not.toContain('"');
    expect(text).not.toContain("document_ids");
    expect(text).not.toContain("RAZORPAY");
    expect(document.querySelector("pre")).toBeNull();
  });

  it("says a draft is saved but not sent", async () => {
    renderDispute(detail({ evidence: { ...submitted, action: "draft" } }));
    const heading = await screen.findByRole("heading", { name: "Evidence" });
    const evidence = within(heading.closest("section") as HTMLElement);
    expect(
      evidence.getByText(/A draft is saved at the gateway but not sent/),
    ).toBeInTheDocument();
    expect(evidence.getByText(/^Draft saved/)).toBeInTheDocument();
  });

  it("tells staff evidence was sent without showing it", async () => {
    mockCanManage = false;
    renderDispute(
      detail({
        status: "UNDER_REVIEW",
        evidence: undefined,
        evidenceSubmittedAt: "2026-11-03T10:00:00.000Z",
      }),
    );
    expect(
      await screen.findByText(/Only an admin can read it/),
    ).toBeInTheDocument();
  });
});

describe("notes and deadline", () => {
  it("gives staff one line, and admins no generic notes", async () => {
    mockCanManage = false;
    const staff = renderDispute(detail());
    expect(
      await screen.findByText("Only an admin can submit evidence."),
    ).toBeInTheDocument();
    let text = document.body.textContent ?? "";
    expect(text).not.toMatch(/Staff View|Read-Only|escalate/i);
    expect(text).not.toContain("Important Notes");
    expect(
      screen.queryByRole("button", { name: "Submit evidence" }),
    ).toBeNull();
    staff.unmount();

    mockCanManage = true;
    renderDispute(detail());
    await screen.findByRole("heading", { level: 1 });
    text = document.body.textContent ?? "";
    expect(text).not.toContain("Only an admin can submit evidence.");
    expect(text).not.toMatch(/Important Notes/i);
    expect(text).not.toMatch(/Be thorough/);
    expect(
      screen.getByRole("button", { name: "Submit evidence" }),
    ).toBeInTheDocument();
  });

  it("shows the deadline once, as the list words it", async () => {
    renderDispute(detail());
    await screen.findByRole("heading", { level: 1 });
    expect(screen.getAllByText("2 days left")).toHaveLength(1);
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/Urgent/);
    expect(text).not.toMatch(/days remaining/);
    expect(text.match(/Respond by/g)).toHaveLength(1);
  });

  it("uses no Stripe, Payment Intent, door or Consultant wording", async () => {
    renderDispute(detail());
    await screen.findByRole("heading", { level: 1 });
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("Stripe");
    expect(text).not.toMatch(/payment intent/i);
    expect(text).not.toMatch(/\bdoors?\b/i);
    expect(text).not.toContain("Consultant");
    // The order id is named as one.
    expect(text).toContain("Order id");
  });
});
