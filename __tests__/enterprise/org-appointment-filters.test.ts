/**
 * The organisation's appointments search never reaches a seat another sponsor
 * or the public paid for, and each status names only real stored statuses.
 */
import { describe, expect, it } from "vitest";

import {
  orgAppointmentSearchWhere,
  orgAppointmentStatusWhere,
} from "@/lib/appointments/org-list-filters";
import { orgFundedLegsWhere } from "@/lib/payments/org-funded";

describe("org appointment filters", () => {
  it("matches a seat holder only on this organisation's own paid seats", () => {
    const arms = orgAppointmentSearchWhere("org-1", "asha").OR ?? [];
    const seats = arms.filter((arm) => "payments" in arm);

    expect(seats).toHaveLength(1);
    expect(seats[0].payments?.some).toMatchObject({
      organizationId: "org-1",
      ...orgFundedLegsWhere(),
    });
    expect(JSON.stringify(arms)).not.toContain("participants");
  });

  it("asks webinars and classes for no waiting state", () => {
    const waiting = JSON.stringify(orgAppointmentStatusWhere("waiting"));
    expect(waiting).not.toContain("webinar");
    expect(JSON.stringify(orgAppointmentStatusWhere("cancelled"))).toContain(
      '"webinar":{"status":"CANCELLED"}',
    );
  });
});
