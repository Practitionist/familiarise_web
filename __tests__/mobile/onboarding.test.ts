/**
 * @vitest-environment node
 */

/**
 * The app's onboarding doors: they judge by the wizard's own schemas, keep the
 * web's draft row, and finish through the web's functions.
 */

import fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Row } from "../fixtures/mem-db";

const world = vi.hoisted(() => ({
  session: vi.fn(),
  draft: null as Record<string, unknown> | null,
  profile: {} as Record<string, unknown>,
  keys: [] as Record<string, unknown>[],
  gate: vi.fn(),
  submit: vi.fn(),
  addExpert: vi.fn(),
  gateEligible: vi.fn(),
  verificationRequests: 0,
}));

vi.mock("../../lib/auth-helpers", () => ({
  requireApiSession: async () => ({ session: await world.session() }),
}));
vi.mock("../../lib/auth-server", () => ({ getSession: () => world.session() }));
vi.mock("../../lib/auth", () => ({ auth: {} }));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  getClientIp: () => "203.0.113.9",
  onboardingSubmitLimiter: {},
  onboardingDraftLimiter: {},
  mobileCodeLimiter: {},
  mobileMailIpLimiter: {},
  mobileSignInIpLimiter: {},
}));
vi.mock("../../utils/onboarding-server", () => ({
  processOnboardingData: (...a: unknown[]) => world.submit(...a),
  addExpertIdentity: (...a: unknown[]) => world.addExpert(...a),
}));
vi.mock("../../utils/onboarding-completion", () => ({
  canUseOnboardingGate: () => world.gateEligible(),
  claimOnboardingCompletion: async () => true,
  recordOnboardingConsent: async () => undefined,
}));
vi.mock("../../lib/prisma", async () => {
  const { memTable } = await import("../fixtures/mem-db");
  const deleteMany = (rows: Row[]) => async (args: { where: Row }) => {
    const at = rows.findIndex((r) => r.key === args.where.key);
    if (at >= 0) rows.splice(at, 1);
    return { count: at >= 0 ? 1 : 0 };
  };
  const keys = memTable(world.keys);
  return {
    __esModule: true,
    default: {
      $transaction: async (run: (tx: object) => unknown) => run({}),
      user: { findUnique: async () => world.profile },
      verificationRequest: { count: async () => world.verificationRequests },
      idempotencyRecord: {
        ...keys,
        create: async ({ data }: { data: Row }) => {
          if (world.keys.some((r) => r.key === data.key)) {
            throw Object.assign(new Error("taken"), { code: "P2002" });
          }
          world.keys.push({ ...data });
          return data;
        },
        findUnique: async (args: {
          where: { scope_key_userId: { key: string } };
        }) =>
          world.keys.find((r) => r.key === args.where.scope_key_userId.key) ??
          null,
        deleteMany: deleteMany(world.keys),
      },
      onboardingDraft: {
        findUnique: async () => world.draft,
        updateMany: async ({ where, data }: { where: Row; data: Row }) => {
          if (world.draft?.version !== where.version) return { count: 0 };
          world.draft = {
            ...world.draft,
            ...data,
            version: Number(where.version) + 1,
          };
          return { count: 1 };
        },
        create: async ({ data }: { data: Row }) => {
          world.draft = data;
        },
        deleteMany: async () => {
          world.draft = null;
          return { count: 1 };
        },
      },
    },
  };
});

import { NextRequest } from "next/server";
import * as onboarding from "../../app/api/mobile/v1/onboarding/route";
import * as gate from "../../app/api/mobile/v1/onboarding/gate/route";
import * as expert from "../../app/api/mobile/v1/onboarding/expert/route";
import * as draft from "../../app/api/mobile/v1/onboarding/draft/route";
import { STEP_ORDER } from "../../lib/onboarding/field-map";
import { ErrorResponse } from "../../schemas/mobile/v1/common";
import {
  DraftResponse,
  DraftSavedResponse,
  OnboardedResponse,
  OnboardingResponse,
} from "../../schemas/mobile/v1/onboarding";

