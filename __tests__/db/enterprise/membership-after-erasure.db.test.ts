/**
 * Every door that can make or bring back an organisation membership, against
 * the real erasure of that person on real Postgres. A request already past its
 * session check when the erasure starts waits for it and is refused, leaving no
 * live membership; one that commits first is marked ERASED by the erasure, or,
 * when it made them an organisation's only owner, stops the erasure.
 */
import { describe, expect, it, vi } from "vitest";
import "../../fixtures/erasure-vendors-succeed";
import { randomUUID } from "node:crypto";
import type { MemberStatus } from "@prisma/client";
import { NextRequest } from "next/server";
import { invitationAcceptBody } from "../../../schemas/organizations";
import { holdOpen, openDuringErasure } from "../erasure-harness";

const mockCaller = vi.hoisted(() => ({
  id: "",
  email: "",
  name: "Member",
  role: "USER",
  emailVerified: true,
  onboardingCompleted: true,
}));
const mockAccess = vi.hoisted(() => ({
  member: { id: "", role: "OWNER" },
  org: {},
}));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: { ...mockCaller } } }),
  requireOrgAccess: async () => ({
    ...mockAccess,
    session: { user: { id: "operator", name: "Operator" } },
  }),
}));
vi.mock("../../../lib/api/after-safe", () => ({
  scheduleAfter: async () => undefined,
}));

import prisma from "../../../lib/prisma";
import {
  ErasureBlockedBySoleOwnerError,
  scrubUser,
} from "../../../lib/compliance/erasure/scrub-user";
import { provisionSsoMembership } from "../../../lib/sso/jit-membership";
import { POST as acceptInvitation } from "../../../app/api/organizations/invitations/accept/route";
import { POST as createOrganization } from "../../../app/api/organizations/route";
import { PATCH as patchMember } from "../../../app/api/organizations/[orgId]/members/[memberId]/route";
import { assertNotLastOwner } from "../../../lib/enterprise/membership-guards";
import { seedUser, waitForLockWaiters } from "../seed";

type Person = { userId: string; email: string };

