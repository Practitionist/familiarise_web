// @vitest-environment node
/** A cancelled class's notice says that its extra sessions are cancelled with it, and only when it had some ahead. */
import { expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import {
  hasExtrasAhead,
  reasonWithExtras,
} from "@/lib/booking/extra-session-seats";
import { memTable, type Row } from "../fixtures/mem-db.vt";

const NOW = new Date("2026-12-23T10:00:00.000Z");
const extra = (startsAt: string, over: Row = {}): Row => ({
  id: "extra",
  extraOfAppointmentId: "class",
  occurrences: [
    {
      completionStatus: "SCHEDULED",
      deletedAt: null,
      startsAt: new Date(startsAt),
      ...over,
    },
  ],
});
const read = (...rows: Row[]) =>
  hasExtrasAhead({ appointment: memTable(rows) } as never, "class", NOW);

it("finds an extra still ahead, not one held or cancelled", async () => {
  await expect(read(extra("2026-12-24T10:00:00.000Z"))).resolves.toBe(true);
  await expect(read(extra("2026-12-22T10:00:00.000Z"))).resolves.toBe(false);
  await expect(
    read(
      extra("2026-12-24T10:00:00.000Z", {
        completionStatus: "CANCELLED",
        deletedAt: NOW,
      }),
    ),
  ).resolves.toBe(false);
});

it("adds the sentence after the reason in words, and changes nothing without extras", () => {
  expect(reasonWithExtras("SCHEDULE_CONFLICT", true)).toBe(
    "a scheduling conflict. Its extra sessions are cancelled too",
  );
  expect(reasonWithExtras(undefined, true)).toBe(
    "No reason given. Its extra sessions are cancelled too",
  );
  expect(reasonWithExtras("SCHEDULE_CONFLICT", false)).toBe(
    "SCHEDULE_CONFLICT",
  );
  expect(reasonWithExtras(undefined, false)).toBeUndefined();
});
