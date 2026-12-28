/**
 * @vitest-environment node
 */

/** How the Appointments list sorts, groups and pages its rows. */

import { describe, expect, it } from "vitest";
import {
  defaultSort,
  groupKeyOf,
  pageHolding,
  sortAppointments,
  type ListGroup,
  type ListSort,
} from "@/lib/appointments/list-view";
import type { AppointmentVM } from "@/lib/appointments/view-model";

const NOW = new Date("2027-01-12T00:00:00Z");
const ZONE = "Asia/Kolkata";

const vm = (
  id: string,
  at: string | null,
  extra: Partial<AppointmentVM> = {},
): AppointmentVM =>
  ({
    id,
    kind: "CONSULTATION",
    title: "Career chat",
    counterpart: { name: "Aman", image: null },
    nextAt: at ? new Date(at) : null,
    status: "APPROVED",
    bucket: "upcoming",
    needsActionReason: null,
    occurrences: [],
    ...extra,
  }) as unknown as AppointmentVM;

const rows = [
  vm("late", "2027-01-20T05:00:00Z", {
    kind: "CLASS",
    title: "SQL",
    counterpart: { name: "18 learners", image: null, audience: true },
  }),
  vm("soon", "2027-01-13T05:00:00Z", {
    title: "Resume review",
    counterpart: { name: "Zoya", image: null },
  }),
  vm("undated", null, { title: "Mock interview" }),
  vm("mid", "2027-01-15T05:00:00Z", {
    kind: "MENTORSHIP",
    counterpart: { name: "Farah", image: null },
  }),
  vm("old", "2027-01-02T05:00:00Z", { title: "Zeta plan" }),
];

const ids = (
  sort: ListSort,
  group: ListGroup = "day",
  bucket: Parameters<typeof sortAppointments>[1]["bucket"] = "upcoming",
) =>
  sortAppointments(rows, {
    bucket,
    sort,
    group,
    role: "expert",
    zone: ZONE,
    now: NOW,
  }).map((row) => row.id);

describe("sorting", () => {
  it("starts past and cancelled tabs at the latest, the rest at the soonest", () => {
    expect(defaultSort("past")).toBe("latest");
    expect(defaultSort("cancelled")).toBe("latest");
    expect(defaultSort("upcoming")).toBe("soonest");
    expect(defaultSort("all")).toBe("soonest");
  });

  it("orders by time, with undated rows last unless they need the viewer", () => {
    expect(ids("soonest")).toEqual(["old", "soon", "mid", "late", "undated"]);
    expect(ids("latest")).toEqual(["late", "mid", "soon", "old", "undated"]);
    expect(ids("soonest", "day", "needsAction")[0]).toBe("undated");
  });

  it("reads All as what is next, then history", () => {
    expect(ids("soonest", "day", "all")).toEqual([
      "soon",
      "mid",
      "late",
      "undated",
      "old",
    ]);
  });

  it("orders by person and by plan inside each group, keeping the days together", () => {
    expect(ids("person", "type")).toEqual([
      "old",
      "undated",
      "soon",
      "mid",
      "late",
    ]);
    expect(ids("person", "day")).toEqual([
      "old",
      "soon",
      "mid",
      "late",
      "undated",
    ]);
  });

  it("orders a flat table by the column alone", () => {
    const flat = (sort: ListSort) =>
      sortAppointments(rows, {
        bucket: "upcoming",
        sort,
        group: null,
        role: "expert",
        zone: ZONE,
        now: NOW,
      }).map((row) => row.id);
    expect(flat("person")).toEqual(["late", "old", "undated", "mid", "soon"]);
    expect(flat("plan")).toEqual(["mid", "undated", "soon", "late", "old"]);
    expect(flat("type")).toEqual(["old", "soon", "undated", "mid", "late"]);
  });
});

describe("grouping", () => {
  it("files a row under its day in the viewer's zone, its type or its person", () => {
    const night = vm("night", "2027-01-12T20:00:00Z");
    expect(groupKeyOf(night, "day", ZONE)).toBe("2027-01-13");
    expect(groupKeyOf(night, "type", ZONE)).toBe("Consultations");
    expect(groupKeyOf(night, "person", ZONE)).toBe("Aman");
    expect(groupKeyOf(rows[0], "person", ZONE)).toBe("Your groups");
  });
});

describe("paging", () => {
  it("finds the page that holds a row", () => {
    expect(pageHolding(rows, "soon", 2)).toBe(1);
    expect(pageHolding(rows, "old", 2)).toBe(3);
    expect(pageHolding(rows, "nowhere", 2)).toBeNull();
  });
});