/** A signed-in person, and the caller every route sees. */
async function seedPerson(): Promise<Person> {
  const { userId } = await seedUser();
  const { email } = await prisma.user.update({
    where: { id: userId },
    data: { onboardingCompleted: true, emailVerified: true },
    select: { email: true },
  });
  await prisma.session.create({
    data: {
      token: randomUUID(),
      userId,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  Object.assign(mockCaller, {
    id: userId,
    email,
    role: "USER",
    onboardingCompleted: true,
  });
  return { userId, email };
}

async function seedOrgWithOwner() {
  const owner = await seedUser();
  const org = await prisma.organization.create({
    data: {
      name: "Database tier org",
      slug: `db-tier-${randomUUID()}`,
      status: "ACTIVE",
    },
    select: { id: true },
  });
  const membership = await prisma.orgMembership.create({
    data: { userId: owner.userId, organizationId: org.id, role: "OWNER" },
    select: { id: true },
  });
  mockAccess.member.id = membership.id;
  return { orgId: org.id, ownerId: owner.userId };
}

const post = (path: string, body: unknown, method = "POST") =>
  new NextRequest(`https://app.test${path}`, {
    method,
    body: JSON.stringify(body),
  });

const activeSeats = async (organizationId: string | null) =>
  organizationId
    ? prisma.orgMembership.count({
        where: { organizationId, status: "ACTIVE" },
      })
    : null;

const membershipStatuses = async (userId: string) =>
  (
    await prisma.orgMembership.findMany({
      where: { userId },
      select: { status: true },
    })
  ).map((m) => m.status);

/** What a door answered: the route's status and body, or the error it threw. */
type Answer = { status: number | string; body?: unknown };
const answerOf = async (run: () => Promise<Response>): Promise<Answer> => {
  const res = await run();
  return { status: res.status, body: await res.json() };
};

interface Door {
  /** The organisation whose roster must not grow; null when the door makes its own. */
  orgId: string | null;
  open: () => Promise<Answer>;
}

/** An invitation addressed to the person, who may already hold a membership here. */
async function acceptDoor(person: Person, held?: MemberStatus): Promise<Door> {
  const { orgId, ownerId } = await seedOrgWithOwner();
  if (held) {
    await prisma.orgMembership.create({
      data: {
        userId: person.userId,
        organizationId: orgId,
        role: "MANAGER",
        status: held,
      },
    });
  }
  const { token } = await prisma.invitation.create({
    data: {
      organizationId: orgId,
      email: person.email,
      role: "MANAGER",
      inviterId: ownerId,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
    select: { token: true },
  });
  return {
    orgId,
    open: () =>
      answerOf(() =>
        acceptInvitation(
          post(
            "/api/organizations/invitations/accept",
            invitationAcceptBody(token, true),
          ),
        ),
      ),
  };
}

async function ssoDoor(person: Person): Promise<Door> {
  const { orgId } = await seedOrgWithOwner();
  return {
    orgId,
    open: async () => {
      try {
        const outcome = await provisionSsoMembership({
          userId: person.userId,
          email: person.email,
          providerId: "oidc-db-tier",
          organizationId: orgId,
        });
        return { status: outcome.kind };
      } catch (error) {
        return error instanceof Error && "status" in error
          ? { status: String(error.status) }
          : { status: String(error) };
      }
    },
  };
}

const PHONE = () =>
  `+9198${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;

function createOrgDoor(onboarding?: Record<string, unknown>): Door {
  Object.assign(mockCaller, {
    role: onboarding ? "USER" : "ORG_OPERATOR",
    onboardingCompleted: !onboarding,
  });
  return {
    orgId: null,
    open: () =>
      answerOf(() =>
        createOrganization(
          post("/api/organizations", {
            name: "Acme Learning",
            slug: `db-tier-${randomUUID()}`,
            billingEmail: "billing@acme.example.com",
            gstStateCode: "29",
            onboarding,
          }),
        ),
      ),
  };
}

const NOT_ADDRESSED = {
  status: 403,
  body: {
    code: "INVITATION_NOT_FOR_YOU",
    error: "This invitation is not addressed to you",
  },
};
const NOT_AN_ORG_OWNER = {
  status: 403,
  body: {
    error:
      "Only organization administrators can create organizations. Sign up with the Organization Owner role to continue.",
  },
};

const DOORS: {
  name: string;
  seed: (person: Person) => Promise<Door>;
  refused: Answer;
  joined: number | string;
  /** The door leaves the person the only owner of an organisation. */
  ownsAlone?: true;
}[] = [
  {
    name: "a first-time joiner accepting an invitation",
    seed: (person) => acceptDoor(person),
    refused: NOT_ADDRESSED,
    joined: 201,
  },
  {
    name: "a removed member accepting a new invitation",
    seed: (person) => acceptDoor(person, "REMOVED"),
    refused: NOT_ADDRESSED,
    joined: 201,
  },
  {
    name: "a first SSO sign-in",
    seed: ssoDoor,
    refused: { status: "NOT_FOUND" },
    joined: "joined",
  },
  {
    name: "an organisation owner creating an organisation",
    seed: async () => createOrgDoor(),
    refused: NOT_AN_ORG_OWNER,
    joined: 201,
    ownsAlone: true,
  },
  {
    name: "a first-time owner finishing setup with their organisation",
    seed: async (person) => {
      await prisma.user.update({
        where: { id: person.userId },
        data: { onboardingCompleted: false },
      });
      return createOrgDoor({
        name: "Asha Rao",
        phone: PHONE(),
        dateOfBirth: "1990-06-15",
        termsAccepted: true,
        privacyAccepted: true,
      });
    },
    refused: NOT_AN_ORG_OWNER,
    joined: 201,
    ownsAlone: true,
  },
];

describe.each(DOORS)("$name", ({ seed, refused, joined, ownsAlone }) => {
  it("is refused when it overlaps the erasure, and leaves no live membership", async () => {
    const person = await seedPerson();
    const door = await seed(person);
    const seatsBefore = await activeSeats(door.orgId);

    const answer = await openDuringErasure(person.userId, door.open);

    expect(answer).toEqual(refused);
    expect(await membershipStatuses(person.userId)).not.toContain("ACTIVE");
    expect(await activeSeats(door.orgId)).toBe(seatsBefore);
    await expect(
      prisma.invitation.count({
        where: { userId: person.userId, status: "ACCEPTED" },
      }),
    ).resolves.toBe(0);
    await expect(
      prisma.user.findUniqueOrThrow({
        where: { id: person.userId },
        select: { name: true, phone: true },
      }),
    ).resolves.toEqual({
      name: expect.stringMatching(/^Erased User /),
      phone: null,
    });
  });

  it("commits first, and the erasure then ends the membership or refuses for a sole owner", async () => {
    const person = await seedPerson();
    const door = await seed(person);

    expect((await door.open()).status).toBe(joined);
    const erasure = scrubUser(prisma, person.userId);

    if (ownsAlone) {
      await expect(erasure).rejects.toBeInstanceOf(
        ErasureBlockedBySoleOwnerError,
      );
      expect(await membershipStatuses(person.userId)).toEqual(["ACTIVE"]);
      return;
    }
    await erasure;
    expect(await membershipStatuses(person.userId)).toEqual(["ERASED"]);
  });
});

it("an operator reinstating a suspended member during the erasure is refused on the membership row", async () => {
  const person = await seedPerson();
  const { orgId } = await seedOrgWithOwner();
  const member = await prisma.orgMembership.create({
    data: {
      userId: person.userId,
      organizationId: orgId,
      role: "MANAGER",
      status: "SUSPENDED",
    },
    select: { id: true },
  });
  const params = Promise.resolve({ orgId, memberId: member.id });

  const answer = await openDuringErasure(person.userId, () =>
    answerOf(() =>
      patchMember(
        post(
          `/api/organizations/${orgId}/members/${member.id}`,
          { status: "ACTIVE" },
          "PATCH",
        ),
        { params },
      ),
    ),
  );

  expect(answer).toMatchObject({
    status: 409,
    body: { code: "REMOVED_REQUIRES_REINVITE" },
  });
  expect(await membershipStatuses(person.userId)).toEqual(["ERASED"]);
});

describe("an organisation with two owners keeps one", () => {
  /** An organisation owned by `person` and by one other. */
  async function seedCoOwned() {
    const person = await seedPerson();
    const { orgId, ownerId: coOwnerId } = await seedOrgWithOwner();
    await prisma.orgMembership.create({
      data: { userId: person.userId, organizationId: orgId, role: "OWNER" },
    });
    const { id: coOwnerMembershipId } =
      await prisma.orgMembership.findFirstOrThrow({
        where: { organizationId: orgId, userId: coOwnerId },
        select: { id: true },
      });
    return { person, orgId, coOwnerId, coOwnerMembershipId };
  }

  const activeOwners = (organizationId: string) =>
    prisma.orgMembership.findMany({
      where: { organizationId, role: "OWNER", status: "ACTIVE" },
      select: { userId: true },
    });

  it.each([
    ["demoted", { role: "MANAGER" }],
    ["suspended", { status: "SUSPENDED" }],
    ["removed", { status: "REMOVED" }],
  ])(
    "the other owner cannot be %s while the first is being erased",
    async (_name, change) => {
      const { person, orgId, coOwnerId, coOwnerMembershipId } =
        await seedCoOwned();
      const actor = await prisma.orgMembership.create({
        data: {
          userId: (await seedUser()).userId,
          organizationId: orgId,
          role: "MANAGER",
        },
        select: { id: true },
      });
      mockAccess.member.id = actor.id;

      const answer = await openDuringErasure(person.userId, () =>
        answerOf(() =>
          patchMember(
            post(
              `/api/organizations/${orgId}/members/${coOwnerMembershipId}`,
              change,
              "PATCH",
            ),
            {
              params: Promise.resolve({
                orgId,
                memberId: coOwnerMembershipId,
              }),
            },
          ),
        ),
      );

      expect(answer).toMatchObject({
        status: 409,
        body: { code: "LAST_OWNER" },
      });
      expect(await activeOwners(orgId)).toEqual([{ userId: coOwnerId }]);
    },
  );

  it("an erasure that waits behind the other owner's demotion is refused", async () => {
    const { person, orgId, coOwnerMembershipId } = await seedCoOwned();
    const demotion = await holdOpen(async (tx) => {
      await assertNotLastOwner(tx, orgId, coOwnerMembershipId);
      await tx.orgMembership.update({
        where: { id: coOwnerMembershipId },
        data: { role: "MANAGER" },
      });
    });
    const erasure = scrubUser(prisma, person.userId).then(
      () => "erased",
      (error: unknown) => error,
    );
    try {
      await waitForLockWaiters(1);
    } finally {
      await demotion.release();
    }

    expect(await erasure).toBeInstanceOf(ErasureBlockedBySoleOwnerError);
    expect(await activeOwners(orgId)).toEqual([{ userId: person.userId }]);
  });

  it("two owners erased at once: the second is refused, without a deadlock", async () => {
    const { person, orgId, coOwnerId } = await seedCoOwned();

    const second = await openDuringErasure(person.userId, () =>
      scrubUser(prisma, coOwnerId).then(
        () => "erased",
        (error: unknown) => error,
      ),
    );

    expect(second).toBeInstanceOf(ErasureBlockedBySoleOwnerError);
    expect(await activeOwners(orgId)).toEqual([{ userId: coOwnerId }]);
  });
});

it("a double-clicked first-time setup makes one organisation, without a deadlock", async () => {
  const person = await seedPerson();
  await prisma.user.update({
    where: { id: person.userId },
    data: { onboardingCompleted: false },
  });
  const door = createOrgDoor({
    name: "Asha Rao",
    phone: PHONE(),
    dateOfBirth: "1990-06-15",
    termsAccepted: true,
    privacyAccepted: true,
  });
  const account = await holdOpen(
    (tx) =>
      tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${person.userId} FOR UPDATE`,
  );
  const clicks = [door.open(), door.open()];
  try {
    await waitForLockWaiters(2);
  } finally {
    await account.release();
  }

  const statuses = (await Promise.all(clicks)).map((a) => a.status).sort();
  expect(statuses).toEqual([201, 409]);
  expect(await membershipStatuses(person.userId)).toEqual(["ACTIVE"]);
});
