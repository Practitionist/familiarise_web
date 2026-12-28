/**
 * @vitest-environment node
 */

/**
 * An organisation sees the trials booked on the mentorship plans it owns: who, when, which plan
 * and the status. The Library and the access grants never reach a trial, so nothing shared in one does.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mockRequireOrgAccess = vi.hoisted(() => vi.fn());
const mockGetOrgAppointments = vi.hoisted(() => vi.fn());

vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireOrgAccess: (...a: unknown[]) => mockRequireOrgAccess(...a),
}));

vi.mock("../../lib/data/org-appointments", () => ({
  __esModule: true,
  getOrgAppointments: (...a: unknown[]) => mockGetOrgAppointments(...a),
}));

import {
  buildWhere,
  orgOwnedAppointmentWhere,
} from "../../lib/api/scope/list-appointments";
import {
  orgAppointmentSearchWhere,
  orgAppointmentStatusWhere,
} from "../../lib/appointments/org-list-filters";
import { GET } from "../../app/api/organizations/[orgId]/appointments/route";

const ORG = "org-acme";

function get(query: string) {
  return GET(
    new Request(
      `http://localhost/api/organizations/${ORG}/appointments${query}`,
    ) as never,
    { params: Promise.resolve({ orgId: ORG }) },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockRequireOrgAccess.mockResolvedValue({
    session: { user: { id: "user-1" } },
    member: { id: "member-1", role: "MANAGER" },
    org: { id: ORG },
  });
  mockGetOrgAppointments.mockResolvedValue({
    items: [],
    total: 0,
    page: 1,
    perPage: 20,
  });
});

describe("GET /api/organizations/[orgId]/appointments", () => {
  it("accepts every type an organisation holds, trials included", async () => {
    for (const type of [
      "CONSULTATION",
      "MENTORSHIP",
      "WEBINAR",
      "CLASS",
      "TRIAL",
    ]) {
      const res = await get(`?appointmentType=${type}`);
      expect(res.status).toBe(200);
      expect(mockGetOrgAppointments).toHaveBeenLastCalledWith(
        ORG,
        expect.objectContaining({ appointmentType: type }),
      );
    }
  });
});

describe("which reads reach a trial", () => {
  const onOwnPlan = {
    trial: {
      mentorshipPlan: expect.objectContaining({ organizationId: ORG }),
    },
  };

  it("lists the trials on the organisation's own plans", () => {
    const where = buildWhere({
      scope: { kind: "org", orgId: ORG },
      userId: "",
    });
    expect(where.OR).toContainEqual(onOwnPlan);
  });

  it("keeps them out of the rule the Library and the access grants share", () => {
    expect(JSON.stringify(orgOwnedAppointmentWhere(ORG))).not.toContain(
      "trial",
    );
  });

  it("finds a trial by its plan, its expert and its learner", () => {
    const search = JSON.stringify(orgAppointmentSearchWhere(ORG, "asha"));
    expect(search.match(/"trial"/g)).toHaveLength(3);
  });

  it.each([
    ["waiting", ["AWAITING_PAYMENT"]],
    ["confirmed", ["SCHEDULED"]],
    ["completed", ["COMPLETED", "CONVERTED"]],
    ["cancelled", ["CANCELLED"]],
  ] as const)("reads %s as the trial's own statuses", (status, stored) => {
    expect(orgAppointmentStatusWhere(status).OR).toContainEqual({
      trial: { status: { in: [...stored] } },
    });
  });
});