const USER = {
  id: "019b5c1e-7a40-7c3e-9d52-3f6a1b8e0c11",
  name: "Lena Rao",
  email: "lena@example.com",
  emailVerified: true,
  image: null,
  role: "USER",
  onboardingCompleted: false,
};
const LEARNER_PROFILE = "019b5c1f-02d8-7f10-8a6b-5d2c9e417b22";
const DOMAIN = {
  id: "019b5c1f-9b61-7e04-b1c7-84f0d3a26e33",
  name: "Technology",
};
const LEARNER = {
  path: "LEARNER",
  name: "Lena Rao",
  timezone: "Asia/Kolkata",
  dateOfBirth: "1998-04-02",
  termsAccepted: true,
  privacyAccepted: true,
};
const EXPERT = {
  ...LEARNER,
  path: "EXPERT",
  description: "I help teams ship.",
  domain: DOMAIN,
  scheduleType: "WEEKLY",
  weeklySlots: [
    {
      startDay: "MONDAY",
      startTimeUtc: 240,
      endDay: "MONDAY",
      endTimeUtc: 300,
    },
  ],
};

let keyCount = 0;
const request = (method: string, body?: unknown, key?: string | null) =>
  new NextRequest("http://localhost/api/mobile/v1/onboarding", {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers:
      key === null
        ? {}
        : { "Idempotency-Key": key ?? `test-key-${(keyCount += 1)}-0000` },
  });
const read = async () => {
  const answer = await onboarding.GET(request("GET"), {});
  expect(answer.status).toBe(200);
  return OnboardingResponse.parse(await answer.json());
};
const refusal = async (answer: Response) => ({
  status: answer.status,
  ...ErrorResponse.parse(await answer.json()).error,
});

