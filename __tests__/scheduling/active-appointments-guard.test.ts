/**
 * The schedule-type switch guard counts every row the occupancy policy treats
 * as occupying a slot. Trials and open reschedule requests were missing, so a
 * consultant with an accepted trial could switch type underneath it.
 */

import { describe, expect, it, vi, type Mock } from "vitest";
import { checkActiveAppointments } from "../../lib/booking/active-appointments";

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {},
}));

function db(counts: Partial<Record<string, number>>) {
  const count = (key: string) => ({
    count: vi.fn(async () => counts[key] ?? 0),
  });
  return {
    consultation: count("consultation"),
    mentorship: count("subscription"),
    webinar: count("webinar"),
    class: count("class"),
    trial: count("trial"),
    rescheduleRequest: count("rescheduleRequest"),
  } as unknown as Parameters<typeof checkActiveAppointments>[1];
}

describe("checkActiveAppointments", () => {
  it("is clear when every bucket is empty", async () => {
    const result = await checkActiveAppointments("cp-1", db({}), "removal");
    expect(result.hasActive).toBe(false);
    expect(result.total).toBe(0);
    expect(result.details).toBeUndefined();
  });

  it("counts an active trial as blocking", async () => {
    const result = await checkActiveAppointments(
      "cp-1",
      db({ trial: 1 }),
      "removal",
    );
    expect(result.hasActive).toBe(true);
    expect(result.breakdown.trials).toBe(1);
    expect(result.details).toBe("1 active trial");
  });

  it("counts an open reschedule request as blocking", async () => {
    const result = await checkActiveAppointments(
      "cp-1",
      db({ rescheduleRequest: 2 }),
      "removal",
    );
    expect(result.hasActive).toBe(true);
    expect(result.details).toBe("2 open reschedule requests");
  });

  it("queries trials by the statuses the occupancy policy treats as live", async () => {
    const mocked = db({});
    await checkActiveAppointments("cp-1", mocked, "scheduleSwitch");
    const trialCount = (mocked as unknown as { trial: { count: Mock } }).trial
      .count;
    expect(trialCount).toHaveBeenCalledWith({
      where: {
        expertProfileId: "cp-1",
        status: { in: ["SCHEDULED", "AWAITING_PAYMENT"] },
      },
    });
  });
});
