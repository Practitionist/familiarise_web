/**
 * @vitest-environment node
 */

/**
 * A malformed id that reaches a `uuid` column (SQLSTATE 22P02) answers 400 `INVALID_ID` through the
 * shared error path and never reaches Sentry; any other 22P02 is still a fault.
 */

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));

import * as Sentry from "@sentry/nextjs";
import { apiError } from "../../lib/errors/api-error";
import { isInvalidUuidInput } from "../../lib/db/pg-errors";
import { refusalJson } from "../../lib/errors/refusal-json";
import {
  invalidEnumError,
  invalidUuidFindError,
  invalidUuidRawError,
} from "../fixtures/invalid-uuid-errors";

const captureException = Sentry.captureException as Mock;

beforeEach(() => vi.clearAllMocks());
vi.spyOn(console, "warn").mockImplementation(() => undefined);
vi.spyOn(console, "error").mockImplementation(() => undefined);

it.each([
  ["a model read", invalidUuidFindError],
  ["a raw query", invalidUuidRawError],
])(
  "apiError answers 400 INVALID_ID for %s with a malformed id, without capturing",
  async (_label, make) => {
    const res = apiError({ tag: "[Test]", error: make() });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: "Invalid id",
      code: "INVALID_ID",
    });
    expect(captureException).not.toHaveBeenCalled();
  },
);

it("apiError still answers 500 and captures a 22P02 that is not a uuid", async () => {
  const res = apiError({ tag: "[Test]", error: invalidEnumError() });
  expect(res.status).toBe(500);
  expect(captureException).toHaveBeenCalledTimes(1);
});

it("refusalJson answers 400 INVALID_ID for a malformed id, and null for any other error", async () => {
  const res = refusalJson(invalidUuidFindError());
  expect(res?.status).toBe(400);
  await expect(res?.json()).resolves.toEqual({
    error: "Invalid id",
    code: "INVALID_ID",
  });
  expect(refusalJson(invalidEnumError())).toBeNull();
});

it("recognises only the uuid form of 22P02", () => {
  expect(isInvalidUuidInput(invalidUuidFindError())).toBe(true);
  expect(isInvalidUuidInput(invalidUuidRawError())).toBe(true);
  expect(isInvalidUuidInput(invalidEnumError())).toBe(false);
  expect(
    isInvalidUuidInput(new Error("invalid input syntax for type uuid")),
  ).toBe(false);
});
