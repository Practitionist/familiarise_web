import { describe, expect, it, vi } from "vitest";
import { AppointmentsType } from "@prisma/client";
import { z } from "zod";
import { AllocationService } from "@/lib/scheduling/allocationService";
import { toPlayerItem } from "@/components/dashboard/library/LibraryBrowser";
import { planTypeLabel } from "@/lib/labels/plan-labels";
import { appointmentTypeLabel } from "@/lib/novu/humanize";
import {
  TYPE_OPTIONS,
  appointmentTypeOf,
} from "@/components/dashboard/shared/staff-appointment-status";

const renderPaymentSuccessEmail = vi.hoisted(() =>
  vi.fn(async (args: unknown) => args),
);
vi.mock("@/lib/email", () => ({
  __esModule: true,
  renderPaymentSuccessEmail: (args: unknown) => renderPaymentSuccessEmail(args),
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@/lib/novu", () => ({ __esModule: true }));
vi.mock("@/lib/auth-client", () => ({ __esModule: true, authClient: {} }));

const appointmentType = z.nativeEnum(AppointmentsType);

describe("the lowercase subscription label and the MENTORSHIP enum value", () => {
  it("the staff list sends a value the route parses, for every type option", () => {
    for (const option of TYPE_OPTIONS.filter((o) => o.value !== "all")) {
      expect(
        appointmentType.safeParse(appointmentTypeOf(option.value)),
      ).toEqual({ success: true, data: expect.any(String) });
    }
    expect(appointmentTypeOf("subscription")).toBe("MENTORSHIP");
  });

  it("the slot read sends a type the scheduling route accepts", async () => {
    const fetchMock = vi.fn(async function (_url: string) {
      return {
        ok: true,
        json: async () => ({ data: [] }),
      };
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    await AllocationService.fetchEventSlots("subscription", "evt", "profile");
    const url = new URL(String(fetchMock.mock.calls[0]?.[0]), "http://x");
    expect(appointmentType.parse(url.searchParams.get("type"))).toBe(
      AppointmentsType.MENTORSHIP,
    );
  });

  it("the library player labels a mentorship session, and the Novu label resolves", () => {
    const part = {
      id: "r1",
      title: "Call",
      partLabel: null,
      recordedAt: new Date("2026-12-01T10:00:00Z"),
      durationInMinutes: 30,
    };
    const item = toPlayerItem(
      part as never,
      { title: "Plan", kind: "MENTORSHIP" },
      null,
    );
    expect(planTypeLabel(item.planType)).toBe("Subscription");
    expect(appointmentTypeLabel("MENTORSHIP")).toBe("subscription session");
  });

  it("the payment-success email keeps the subscription type for a mentorship", async () => {
    const { preparePaymentSuccessEmail } =
      await import("@/lib/payments/webhooks/staged-emails");
    const payment = {
      id: "pay_1",
      amountPaise: 1000,
      currency: "INR",
      user: { email: "a@example.com", name: "A" },
    };
    await preparePaymentSuccessEmail(
      payment as never,
      {} as never,
      AppointmentsType.MENTORSHIP,
    );
    expect(renderPaymentSuccessEmail).toHaveBeenCalledWith(
      expect.objectContaining({ appointmentType: "subscription" }),
    );
  });
});
