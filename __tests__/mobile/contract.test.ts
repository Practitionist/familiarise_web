/**
 * @vitest-environment node
 */

/**
 * The frozen shapes: one committed example per answer, the same files the app's
 * own tests read. A changed schema or example is a changed contract.
 */

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";

vi.mock("../../lib/auth-helpers", () => ({ requireApiSession: vi.fn() }));

import { NextRequest } from "next/server";
import { GET as config } from "../../app/api/mobile/v1/config/route";
import * as notFound from "../../app/api/mobile/v1/[[...notFound]]/route";
import { MOBILE_API_HEADER } from "../../lib/mobile/v1/path";
import { isWriteBlockedInDegraded } from "../../lib/maintenance-edge";
import {
  CurrentSessionResponse,
  SessionsResponse,
  SignedInResponse,
} from "../../schemas/mobile/v1/auth";
import { ErrorResponse } from "../../schemas/mobile/v1/common";
import { ConfigResponse } from "../../schemas/mobile/v1/config";
import {
  DraftResponse,
  DraftSavedResponse,
  OnboardedResponse,
  OnboardingResponse,
} from "../../schemas/mobile/v1/onboarding";

const ROOT = path.join(__dirname, "..", "..");
const EXAMPLES = path.join(ROOT, "schemas/mobile/v1/examples");
const V1 = path.join(ROOT, "app/api/mobile/v1");

const SCHEMAS: Record<string, z.ZodType> = {
  "change-password": SignedInResponse,
  config: ConfigResponse,
  error: ErrorResponse,
  google: SignedInResponse,
  onboarded: OnboardedResponse,
  onboarding: OnboardingResponse,
  "onboarding-draft": DraftResponse,
  "onboarding-draft-saved": DraftSavedResponse,
  session: CurrentSessionResponse,
  sessions: SessionsResponse,
  "sign-in": SignedInResponse,
  "verify-email": SignedInResponse,
};

const example = (name: string): unknown =>
  JSON.parse(fs.readFileSync(path.join(EXAMPLES, `${name}.json`), "utf8"));

describe("the committed examples", () => {
  it("cover every response schema and nothing else", () => {
    expect(fs.readdirSync(EXAMPLES).sort()).toEqual(
      Object.keys(SCHEMAS)
        .map((name) => `${name}.json`)
        .sort(),
    );
  });

  it.each(Object.entries(SCHEMAS))(
    "%s is exactly its schema",
    (name, schema) => {
      expect(schema.parse(example(name))).toEqual(example(name));
      expect(
        schema.safeParse({ ...Object(example(name)), userAgent: "leak" })
          .success,
      ).toBe(false);
    },
  );
});

const get = (url: string) =>
  new NextRequest(`http://localhost${url}`, {
    headers: { [MOBILE_API_HEADER]: "1" },
  });

it("answers /config with its schema", async () => {
  const answer = await config(get("/api/mobile/v1/config"), {});
  expect(answer.status).toBe(200);
  ConfigResponse.parse(await answer.json());
});

it("answers nothing that middleware did not treat as the app's", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const url = "http://localhost/api/mobile/v1/config";
  expect((await config(new NextRequest(url), {})).status).toBe(404);
});

it.each(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const)(
  "answers %s on an unknown path in the error shape",
  async (method) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const answer = await notFound[method](get("/api/mobile/v1/nothing"), {});
    expect(answer.status).toBe(404);
    expect(ErrorResponse.parse(await answer.json()).error.code).toBe(
      "NOT_FOUND",
    );
  },
);

describe("maintenance", () => {
  // Like /api/auth/*, open while bookings and money are frozen: people must be able to sign in and out.
  const OPEN = /^\/api\/mobile\/v1\/auth\//;

  const writes = fs
    .readdirSync(V1, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith("route.ts") && !file.includes("[[..."))
    .flatMap((file) => {
      const source = fs.readFileSync(path.join(V1, file), "utf8");
      const url = `/api/mobile/v1/${path.dirname(file)}`.replace(
        /\[\w+\]/g,
        "x",
      );
      return [
        ...source.matchAll(/export const (POST|PUT|PATCH|DELETE)\b/g),
      ].map(([, method]) => [method, url] as const);
    });

  it("sees the writes", () => expect(writes.length).toBeGreaterThan(9));

  it.each(writes)(
    "covers %s %s, or keeps it open on purpose",
    (method, url) => {
      expect(isWriteBlockedInDegraded(url, method)).toBe(!OPEN.test(url));
    },
  );
});
