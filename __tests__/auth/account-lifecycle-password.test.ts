/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockVerificationDeleteMany = vi.hoisted(() => vi.fn());
const mockUserUpdateMany = vi.hoisted(() => vi.fn());
const mockConsentCreate = vi.hoisted(() => vi.fn());

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    verification: {
      deleteMany: (...args: unknown[]) => mockVerificationDeleteMany(...args),
    },
    user: { updateMany: (...args: unknown[]) => mockUserUpdateMany(...args) },
    cookiePreference: { upsert: vi.fn() },
    notificationPreference: { upsert: vi.fn() },
    consentArtifact: {
      create: (...args: unknown[]) => mockConsentCreate(...args),
    },
  },
}));
vi.mock("../../lib/email", () => ({
  sendWelcomeEmail: vi.fn(),
  sendPasswordChangedEmail: vi.fn(),
}));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));

import { scheduleAfter } from "../../lib/api/after-safe";
import {
  onPasswordChanged,
  provisionNewUser,
  welcomeVerifiedUser,
} from "../../lib/auth/account-lifecycle";
import { emailOtpVerificationIdentifiers } from "../../lib/auth/verification-rows";

const user = { id: "u1", email: "Asha@Example.com", name: "Asha Rao" };

beforeEach(() => {
  vi.clearAllMocks();
  mockVerificationDeleteMany.mockResolvedValue({ count: 0 });
  mockUserUpdateMany.mockResolvedValue({ count: 1 });
});

describe("emailOtpVerificationIdentifiers", () => {
  it("matches BetterAuth's hashed `${type}-otp-${email}` identifiers", () => {
    // Values produced by better-auth's processIdentifier(id, "hashed").
    expect(emailOtpVerificationIdentifiers("asha@example.com")).toEqual([
      "PUG0EyXSkZE7SnuTIhmivUuHBK490QaF9jjLxv0baEE",
      "fqDnG0KPztC6RCPatBhzelUy4vrOYgH-RVp9gRHZWkg",
    ]);
    expect(emailOtpVerificationIdentifiers(user.email)).toEqual(
      emailOtpVerificationIdentifiers("asha@example.com"),
    );
  });
});

describe("onPasswordChanged", () => {
  it("deletes user-bound tokens and the user's emailed codes", async () => {
    await onPasswordChanged(user, {
      viaReset: false,
      notify: false,
      welcomeIfVerified: false,
    });
    expect(mockVerificationDeleteMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { value: { in: ["u1"] } },
          {
            identifier: {
              in: emailOtpVerificationIdentifiers("asha@example.com"),
            },
          },
        ],
      },
    });
    expect(mockUserUpdateMany).not.toHaveBeenCalled();
  });

  it("verifies and welcomes on reset without recording consent", async () => {
    await onPasswordChanged(user, {
      viaReset: true,
      notify: false,
      welcomeIfVerified: true,
    });
    expect(mockUserUpdateMany).toHaveBeenCalledWith({
      where: { id: "u1", emailVerified: false },
      data: { emailVerified: true },
    });
    expect(mockConsentCreate).not.toHaveBeenCalled();
  });
});

describe("before onboarding asks for it, no consent is recorded", () => {
  it("when the email address is verified", async () => {
    await welcomeVerifiedUser(user);

    expect(scheduleAfter).toHaveBeenCalledTimes(1);
    expect(mockConsentCreate).not.toHaveBeenCalled();
  });

  it("on a first sign-in with Google or LinkedIn", async () => {
    await provisionNewUser(
      { ...user, emailVerified: true },
      "/callback/google",
    );

    expect(scheduleAfter).toHaveBeenCalledTimes(1);
    expect(mockConsentCreate).not.toHaveBeenCalled();
  });
});
