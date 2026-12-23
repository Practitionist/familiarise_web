/**
 * A draft webinar or class holds its host's and accepted co-hosts' time
 * through the sessions the allocator confirmed, and through nothing else: the
 * one definition every occupancy reader shares.
 */
import { describe, expect, it } from "vitest";
import {
  buildConsultantOccupancyWhere,
  buildOccupiedAppointmentFilter,
} from "@/utils/scheduling-engine/occupancyPolicy";
import {
  COHOST,
  eventAppointment,
  HOST,
  NOW,
  type EventAppointmentOptions,
} from "../fixtures/draft-hold-world.vt";
import { matchesWhere, type Row, type Where } from "../fixtures/mem-db.vt";

const occupies = (appointment: Row) =>
  matchesWhere(appointment, { OR: buildOccupiedAppointmentFilter() } as Where);

const busy = (who: { profileId: string; userId: string }, appointment: Row) =>
  matchesWhere(
    appointment,
    buildConsultantOccupancyWhere(who.profileId, who.userId, NOW) as Where,
  );

const draft = (options: EventAppointmentOptions = {}) =>
  eventAppointment({ status: "DRAFT", ...options });

describe.each(["class", "webinar"] as const)("a draft %s", (kind) => {
  it("holds its time once a session is confirmed", () => {
    expect(occupies(draft({ kind }))).toBe(true);
    expect(busy(HOST, draft({ kind }))).toBe(true);
  });

  it("holds an accepted co-host's time too, and nobody else's", () => {
    const cohosted = draft({ kind, cohostProfileIds: [COHOST.profileId] });
    expect(busy(COHOST, cohosted)).toBe(true);
    expect(busy(COHOST, draft({ kind }))).toBe(false);
  });

  it("holds nothing while every session is tentative", () => {
    const tentative = draft({
      kind,
      sessions: [{ isTentative: true }],
      cohostProfileIds: [COHOST.profileId],
    });
    expect(occupies(tentative)).toBe(false);
    expect(busy(HOST, tentative)).toBe(false);
    expect(busy(COHOST, tentative)).toBe(false);
  });

  it.each([
    ["deleted", { deletedAt: NOW }],
    ["cancelled by the host", { hostCancelledAt: NOW }],
    ["cancelled", { completionStatus: "CANCELLED" }],
  ])("holds nothing through a confirmed session that is %s", (_what, row) => {
    expect(occupies(draft({ kind, sessions: [row] }))).toBe(false);
  });

  it("holds nothing once it is cancelled", () => {
    expect(occupies(draft({ kind, status: "CANCELLED" }))).toBe(false);
  });
});

describe("a published event", () => {
  it("holds its time whatever its sessions' tentative flag", () => {
    expect(occupies(eventAppointment({ status: "SCHEDULED" }))).toBe(true);
    expect(
      occupies(
        eventAppointment({
          status: "SCHEDULED",
          sessions: [{ isTentative: true }],
        }),
      ),
    ).toBe(true);
  });
});

describe("scoped to one expert's plans", () => {
  const owned = (profileId: string, appointment: Row) =>
    matchesWhere(appointment, {
      OR: buildOccupiedAppointmentFilter(profileId),
    } as Where);

  it("reaches the owner's draft with a confirmed session, not another expert's", () => {
    expect(owned(HOST.profileId, draft())).toBe(true);
    expect(owned(COHOST.profileId, draft())).toBe(false);
  });
});
