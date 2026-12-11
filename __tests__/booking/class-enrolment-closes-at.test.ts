import {
  classEnrolmentClosesAt,
  classEnrolmentFrom,
} from "@/lib/booking/class-enrolment";

const HOUR = 3_600_000;
const t0 = Date.parse("2026-12-07T10:00:00+05:30");
const session = (
  ordinal: number,
  hours: number,
  completionStatus = "SCHEDULED",
) => ({
  ordinal,
  startsAt: new Date(t0 + hours * HOUR),
  completionStatus,
});

describe("classEnrolmentClosesAt", () => {
  it("is the start of the last session a learner may join before, the instant classEnrolmentFrom stops reading open", () => {
    const plan = {
      pricePaise: 800_000,
      N: 3,
      lateJoinUntilSession: 2,
      sessions: [session(1, 0), session(2, 24), session(3, 48)],
    };

    const closesAt = classEnrolmentClosesAt(plan);

    expect(closesAt).toEqual(new Date(t0 + 24 * HOUR));
    expect(
      classEnrolmentFrom({ ...plan, now: new Date(t0 + 24 * HOUR - 1) }).state,
    ).toBe("open");
    expect(
      classEnrolmentFrom({ ...plan, now: new Date(t0 + 24 * HOUR) }).state,
    ).toBe("closed");
  });

  it("does not close at a cancelled session whose make-up is still ahead", () => {
    const closesAt = classEnrolmentClosesAt({
      pricePaise: 800_000,
      N: 2,
      lateJoinUntilSession: 1,
      sessions: [session(1, 0, "CANCELLED"), session(1, 72), session(2, 24)],
    });

    expect(closesAt).toEqual(new Date(t0 + 24 * HOUR));
  });
});
