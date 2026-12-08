/**
 * @jest-environment node
 */
/**
 * PR-6 — who may add a consultant identity to an onboarded account. The
 * layout guard, the action and the server core share this one decision.
 */

import { canAddConsultantIdentity } from "../../utils/onboarding-shared";

describe("canAddConsultantIdentity", () => {
  it("admits an onboarded learner or org operator with no consultant profile", () => {
    expect(
      canAddConsultantIdentity({
        role: "LEARNER",
        onboardingCompleted: true,
        expertProfileId: null,
      }),
    ).toBe(true);
    expect(
      canAddConsultantIdentity({
        role: "ORG_WORKSPACE",
        onboardingCompleted: true,
        expertProfileId: null,
      }),
    ).toBe(true);
  });

  it("reads the expert persona, not the role: any personal role without the profile may add one", () => {
    expect(
      canAddConsultantIdentity({
        role: "CONSULTANT",
        onboardingCompleted: true,
        expertProfileId: null,
        learnerProfileId: "ce1",
      }),
    ).toBe(true);
    expect(
      canAddConsultantIdentity({
        role: "LEARNER",
        onboardingCompleted: true,
        expertProfileId: "cp1",
      }),
    ).toBe(false);
  });

  it("refuses a user still in onboarding — the normal wizard owns them", () => {
    expect(
      canAddConsultantIdentity({
        role: "LEARNER",
        onboardingCompleted: false,
        expertProfileId: null,
      }),
    ).toBe(false);
  });

  it("refuses an account that already has a consultant profile", () => {
    expect(
      canAddConsultantIdentity({
        role: "CONSULTANT",
        onboardingCompleted: true,
        expertProfileId: "cp1",
      }),
    ).toBe(false);
  });

  it("refuses staff, admin and unknown roles", () => {
    for (const role of ["STAFF", "ADMIN", null, undefined, "constructor"]) {
      expect(
        canAddConsultantIdentity({
          role,
          onboardingCompleted: true,
          expertProfileId: null,
        }),
      ).toBe(false);
    }
  });
});
