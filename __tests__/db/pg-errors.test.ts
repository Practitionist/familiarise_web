import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import {
  isExclusionViolation,
  isForeignKeyViolation,
  isLockTimeout,
  isPoolExhaustion,
  isRolledBackTransaction,
  isTransactionExpired,
  isTransactionStartTimeout,
  isUniqueViolation,
} from "@/lib/db/pg-errors";

// What Prisma 7 rethrows for an adapter-pg `kind: "postgres"` (unmapped) error.
const driverAdapterError = (code: string, msg: string) =>
  Object.assign(new Error(msg), {
    name: "DriverAdapterError",
    cause: { kind: "postgres", code, originalCode: code, message: msg },
  });

describe("pg-errors predicates", () => {
  describe("isForeignKeyViolation", () => {
    it.each([
      ["Prisma's P2003", { code: "P2003" }],
      [
        "the foreign-key SQLSTATE 23503",
        { code: "P2010", meta: { code: "23503" } },
      ],
      [
        "a RESTRICT refusal, SQLSTATE 23001",
        { code: "P2010", meta: { code: "23001" } },
      ],
    ])("matches %s", (_label, error) => {
      expect(isForeignKeyViolation(error)).toBe(true);
    });

    it("does not match a unique violation", () => {
      expect(isForeignKeyViolation({ code: "P2002" })).toBe(false);
    });
  });

  describe("isUniqueViolation", () => {
    it("matches Prisma's P2002 code", () => {
      expect(isUniqueViolation({ code: "P2002" })).toBe(true);
    });

    it("matches the raw SQLSTATE 23505 in meta.code", () => {
      expect(
        isUniqueViolation({ code: "P2010", meta: { code: "23505" } }),
      ).toBe(true);
    });

    it("matches 23505 on a raw DriverAdapterError cause", () => {
      expect(isUniqueViolation(driverAdapterError("23505", "dup"))).toBe(true);
    });

    it("ignores unrelated and non-object errors", () => {
      expect(isUniqueViolation(new Error("nope"))).toBe(false);
      expect(isUniqueViolation({ code: "P2025" })).toBe(false);
      expect(isUniqueViolation(null)).toBe(false);
      expect(isUniqueViolation(undefined)).toBe(false);
    });
  });

  describe("isExclusionViolation", () => {
    it("matches the structured SQLSTATE 23P01 in meta.code", () => {
      expect(
        isExclusionViolation({ code: "P2010", meta: { code: "23P01" } }),
      ).toBe(true);
    });

    it("matches 23P01 on a raw DriverAdapterError cause", () => {
      expect(
        isExclusionViolation(driverAdapterError("23P01", "conflicting key")),
      ).toBe(true);
    });

    it("matches the constraint name in the message (Prisma unmodelled-constraint gap)", () => {
      expect(
        isExclusionViolation({
          message:
            'conflicting key value violates exclusion constraint "occurrence_no_confirmed_overlap"',
        }),
      ).toBe(true);
    });

    it("matches the bare 23P01 SQLSTATE token in the message", () => {
      expect(isExclusionViolation({ message: "ERROR: 23P01: conflict" })).toBe(
        true,
      );
    });

    it("does not confuse a unique violation for an exclusion one", () => {
      expect(isExclusionViolation({ code: "P2002" })).toBe(false);
      expect(isExclusionViolation(new Error("unique constraint failed"))).toBe(
        false,
      );
      expect(isExclusionViolation(driverAdapterError("23505", "dup"))).toBe(
        false,
      );
      expect(isExclusionViolation(undefined)).toBe(false);
    });
  });

  describe("isTransactionStartTimeout", () => {
    const START =
      "Transaction API error: Unable to start a transaction in the given time.";
    // Prisma 7's TransactionManagerError, as the transaction manager throws it.
    const managerError = () =>
      Object.assign(new Error(START), {
        name: "TransactionManagerError",
        code: "P2028",
      });
    // The same failure once the client wraps it as a known request error.
    const knownRequestError = () =>
      new Prisma.PrismaClientKnownRequestError(START, {
        code: "P2028",
        clientVersion: "7.10.1",
      });

    it.each([
      ["the transaction manager's error", managerError],
      ["the client's known request error", knownRequestError],
    ])("matches %s, which rolled nothing forward", (_shape, make) => {
      expect(isTransactionStartTimeout(make())).toBe(true);
      expect(isRolledBackTransaction(make())).toBe(true);
      expect(isPoolExhaustion(make())).toBe(true);
      expect(isTransactionExpired(make())).toBe(false);
    });

    it("needs the code and the wording together", () => {
      expect(isTransactionStartTimeout(new Error(START))).toBe(false);
      expect(
        isTransactionStartTimeout(
          Object.assign(
            new Error(
              "Transaction API error: Transaction already closed: A query cannot be executed on a transaction that was rolled back.",
            ),
            { code: "P2028" },
          ),
        ),
      ).toBe(false);
      expect(
        isTransactionStartTimeout(
          Object.assign(
            new Error(
              "Transaction API error: A query cannot be executed on an expired transaction. The timeout for this transaction was 8000 ms, however 8100 ms passed since the start of the transaction.",
            ),
            { code: "P2028" },
          ),
        ),
      ).toBe(false);
      expect(isTransactionStartTimeout(null)).toBe(false);
    });
  });
});

describe("isLockTimeout", () => {
  it("matches SQLSTATE 55P03 in a P2010 raw-query error's meta.code", () => {
    expect(isLockTimeout({ code: "P2010", meta: { code: "55P03" } })).toBe(
      true,
    );
  });

  it("matches 55P03 on a raw DriverAdapterError cause", () => {
    expect(
      isLockTimeout(
        driverAdapterError("55P03", "canceling statement due to lock timeout"),
      ),
    ).toBe(true);
  });

  it("ignores other lock and conflict codes and non-objects", () => {
    expect(isLockTimeout(driverAdapterError("40P01", "deadlock"))).toBe(false);
    expect(isLockTimeout({ code: "P2034", meta: { code: "40001" } })).toBe(
      false,
    );
    expect(isLockTimeout(new Error("Query read timeout"))).toBe(false);
    expect(isLockTimeout({ message: "55P03" })).toBe(false);
    expect(isLockTimeout(null)).toBe(false);
  });
});
