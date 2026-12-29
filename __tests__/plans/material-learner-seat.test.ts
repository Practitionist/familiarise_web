/**
 * @vitest-environment node
 */

// The learner arm of material access and the erasure predicate share one seat
// rule: a live LEARNER row. A host's own row or a collaborator's old row
// passes neither; the owner and an accepted co-host read through the host arm.
import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";

import {
  NO_LEARNER_ENTITLED,
  hostMaterialWhere,
  learnerMaterialWhere,
} from "@/lib/plans/material-access";
import { matchesWhere } from "../fixtures/mem-db";

type Participant = { userId: string; role: string; status: string };
type SeatFilter = Prisma.AppointmentParticipantWhereInput;

/** Evaluates the participant filter a seat arm builds against one row, as Postgres would. */
function admits(filter: SeatFilter, row: Participant): boolean {
  return Object.entries(filter).every(([key, value]) => {
    if (key === "status") {
      return (value as { in: string[] }).in.includes(row.status);
    }
    return row[key as keyof Participant] === value;
  });
}

/** The participant filter inside a `{ appointment: { is: { participants: { some } } } }` seat. */
function seatFilter(seat: unknown): SeatFilter {
  const appointment = (seat as { appointment: { is: Record<string, unknown> } })
    .appointment.is;
  return (appointment.participants as { some: SeatFilter }).some;
}

/** The read's seat filter for `userId` on a webinar plan's whole-offering arm. */
function readSeat(userId: string): SeatFilter {
  const arms = learnerMaterialWhere(userId)
    .OR as Prisma.PlanMaterialWhereInput[];
  const webinarArm = arms.find(
    (arm) => "webinarId" in arm && arm.webinarId === null,
  ) as { webinarPlan: { webinars: { some: unknown } } };
  return seatFilter(webinarArm.webinarPlan.webinars.some);
}

/** Erasure's "any learner" seat filter on webinar and class plans. */
const erasureSeats = [
  seatFilter(NO_LEARNER_ENTITLED.webinar.webinars.none),
  seatFilter(NO_LEARNER_ENTITLED.class.classes.none),
];

const rows: Record<string, Participant> = {
  host: { userId: "previous-owner", role: "EXPERT", status: "CONFIRMED" },
  collaborator: {
    userId: "former-cohost",
    role: "COLLABORATOR",
    status: "ATTENDED",
  },
  learner: { userId: "learner", role: "LEARNER", status: "CONFIRMED" },
  heldLearner: { userId: "held", role: "LEARNER", status: "HELD" },
};

const PLAN_KINDS = [
  "consultationPlan",
  "mentorshipPlan",
  "webinarPlan",
  "classPlan",
];

describe("the learner seat rule", () => {
  it.each([
    ["a host's own participant row", rows.host],
    ["a collaborator's old participant row", rows.collaborator],
    ["an unpaid held seat", rows.heldLearner],
  ])("does not admit %s to the learner arm", (_label, row) => {
    expect(admits(readSeat(row.userId), row)).toBe(false);
  });

  it("admits a paid learner's live seat", () => {
    expect(admits(readSeat("learner"), rows.learner)).toBe(true);
  });

  it("reads and erases by the same rule on every row", () => {
    for (const row of Object.values(rows)) {
      const read = admits(readSeat(row.userId), row);
      for (const erasure of erasureSeats) {
        expect(admits(erasure, row)).toBe(read);
      }
    }
  });

  it.each([
    ["an active expert", "ACTIVE", true, true],
    ["a suspended one", "SUSPENDED", false, false],
    // A guest co-host holds no membership either.
    ["one who was removed", "REMOVED", false, true],
  ])(
    "an organisation's plan opens to %s (%s): owner %s, co-host %s",
    (_name, status, owner, cohost) => {
      const organization = {
        orgMemberships: [{ userId: "expert", status, persona: "EXPERT" }],
      };
      const own = { expertProfile: { userId: "expert" }, collaborators: [] };
      const guest = {
        expertProfile: { userId: "someone-else" },
        collaborators: [
          { status: "ACCEPTED", expertProfile: { userId: "expert" } },
        ],
      };
      const reads = (plan: object) =>
        PLAN_KINDS.map((kind) =>
          matchesWhere({ [kind]: plan }, hostMaterialWhere("expert")),
        );
      const inOrg = { organizationId: "org-1", organization };
      expect(reads({ ...own, ...inOrg })).toEqual(Array(4).fill(owner));
      expect(reads({ ...guest, ...inOrg }).slice(2)).toEqual([cohost, cohost]);
      // No organisation decides on a personal plan.
      const personal = { organizationId: null, organization: null };
      expect(reads({ ...own, ...personal })).toEqual(Array(4).fill(true));
      expect(reads({ ...guest, ...personal }).slice(2)).toEqual([true, true]);
    },
  );
});
