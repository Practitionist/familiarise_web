/**
 * A collaborator is busy at a co-hosted event through their Collaborator row;
 * they have no participant row, so an ended collaboration frees their time.
 */

import { describe, expect, it } from "vitest";
import { buildExpertOccupancyWhere } from "@/utils/scheduling-engine/occupancyPolicy";
import { matchesWhere, type Row, type Where } from "../fixtures/mem-db";

const PROFILE = "collaborator-profile";
const USER = "collaborator-user";
const NOW = new Date("2026-11-16T10:00:00Z");

/** A published webinar's appointment with the user on its team. */
const cohostedWebinar = (collaboratorStatus: string): Row => ({
  webinar: {
    status: "SCHEDULED",
    webinarPlan: {
      expertProfileId: "host-profile",
      collaborators: [{ expertProfileId: PROFILE, status: collaboratorStatus }],
    },
  },
  participants: [],
  occurrences: [
    { deletedAt: null, hostCancelledAt: null, completionStatus: "SCHEDULED" },
  ],
  payments: [],
});

const busy = (appointment: Row) =>
  matchesWhere(
    appointment,
    buildExpertOccupancyWhere(PROFILE, USER, NOW) as Where,
  );

describe("a collaborator's time at a co-hosted event", () => {
  it("frees a removed collaborator", () => {
    expect(busy(cohostedWebinar("REMOVED"))).toBe(false);
  });

  it("keeps an accepted collaborator busy through the team", () => {
    expect(busy(cohostedWebinar("ACCEPTED"))).toBe(true);
  });

  it("still holds the time of a learner seat", () => {
    const seated = cohostedWebinar("REMOVED");
    seated.participants = [
      { userId: USER, role: "LEARNER", status: "CONFIRMED", payment: null },
    ];
    expect(busy(seated)).toBe(true);
  });
});
