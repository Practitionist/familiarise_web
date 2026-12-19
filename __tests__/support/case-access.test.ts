/** @jest-environment node */
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: { findUnique: jest.fn(), findMany: jest.fn() },
    appointment: { findMany: jest.fn() },
    expertProfile: { findMany: jest.fn() },
  },
}));
import {
  ORG_FILED_CASE_TITLE,
  ORG_SENSITIVE_PERSONAL_CATEGORIES,
  ORG_SENSITIVE_PERSONAL_ISSUE_TYPES,
  canCorrespondOnCase,
  projectCaseForViewer,
  caseCorrespondentIds,
  visibleCaseAccess,
  visibleCaseWhere,
} from "../../lib/support/case-access";
const prismaMock = jest.requireMock<{
  default: {
    orgMembership: { findUnique: jest.Mock; findMany: jest.Mock };
    appointment: { findMany: jest.Mock };
    expertProfile: { findMany: jest.Mock };
  };
}>("../../lib/prisma").default;
const membership = prismaMock.orgMembership;
const appointment = prismaMock.appointment;
const expertProfile = prismaMock.expertProfile;
const personal = {
  ownershipScope: "PERSONAL" as const,
  organizationId: "org",
  requesterUserId: "subject",
  submitterUserId: "filer",
  externalRequesterEmail: null,
};
beforeEach(() => {
  jest.clearAllMocks();
  membership.findMany.mockResolvedValue([]);
  membership.findUnique.mockResolvedValue(null);
  appointment.findMany.mockResolvedValue([]);
  expertProfile.findMany.mockResolvedValue([]);
});
it("organization tagging does not grant access to a member's personal correspondence", async () => {
  expect(
    await canCorrespondOnCase(personal, {
      userId: "subject",
      role: "USER",
    }),
  ).toBe(false);
  expect(
    await canCorrespondOnCase(personal, { userId: "filer", role: "USER" }),
  ).toBe(true);
  expect(membership.findUnique).not.toHaveBeenCalled();
});
it.each([
  ["OWNER", true, true],
  ["MAINTAINER", true, true],
  ["MANAGER", true, false],
  ["SUPPORT", true, false],
  ["BILLING_ADMIN", false, true],
  ["LEARNER", false, false],
] as const)(
  "%s has the correct operations and billing correspondence grants",
  async (role, operations, billing) => {
    membership.findUnique.mockResolvedValue({ role, status: "ACTIVE" });
    expect(
      await canCorrespondOnCase(
        { ...personal, ownershipScope: "ORG_OPERATIONS" },
        { userId: "successor", role: "ORG_OPERATOR" },
      ),
    ).toBe(operations);
    expect(
      await canCorrespondOnCase(
        { ...personal, ownershipScope: "ORG_BILLING" },
        { userId: "successor", role: "ORG_OPERATOR" },
      ),
    ).toBe(billing);
  },
);
it("the original filer loses organization correspondence when their membership ends", async () => {
  membership.findUnique.mockResolvedValue({ role: "OWNER", status: "REMOVED" });
  expect(
    await canCorrespondOnCase(
      { ...personal, ownershipScope: "ORG_BILLING" },
      { userId: "filer", role: "ORG_OPERATOR" },
    ),
  ).toBe(false);
});
it("billing notifications go only to current eligible correspondents", async () => {
  membership.findMany.mockResolvedValue([
    { userId: "owner", role: "OWNER" },
    { userId: "support", role: "SUPPORT" },
    { userId: "billing", role: "BILLING_ADMIN" },
  ]);
  expect(
    await caseCorrespondentIds({ ...personal, ownershipScope: "ORG_BILLING" }),
  ).toEqual(["owner", "billing"]);
  expect(membership.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { organizationId: "org", status: "ACTIVE" },
    }),
  );
});
it("external complainants cannot be mistaken for the queue custodian's personal cases", async () => {
  expect(
    await canCorrespondOnCase(
      { ...personal, externalRequesterEmail: "outside@example.invalid" },
      { userId: "filer", role: "USER" },
    ),
  ).toBe(false);
  expect(
    await visibleCaseWhere({ userId: "filer", role: "USER" }),
  ).toMatchObject({ externalRequesterEmail: null });
});
it("gives a co-presenter no arm into a case another person opened about the plan", async () => {
  const access = await visibleCaseAccess({
    userId: "presenter",
    role: "USER",
  });
  // Lists match the viewer's own and organisation cases only; nothing reaches through a booking.
  expect(JSON.stringify(access.where)).not.toContain("appointment");
  const learnersCase = {
    ownershipScope: "PERSONAL" as const,
    organizationId: null,
    submitterUserId: "learner",
    appointmentId: "appt-presenter",
    externalRequesterEmail: null,
    category: null,
    issueType: null,
  };
  expect(access.canCorrespond(learnersCase)).toBe(false);
  expect(
    access.canCorrespond({ ...learnersCase, submitterUserId: "presenter" }),
  ).toBe(true);
  expect(appointment.findMany).not.toHaveBeenCalled();
});

it("redacts a self-filed case for a viewer without a current thread grant", () => {
  const row = {
    ...personal,
    id: "case-1",
    requesterUserId: "filer",
    referenceNumber: "FAM-2026-000001",
    status: "OPEN" as const,
    category: "PAYMENT_STATUS",
    createdAt: new Date("2026-10-19T10:00:00Z"),
    title: "Private payment details",
  };
  expect(projectCaseForViewer(row, "subject", false)).toMatchObject({
    summaryOnly: true,
    summary: { title: ORG_FILED_CASE_TITLE },
  });
  expect(projectCaseForViewer(row, "filer", true).summaryOnly).toBe(false);
});
