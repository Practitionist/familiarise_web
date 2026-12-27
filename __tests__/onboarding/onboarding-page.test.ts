/**
 * @vitest-environment node
 */

/** The onboarding page hands the wizard the server's host-organisation flag. */

import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ enabled: false }));
vi.mock("../../lib/auth-server", () => ({ getSession: async () => null }));
vi.mock("../../lib/enterprise/feature-flag", () => ({
  isHostOrgsEnabled: () => h.enabled,
}));
vi.mock("../../app/form/onboarding/OnboardingWizard", () => ({
  OnboardingWizard: () => null,
}));

import OnboardingPage from "@/app/form/onboarding/page";

describe("onboarding page", () => {
  it.each([true, false])("passes the flag down when it is %s", async (on) => {
    h.enabled = on;
    const page = await OnboardingPage({ searchParams: Promise.resolve({}) });
    expect(page.props.hostOrgsEnabled).toBe(on);
  });
});
