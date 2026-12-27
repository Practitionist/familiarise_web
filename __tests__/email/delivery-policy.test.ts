/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
import {
  deliveryColumns,
  deliveryPolicyOf,
  emailPolicyRefusal,
  type EmailDeliveryPolicy,
} from "@/lib/email/delivery-policy";

const policy: EmailDeliveryPolicy = {
  userId: "user",
  category: "APPOINTMENTS",
};
function recipient() {
  return {
    email: "reader@example.com",
    erasedAt: null as Date | null,
    notificationPreferences: {
      allNotifications: true,
      emailEnabled: true,
      appointmentReminders: true,
      paymentNotifications: true,
      mentorshipAlerts: true,
      trialNotifications: true,
      supportUpdates: true,
      feedbackAlerts: true,
      orgBillingAlerts: true,
      orgMembershipAlerts: true,
      orgProgramAlerts: true,
    },
  };
}
const findUnique = vi.fn();
const db = { user: { findUnique } };
beforeEach(() => {
  findUnique.mockReset().mockResolvedValue(recipient());
});

it("round-trips the policy through the typed columns", () => {
  expect(deliveryColumns(policy)).toEqual({
    deliveryUserId: "user",
    deliveryCategory: "APPOINTMENTS",
  });
  expect(deliveryColumns(undefined)).toEqual({
    deliveryUserId: null,
    deliveryCategory: null,
  });
  expect(deliveryPolicyOf(deliveryColumns(policy))).toEqual(policy);
  expect(
    deliveryPolicyOf({ deliveryUserId: "user", deliveryCategory: null }),
  ).toEqual({ userId: "user", category: null });
  expect(
    deliveryPolicyOf({ deliveryUserId: null, deliveryCategory: null }),
  ).toBeNull();
});

it("keeps direct-address mail free of account policy but refuses an erased marker", async () => {
  expect(
    await emailPolicyRefusal(
      null,
      "reader@example.com",
      db,
      "APPOINTMENT_BOOKED",
    ),
  ).toBeNull();
  expect(
    await emailPolicyRefusal(
      null,
      "erased:0123456789abcdef",
      db,
      "APPOINTMENT_BOOKED",
    ),
  ).toBe("recipient_erased");
  expect(findUnique).not.toHaveBeenCalled();
});

it.each(["allNotifications", "emailEnabled", "appointmentReminders"] as const)(
  "honours %s being disabled while queued",
  async (key) => {
    const user = recipient();
    user.notificationPreferences[key] = false;
    findUnique.mockResolvedValue(user);
    expect(
      await emailPolicyRefusal(
        policy,
        "reader@example.com",
        db,
        "APPOINTMENT_BOOKED",
      ),
    ).toBe("preference_changed");
  },
);

it("sends a required notice despite optional switches", async () => {
  const user = recipient();
  user.notificationPreferences.allNotifications = false;
  findUnique.mockResolvedValue(user);
  expect(
    await emailPolicyRefusal(
      { ...policy, category: null },
      "reader@example.com",
      db,
      "APPOINTMENT_BOOKED",
    ),
  ).toBeNull();
});

it("allows defaults when the recipient has no preference row", async () => {
  findUnique.mockResolvedValue({
    ...recipient(),
    notificationPreferences: null,
  });
  expect(
    await emailPolicyRefusal(
      policy,
      " Reader@Example.com ",
      db,
      "APPOINTMENT_BOOKED",
    ),
  ).toBeNull();
});

it.each([
  [null, "recipient_missing"],
  [{ ...recipient(), erasedAt: new Date() }, "recipient_erased"],
  [{ ...recipient(), email: "new@example.com" }, "recipient_changed"],
  [{ ...recipient(), email: null }, "recipient_changed"],
])(
  "never sends account content to an invalid recipient (%#)",
  async (user, reason) => {
    findUnique.mockResolvedValue(user);
    expect(
      await emailPolicyRefusal(
        { ...policy, category: null },
        "reader@example.com",
        db,
        "APPOINTMENT_BOOKED",
      ),
    ).toBe(reason);
  },
);

it("propagates read failures so the caller leaves the row pending", async () => {
  findUnique.mockRejectedValue(new Error("pool unavailable"));
  await expect(
    emailPolicyRefusal(policy, "reader@example.com", db, "APPOINTMENT_BOOKED"),
  ).rejects.toThrow("pool unavailable");
});

describe("an admin-only email type", () => {
  const admin = { ...recipient(), role: "ADMIN", banned: false };
  it.each<[string, Record<string, unknown>, string | null]>([
    ["an active ADMIN", admin, null],
    [
      "an account demoted to STAFF",
      { ...admin, role: "STAFF" },
      "recipient_not_admin",
    ],
    ["a banned ADMIN", { ...admin, banned: true }, "recipient_not_admin"],
  ])("decides %s at send time", async (_label, user, reason) => {
    findUnique.mockResolvedValue(user);
    expect(
      await emailPolicyRefusal(
        { userId: "user", category: null },
        "reader@example.com",
        db,
        "LARGE_ACTION_DIGEST",
      ),
    ).toBe(reason);
  });

  it("refuses one staged without an account, which no role check could clear", async () => {
    expect(
      await emailPolicyRefusal(
        null,
        "reader@example.com",
        db,
        "LARGE_ACTION_DIGEST",
      ),
    ).toBe("recipient_not_admin");
  });

  it("leaves every other email type to the account's role", async () => {
    findUnique.mockResolvedValue({ ...admin, role: "STAFF" });
    expect(
      await emailPolicyRefusal(
        { userId: "user", category: null },
        "reader@example.com",
        db,
        "APPOINTMENT_BOOKED",
      ),
    ).toBeNull();
  });
});
