/**
 * @vitest-environment node
 */

/**
 * B2B gap 8 — a payer admin can see what their org paid for and nobody booked.
 *
 * The org Requests page gates on holding a consultant profile, because
 * allocation is a delivery act. That was right about the CONTROLS and wrong
 * about the page: an OWNER who does not deliver was redirected away, so an
 * org-funded booking with no times against it appeared on exactly one surface
 * in the product — the delivering expert's — and the people paying for it had
 * no way to notice it was stuck.
 *
 * Three cases pinned here: the expert still gets the allocation surface, the
 * payer admin is sent (308) to the same queue read-only — Appointments ›
 * Unscheduled since #1527 Q7 — and everyone else is still sent home rather
 * than shown a page with nothing on it for them.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { canActForOrg } from "../../lib/booking/org-actor";

const mockRequireOrgAccess = vi.hoisted(() => vi.fn());
const mockRedirect = vi.hoisted(() =>
  vi.fn((path: string) => {
    // Next's redirect() throws; a mock that returns would let the caller keep
    // running past a gate it was supposed to be stopped by.
    throw new Error(`NEXT_REDIRECT:${path}`);
  }),
);

vi.mock("next/navigation", () => ({
  __esModule: true,
  redirect: (path: string) => mockRedirect(path),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));

// org-actor pulls in the Prisma client for its sibling lookup; this test only
// needs the pure role predicate beside it.
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { orgMembership: { findUnique: vi.fn() } },
}));

vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireOrgAccess: (...a: unknown[]) => mockRequireOrgAccess(...a),
}));

vi.mock(
  "../../app/dashboard/organization/[orgId]/requests/RequestsClient",
  () => ({
    __esModule: true,
    RequestsClient: () => null,
  }),
);

import OrgRequestsPage from "../../app/dashboard/organization/[orgId]/requests/page";
import { RequestsClient } from "../../app/dashboard/organization/[orgId]/requests/RequestsClient";

const ORG = "org-acme";

function grant(member: Record<string, unknown>) {
  return { session: { user: { id: "user-1" } }, member, org: { id: ORG } };
}

/** Which of the two surfaces did the page actually mount? */
function mountedComponents(element: unknown): unknown[] {
  const found: unknown[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== "object") return;
    const el = node as { type?: unknown; props?: { children?: unknown } };
    if (el.type) found.push(el.type);
    if (el.props?.children) walk(el.props.children);
  };
  walk(element);
  return found;
}

async function renderPage() {
  return OrgRequestsPage({
    params: Promise.resolve({ orgId: ORG }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

const UNSCHEDULED = `/dashboard/organization/${ORG}/appointments?tab=unscheduled`;

describe("who may open the org Requests page", () => {
  it("an EXPERT member still gets the allocation surface", async () => {
    mockRequireOrgAccess.mockResolvedValue(
      grant({ role: "EXPERT", expertProfileId: "consultant-1" }),
    );

    const mounted = mountedComponents(await renderPage());

    expect(mounted).toContain(RequestsClient);
    expect(mockRedirect).not.toHaveBeenCalled();
  });

  // #1527 decision 8 — MANAGER reads Unscheduled too.
  it.each(["OWNER", "MAINTAINER", "MANAGER"])(
    "a %s who does not deliver is sent to Appointments › Unscheduled",
    async (role) => {
      mockRequireOrgAccess.mockResolvedValue(
        grant({ role, expertProfileId: null }),
      );

      // No allocation controls: choosing times is still the expert's act.
      await expect(renderPage()).rejects.toThrow(
        `NEXT_REDIRECT:${UNSCHEDULED}`,
      );
      expect(mockRedirect).toHaveBeenCalledWith(UNSCHEDULED);
    },
  );

  it("a LEARNER with no consultant profile is still sent home", async () => {
    mockRequireOrgAccess.mockResolvedValue(
      grant({ role: "LEARNER", expertProfileId: null }),
    );

    await expect(renderPage()).rejects.toThrow("NEXT_REDIRECT");
    expect(mockRedirect).toHaveBeenCalledWith(
      `/dashboard/organization/${ORG}/home`,
    );
  });

  it("a SUPPORT is sent home — operations.read is not the payer role", async () => {
    mockRequireOrgAccess.mockResolvedValue(
      grant({ role: "SUPPORT", expertProfileId: null }),
    );

    await expect(renderPage()).rejects.toThrow("NEXT_REDIRECT");
  });
});

describe("canActForOrg (#1527 decision 8)", () => {
  it("MANAGER may reschedule an org-funded booking but not cancel it", () => {
    expect(canActForOrg("MANAGER", "reschedule")).toBe(true);
    expect(canActForOrg("MANAGER", "cancel")).toBe(false);
  });

  it("cancel (it refunds) stays with the two roles that answer for money", () => {
    for (const role of ["OWNER", "MAINTAINER"] as const) {
      expect(canActForOrg(role, "cancel")).toBe(true);
      expect(canActForOrg(role, "reschedule")).toBe(true);
    }
    for (const role of ["BILLING_ADMIN", "MEMBER", "SUPPORT"] as const) {
      expect(canActForOrg(role, "cancel")).toBe(false);
      expect(canActForOrg(role, "reschedule")).toBe(false);
    }
    expect(canActForOrg(null, "reschedule")).toBe(false);
    expect(canActForOrg(undefined, "cancel")).toBe(false);
  });
});
