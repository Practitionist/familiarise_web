/**
 * @vitest-environment node
 */

/**
 * #1134 P1-6 — recording a 1:1 was not disabled, it was IMPOSSIBLE.
 *
 * `isAppointmentOwner` and `isRecordingEnabledForAppointment` each hand-rolled
 * an if/else over `webinar` and `class` only. For a consultation or a
 * mentorship both fell through to `false`, so the expert who owned the
 * session failed the ownership check and `POST /api/stream/recordings/start`
 * answered 403 — to the owner. `recording-info` reported `recordingEnabled:
 * false` no matter what, above a comment noting the 1:1 plans had no such
 * field.
 *
 * Both predicates now read one resolver, so they cannot disagree about which
 * plan they are looking at — which is the shape of the original bug.
 */

import { describe, expect, it } from "vitest";
import { withParentPlan } from "@/lib/booking/extra-sessions";
import {
  generateRecordingTitle,
  getMeetingOwnershipInfo,
  isAppointmentOwner,
  isRecordingEnabledForAppointment,
  resolveAppointmentPlan,
  type AppointmentWithOwnership,
  type OwnedPlan,
} from "@/lib/stream/recording-utils";

const OWNER = "expert-profile-1";
const OTHER = "expert-profile-2";

const withPlan = (kind: string, plan: OwnedPlan): AppointmentWithOwnership => {
  switch (kind) {
    case "webinar":
      return { webinar: { webinarPlan: plan } };
    case "class":
      return { class: { classPlan: plan } };
    case "consultation":
      return { consultation: { consultationPlan: plan } };
    default:
      return { mentorship: { mentorshipPlan: plan } };
  }
};

const KINDS = ["webinar", "class", "consultation", "mentorship"] as const;

describe("recording capability covers every appointment kind", () => {
  it.each(KINDS)("%s: the owning expert is the owner", (kind) => {
    const appointment = withPlan(kind, {
      expertProfileId: OWNER,
      recordingEnabled: true,
    });
    expect(isAppointmentOwner(appointment, OWNER)).toBe(true);
    expect(isAppointmentOwner(appointment, OTHER)).toBe(false);
  });

  it.each(KINDS)("%s: recordingEnabled is read from the plan", (kind) => {
    expect(
      isRecordingEnabledForAppointment(
        withPlan(kind, { expertProfileId: OWNER, recordingEnabled: true }),
      ),
    ).toBe(true);
    expect(
      isRecordingEnabledForAppointment(
        withPlan(kind, { expertProfileId: OWNER, recordingEnabled: false }),
      ),
    ).toBe(false);
  });

  it("never records a trial, whatever its plan allows", () => {
    const mentorshipPlan = { expertProfileId: OWNER, recordingEnabled: true };
    const trial = { trial: { expertProfileId: OWNER, mentorshipPlan } };
    expect(isRecordingEnabledForAppointment(trial)).toBe(false);
    // The start route reads a trial with its plan in the mentorship's place too.
    expect(
      getMeetingOwnershipInfo(
        {
          occurrence: {
            appointment: { ...trial, mentorship: { mentorshipPlan } },
          },
        },
        OWNER,
      ),
    ).toEqual({ isOwner: true, recordingEnabled: false });
  });

  it("defaults closed when the plan omits the flag", () => {
    // A 1:1 is the most sensitive session type on the platform. An absent flag
    // must never read as consent to record.
    expect(
      isRecordingEnabledForAppointment(
        withPlan("consultation", { expertProfileId: OWNER }),
      ),
    ).toBe(false);
  });

  it("never treats a missing expertProfileId as ownership", () => {
    // Guards the null-vs-null trap: an appointment whose plan has no expert
    // must not match a caller who also has none.
    const appointment = withPlan("consultation", {
      expertProfileId: null,
      recordingEnabled: true,
    });
    expect(isAppointmentOwner(appointment, null)).toBe(false);
    expect(isAppointmentOwner(appointment, undefined)).toBe(false);
  });

  it("admits an accepted co-presenter and refuses crew (#1580 C-P1-4)", () => {
    // recording-info, start and stop all read this one predicate, so the room
    // shows the button to exactly the people the mutations admit.
    const appointment = withPlan("webinar", {
      expertProfileId: "owner",
      recordingEnabled: true,
      collaborators: [
        { expertProfileId: "cohost", role: "CO_HOST" },
        { expertProfileId: "crew", role: "MODERATOR" },
      ],
    });
    expect(isAppointmentOwner(appointment, "cohost")).toBe(true);
    expect(isAppointmentOwner(appointment, "crew")).toBe(false);
    expect(isAppointmentOwner(appointment, "stranger")).toBe(false);
  });

  it("resolves nothing for an empty or absent appointment", () => {
    expect(resolveAppointmentPlan(null)).toBeNull();
    expect(resolveAppointmentPlan(undefined)).toBeNull();
    expect(resolveAppointmentPlan({})).toBeNull();
    expect(isAppointmentOwner(null, OWNER)).toBe(false);
    expect(isRecordingEnabledForAppointment(null)).toBe(false);
  });

  it("the two predicates always read the same plan", () => {
    // The original defect was divergence: ownership looked at one set of kinds
    // and the recording flag at another. Assert they agree on every kind.
    for (const kind of KINDS) {
      const appointment = withPlan(kind, {
        expertProfileId: OWNER,
        recordingEnabled: true,
      });
      const plan = resolveAppointmentPlan(appointment);
      expect(plan?.expertProfileId).toBe(OWNER);
      expect(isAppointmentOwner(appointment, OWNER)).toBe(true);
      expect(isRecordingEnabledForAppointment(appointment)).toBe(true);
    }
  });
});

it.each([true, false])(
  "an extra session is recorded by its class's setting: %s",
  (recordingEnabled) => {
    const extra: AppointmentWithOwnership = withParentPlan({
      class: null,
      mentorship: null,
      extraOf: {
        class: { classPlan: { expertProfileId: OWNER, recordingEnabled } },
        mentorship: null,
      },
    });
    expect(isRecordingEnabledForAppointment(extra)).toBe(recordingEnabled);
    expect(isAppointmentOwner(extra, OWNER)).toBe(true);
    expect(isAppointmentOwner(extra, OTHER)).toBe(false);
  },
);

it("names an extra session in its recording's title", () => {
  expect(
    generateRecordingTitle(
      { class: { classPlan: { title: "Spanish B1" } }, extraOf: {} },
      new Date("2026-12-20T10:00:00.000Z"),
    ),
  ).toBe("Class: Spanish B1 (extra session) - Dec 20, 2026");
});
