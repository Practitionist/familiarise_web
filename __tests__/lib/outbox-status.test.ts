/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { OutboxStatus } from "@prisma/client";
import {
  OUTBOX_DELIVERED,
  OUTBOX_DRAINABLE,
  OUTBOX_OWED,
  OUTBOX_PARKED,
} from "@/lib/outbox/status";

describe("outbox status sets", () => {
  it("classify every OutboxStatus value exactly once", () => {
    const sets: readonly (readonly string[])[] = [
      OUTBOX_DRAINABLE,
      OUTBOX_DELIVERED,
      OUTBOX_PARKED,
    ];
    for (const value of Object.values(OutboxStatus)) {
      expect([value, sets.filter((set) => set.includes(value)).length]).toEqual(
        [value, 1],
      );
    }
  });

  it("owe everything that is not delivered", () => {
    expect([...OUTBOX_OWED].sort()).toEqual(
      Object.values(OutboxStatus)
        .filter((value) => value !== "SENT")
        .sort(),
    );
  });
});
