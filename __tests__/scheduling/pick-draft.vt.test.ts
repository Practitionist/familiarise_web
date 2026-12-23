/**
 * The unsaved picks of one booking, kept for the browser tab: stored as
 * instants, read back through a schema, and re-checked against the grid's
 * current data before they are picked again.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  parsePickDraft,
  pickDraftKey,
  readPickDraft,
  recheckPickDraft,
  serializePickDraft,
  writePickDraft,
} from "@/lib/scheduling/pick-draft";

const ATOM = 30 * 60 * 1000;
const T0 = Date.UTC(2030, 5, 12, 10, 0);
const at = (halfHours: number) => T0 + halfHours * ATOM;

describe("the stored draft", () => {
  it("keeps the picks as ISO UTC instants, with whether they were placed outside the hours", () => {
    const raw = serializePickDraft({
      starts: [at(1), at(0)],
      outsideHours: true,
    });
    expect(JSON.parse(raw)).toEqual({
      starts: ["2030-06-12T10:00:00.000Z", "2030-06-12T10:30:00.000Z"],
      outsideHours: true,
    });
    expect(parsePickDraft(raw)).toEqual({
      starts: [at(0), at(1)],
      outsideHours: true,
    });
  });

  it.each([
    ["nothing stored", null],
    ["text that is not JSON", "{oops"],
    ["another shape", JSON.stringify({ picks: [1, 2] })],
    ["a time that is not an instant", JSON.stringify({ starts: ["noon"] })],
    ["an empty draft", JSON.stringify({ starts: [], outsideHours: false })],
  ])("reads %s as no draft", (_what, raw) => {
    expect(parsePickDraft(raw)).toBeNull();
  });

  it("is keyed by the booking, so two bookings never share picks", () => {
    expect(pickDraftKey("subscription", "abc")).not.toBe(
      pickDraftKey("subscription", "abd"),
    );
    expect(pickDraftKey("subscription", "abc")).not.toBe(
      pickDraftKey("consultation", "abc"),
    );
  });
});

describe("the draft in sessionStorage", () => {
  const KEY = pickDraftKey("subscription", "request-1");
  beforeEach(() => window.sessionStorage.clear());

  it("round-trips a draft and removes it when the picks are gone", () => {
    writePickDraft(KEY, { starts: [at(0), at(1)], outsideHours: false });
    expect(readPickDraft(KEY)).toEqual({
      starts: [at(0), at(1)],
      outsideHours: false,
    });

    writePickDraft(KEY, { starts: [], outsideHours: false });
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(readPickDraft(KEY)).toBeNull();
  });

  it("says whether the draft was stored, and never throws when storage refuses", () => {
    expect(writePickDraft(KEY, { starts: [at(0)], outsideHours: false })).toBe(
      true,
    );
    const refuse = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("quota");
      });
    expect(writePickDraft(KEY, { starts: [at(0)], outsideHours: false })).toBe(
      false,
    );
    refuse.mockRestore();
  });
});

describe("recheckPickDraft", () => {
  const all = () => true;

  it("keeps every session that is still pickable", () => {
    const starts = [at(0), at(1), at(6), at(7)];
    expect(recheckPickDraft(starts, 2, all)).toEqual({
      kept: starts,
      droppedSessions: 0,
    });
  });

  it("drops the whole session when one of its half-hours is no longer pickable", () => {
    // 10:00 to 11:00 and 13:00 to 14:00; 13:30 has been taken.
    const starts = [at(0), at(1), at(6), at(7)];
    expect(recheckPickDraft(starts, 2, (start) => start !== at(7))).toEqual({
      kept: [at(0), at(1)],
      droppedSessions: 1,
    });
  });

  it("judges two back-to-back sessions apart", () => {
    // 10:00 to 11:00 and 11:00 to 12:00; only 11:30 is gone.
    const starts = [at(0), at(1), at(2), at(3)];
    expect(recheckPickDraft(starts, 2, (start) => start !== at(3))).toEqual({
      kept: [at(0), at(1)],
      droppedSessions: 1,
    });
  });

  it("asks about a session's start and its later half-hours apart", () => {
    // The start must be a time a session may start at; the rest only run over.
    const startsOnly = (start: number, afterStart: boolean) =>
      afterStart || start === at(0);
    expect(recheckPickDraft([at(0), at(1)], 2, startsOnly)).toEqual({
      kept: [at(0), at(1)],
      droppedSessions: 0,
    });
    expect(recheckPickDraft([at(6), at(7)], 2, startsOnly)).toEqual({
      kept: [],
      droppedSessions: 1,
    });
  });

  it("drops a piece that is not a whole session", () => {
    expect(recheckPickDraft([at(0), at(1), at(2)], 2, all)).toEqual({
      kept: [at(0), at(1)],
      droppedSessions: 1,
    });
  });

  it("reads the picks in time order, whatever order they were stored in", () => {
    expect(recheckPickDraft([at(7), at(0), at(6), at(1)], 2, all).kept).toEqual(
      [at(0), at(1), at(6), at(7)],
    );
  });
});