beforeEach(() => {
  world.session.mockResolvedValue({
    user: USER,
    session: { id: "019b5c20-1c0a-7a55-8f3e-6b9d2e508f44" },
  });
  world.draft = null;
  world.profile = { name: USER.name, email: USER.email };
  world.keys.length = 0;
  world.verificationRequests = 0;
  world.gateEligible.mockResolvedValue(false);
  world.submit.mockResolvedValue({
    success: true,
    user: {
      id: USER.id,
      expertProfileId: null,
      learnerProfileId: LEARNER_PROFILE,
    },
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("GET /onboarding", () => {
  it("tells a new person what is missing, by step", async () => {
    const answer = await read();
    expect(answer).toMatchObject({
      state: "WIZARD",
      allowedPaths: ["LEARNER", "EXPERT"],
      canAddExpert: false,
      draft: null,
      seed: { name: "Lena Rao", dateOfBirth: null },
      rules: { minimumAge: 18, bioMaxLength: 160 },
    });
    expect(answer.missing.map((m) => [m.field, m.step, m.code])).toEqual([
      ["path", "personal", "REQUIRED"],
      ["dateOfBirth", "personal", "REQUIRED"],
      ["termsAccepted", "agreement", "REQUIRED"],
      ["privacyAccepted", "agreement", "REQUIRED"],
    ]);
  });

  it("judges an expert's draft by the submit's own rules", async () => {
    const { termsAccepted: _t, privacyAccepted: _p, ...answers } = EXPERT;
    await draft.PUT(
      request("PUT", {
        baseVersion: 0,
        path: "EXPERT",
        step: "availability",
        answers: { ...answers, weeklySlots: [], websiteUrl: "not a url" },
      }),
      {},
    );
    const { missing, steps, draft: kept } = await read();
    expect(kept).toEqual({ version: 1, path: "EXPERT", step: "availability" });
    expect(missing.map((m) => [m.field, m.step, m.code])).toEqual([
      ["websiteUrl", "professional", "INVALID"],
      ["weeklySlots", "availability", "REQUIRED"],
      ["termsAccepted", "agreement", "REQUIRED"],
      ["privacyAccepted", "agreement", "REQUIRED"],
    ]);
    expect(steps).toEqual([
      { key: "personal", complete: true },
      { key: "professional", complete: false },
      { key: "availability", complete: false },
      { key: "agreement", complete: false },
      { key: "review", complete: false },
    ]);
  });

  it("asks an invited person only for the gate's answers", async () => {
    world.gateEligible.mockResolvedValue(true);
    const answer = await read();
    expect(answer.state).toBe("GATE");
    expect(answer.allowedPaths).toEqual([]);
    expect(answer.missing.map((m) => m.field)).toEqual([
      "dateOfBirth",
      "termsAccepted",
      "privacyAccepted",
    ]);
  });

  it("lets a finished learner add the expert side, and asks a finished expert nothing", async () => {
    const finished = { ...USER, onboardingCompleted: true };
    world.session.mockResolvedValue({
      user: { ...finished, learnerProfileId: LEARNER_PROFILE },
    });
    expect(await read()).toMatchObject({
      state: "COMPLETE",
      canAddExpert: true,
      allowedPaths: [],
    });
    world.session.mockResolvedValue({
      user: { ...finished, expertProfileId: DOMAIN.id },
    });
    expect(await read()).toMatchObject({
      state: "COMPLETE",
      canAddExpert: false,
      steps: [],
      missing: [],
    });
  });

  it("names the same steps, in the same order, as the web wizard", () => {
    const wizard = fs.readFileSync(
      "app/form/onboarding/OnboardingWizard.tsx",
      "utf8",
    );
    const flow = wizard.slice(wizard.indexOf("const ONBOARDING_STEPS"));
    for (const path of ["EXPERT", "LEARNER"] as const) {
      const start = flow.indexOf(`  ${path}: [`);
      const body = flow.slice(start, flow.indexOf("\n  ],", start));
      const keys = [
        ...body.matchAll(/^ {4}(personal)InfoStep,|^ {6}key: "(\w+)"/gm),
      ].map(([, personal, key]) => personal ?? key);
      expect(keys).toEqual([...STEP_ORDER[path]]);
    }
  });
});

describe("the draft", () => {
  const save = (baseVersion: number, answers: object = {}) =>
    draft.PUT(
      request("PUT", {
        baseVersion,
        path: "LEARNER",
        step: "agreement",
        answers,
      }),
      {},
    );

  it("comes back as it was saved, without consent and with a plain date", async () => {
    const saved = await save(0, {
      dateOfBirth: "1998-04-02",
      goals: "Learn",
      termsAccepted: true,
      unknown: 1,
    });
    expect(DraftSavedResponse.parse(await saved.json())).toEqual({
      version: 1,
    });
    const answer = await draft.GET(request("GET"), {});
    expect(DraftResponse.parse(await answer.json())).toEqual({
      draft: {
        version: 1,
        path: "LEARNER",
        step: "agreement",
        answers: { dateOfBirth: "1998-04-02", goals: "Learn" },
        discarded: false,
      },
    });
  });

  it("refuses a save over an older version, and keeps the newer answers", async () => {
    await save(0, { goals: "one" });
    await save(1, { goals: "two" });
    expect(await refusal(await save(1, { goals: "late" }))).toMatchObject({
      status: 409,
      code: "DRAFT_CONFLICT",
    });
    expect(world.draft?.version).toBe(2);
  });

  it("is cleared, and stays cleared", async () => {
    await save(0);
    for (let i = 0; i < 2; i++) {
      expect((await draft.DELETE(request("DELETE"), {})).status).toBe(204);
    }
    expect(world.draft).toBeNull();
  });

  it("is not kept for a finished expert", async () => {
    world.session.mockResolvedValue({
      user: { ...USER, onboardingCompleted: true, expertProfileId: DOMAIN.id },
    });
    expect(await refusal(await save(0))).toMatchObject({
      status: 409,
      code: "ALREADY_ONBOARDED",
    });
  });
});

describe("the submit", () => {
  const submit = (body: unknown, key?: string | null) =>
    onboarding.POST(request("POST", body, key), {});

  it("hands the web's function the web's body, with the account's own email", async () => {
    world.draft = { version: 1 };
    const answer = await submit({ ...EXPERT, email: "other@example.com" });
    expect(answer.status).toBe(200);
    const [userId, body] = world.submit.mock.calls[0];
    expect(userId).toBe(USER.id);
    expect(body).toMatchObject({
      path: "EXPERT",
      email: USER.email,
      timezone: "Asia/Kolkata",
      termsAccepted: true,
      expertProfile: {
        create: {
          domain: { connect: { id: DOMAIN.id } },
          availabilityWindowsWeekly: { create: EXPERT.weeklySlots },
        },
      },
    });
    expect(world.draft).toBeNull();
  });

  it("says whether the expert check was filed or is left for later", async () => {
    world.submit.mockResolvedValue({
      success: true,
      user: { expertProfileId: DOMAIN.id },
      verificationWarning: "Submit it from Settings.",
    });
    expect(
      OnboardedResponse.parse(await (await submit(EXPERT)).json()),
    ).toMatchObject({
      verification: "DEFERRED",
      notice: "Submit it from Settings.",
    });
    world.verificationRequests = 1;
    expect(
      OnboardedResponse.parse(await (await submit(EXPERT)).json()).verification,
    ).toBe("SUBMITTED");
    world.submit.mockResolvedValue({ success: true });
    expect(
      OnboardedResponse.parse(await (await submit(LEARNER)).json())
        .verification,
    ).toBe("NOT_NEEDED");
  });

  it("happens once for one key, answers the same, and refuses another body under it", async () => {
    const first = await submit(LEARNER, "one-key-000");
    const again = await submit(LEARNER, "one-key-000");
    expect(await again.json()).toEqual(await first.json());
    expect(world.submit).toHaveBeenCalledTimes(1);
    expect(
      await refusal(await submit({ ...LEARNER, name: "Lena" }, "one-key-000")),
    ).toMatchObject({ status: 422, code: "IDEMPOTENCY_KEY_REUSED" });
    // Nothing about the person is stored beside the key.
    expect(JSON.stringify(world.keys)).not.toContain("lena@example.com");
  });

  it("needs a key", async () => {
    expect(await refusal(await submit(LEARNER, null))).toMatchObject({
      status: 400,
      code: "IDEMPOTENCY_KEY_REQUIRED",
    });
  });

  it.each([
    ["dateOfBirth", { dateOfBirth: "2015-01-01" }],
    ["timezone", { timezone: undefined }],
    ["path", { path: "ORGANISATION" }],
    ["name", { name: "www.evil.example" }],
  ])("marks a bad %s", async (field, change) => {
    const refused = await refusal(await submit({ ...LEARNER, ...change }));
    expect(refused).toMatchObject({ status: 422, code: "VALIDATION_FAILED" });
    expect(Object.keys(refused.fields ?? {})).toContain(field);
    expect(world.submit).not.toHaveBeenCalled();
  });

  it.each([
    ["PHONE_TAKEN", 409, "PHONE_TAKEN"],
    ["ALREADY_ONBOARDED", 409, "ALREADY_ONBOARDED"],
    ["INVALID_SELECTION", 422, "INVALID_SELECTION"],
    ["VALIDATION", 422, "VALIDATION_FAILED"],
    ["USER_NOT_FOUND", 401, "UNAUTHENTICATED"],
  ])("passes the web's refusal %s on", async (code, status, expected) => {
    world.submit.mockResolvedValue({ success: false, error: "No.", code });
    expect(await refusal(await submit(LEARNER))).toMatchObject({
      status,
      code: expected,
    });
    // A refusal frees the key, so the corrected answers can use it.
    expect(world.keys).toHaveLength(0);
  });
});

it("finishes an invited person at the gate, and nobody else", async () => {
  const body = {
    dateOfBirth: "1998-04-02",
    termsAccepted: true,
    privacyAccepted: true,
  };
  expect(
    await refusal(await gate.POST(request("POST", body), {})),
  ).toMatchObject({ status: 403, code: "GATE_NOT_ELIGIBLE" });
  world.gateEligible.mockResolvedValue(true);
  expect((await gate.POST(request("POST", body), {})).status).toBe(200);
  expect(
    await refusal(
      await gate.POST(request("POST", { ...body, termsAccepted: false }), {}),
    ),
  ).toMatchObject({ status: 422, code: "VALIDATION_FAILED" });
});

it("adds the expert side to a finished learner only", async () => {
  const add = (body: unknown) => expert.POST(request("POST", body), {});
  expect(await refusal(await add(EXPERT))).toMatchObject({
    status: 409,
    code: "EXPERT_NOT_AVAILABLE",
  });
  world.session.mockResolvedValue({
    user: {
      ...USER,
      onboardingCompleted: true,
      learnerProfileId: LEARNER_PROFILE,
    },
  });
  world.addExpert.mockResolvedValue({
    success: true,
    user: { expertProfileId: DOMAIN.id },
  });
  expect((await refusal(await add(LEARNER))).fields).toHaveProperty("path");
  expect((await add(EXPERT)).status).toBe(200);
});
