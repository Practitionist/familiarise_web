/**
 * First-time setup against the real erasure of the same person on real
 * Postgres: the consumer setup form (first use and adding an expert profile)
 * and the invitee setup page. A submit that overlaps the erasure is refused
 * and puts none of the person's details back on the scrubbed account.
 */
import { describe, expect, it, vi } from "vitest";
import "../fixtures/erasure-vendors-succeed.vt";
import { randomUUID } from "node:crypto";

const mockCaller = vi.hoisted(() => ({
  id: "",
  email: "",
  emailVerified: true,
  onboardingCompleted: false,
}));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => ({ user: { ...mockCaller }, session: {} }),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../lib/rate-limit")>(
    "../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));

import prisma from "../../lib/prisma";
import {
  addConsultantIdentityAction,
  updateOnboardingInformationAction,
} from "../../actions/forms/onboarding.action";
import { completeOnboardingGateAction } from "../../actions/onboarding-gate.action";
import { openDuringErasure } from "./erasure-harness";
import { seedUser } from "./seed";

const consent = { termsAccepted: true, privacyAccepted: true };
const profile = () => ({
  ...consent,
  name: "Asha Rao",
  email: mockCaller.email,
  phone: `+9198${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
  timezone: "Asia/Kolkata",
  city: "Bengaluru",
  dateOfBirth: "1990-06-15",
  linkedinUrl: "https://www.linkedin.com/in/asha-rao",
});

async function expertBody() {
  const domain = await prisma.expertiseDomain.create({
    data: { name: `db-tier-${randomUUID()}` },
  });
  return {
    ...profile(),
    path: "EXPERT",
    expertProfile: {
      create: {
        description: "Ten years of backend work",
        scheduleType: "WEEKLY",
        domain: { connect: { id: domain.id } },
        availabilityWindowsWeekly: {
          create: [
            {
              startDay: "MONDAY",
              startTimeUtc: 270,
              endDay: "MONDAY",
              endTimeUtc: 390,
            },
          ],
        },
      },
    },
  };
}

const FORMS = [
  {
    name: "the consumer setup form",
    onboarded: false,
    prepare: async (userId: string) => {
      const body = {
        ...profile(),
        path: "LEARNER",
        learnerProfile: { create: { goals: "Learn Rust" } },
      };
      return () => updateOnboardingInformationAction(userId, body);
    },
  },
  {
    name: "the consumer setup form adding an expert profile",
    onboarded: true,
    prepare: async (userId: string) => {
      const body = await expertBody();
      return () => addConsultantIdentityAction(userId, body);
    },
  },
  {
    name: "the invitee setup page",
    onboarded: false,
    prepare: async (_userId: string) => {
      const inviter = await seedUser();
      const org = await prisma.organization.create({
        data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
      });
      await prisma.invitation.create({
        data: {
          organizationId: org.id,
          email: mockCaller.email,
          role: "MANAGER",
          inviterId: inviter.userId,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      return () =>
        completeOnboardingGateAction({ ...consent, dateOfBirth: "1990-06-15" });
    },
  },
];

async function signedInPerson(onboarded: boolean) {
  const { userId } = await seedUser();
  const { email } = await prisma.user.update({
    where: { id: userId },
    data: { onboardingCompleted: onboarded, emailVerified: true },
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
    onboardingCompleted: onboarded,
  });
  return userId;
}

describe.each(FORMS)("$name", ({ onboarded, prepare }) => {
  it("completes for a live account", async () => {
    const userId = await signedInPerson(onboarded);
    const submit = await prepare(userId);

    await expect(submit()).resolves.toMatchObject({ success: true });
  });

  it("is refused when it overlaps the erasure, and restores nothing", async () => {
    const userId = await signedInPerson(onboarded);
    const submit = await prepare(userId);

    const answer = await openDuringErasure<unknown>(userId, submit);

    expect(answer).toEqual({
      success: false,
      code: "USER_NOT_FOUND",
      error: "User not found",
    });
    const account = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        name: true,
        email: true,
        phone: true,
        dateOfBirth: true,
        linkedinUrl: true,
        expertProfile: { select: { id: true } },
        learnerProfile: { select: { id: true } },
      },
    });
    expect(account).toEqual({
      name: expect.stringMatching(/^Erased User /),
      email: expect.stringMatching(/@erased\.invalid$/),
      phone: null,
      dateOfBirth: null,
      linkedinUrl: null,
      expertProfile: null,
      learnerProfile: null,
    });
  });
});
