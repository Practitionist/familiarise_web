/**
 * The app's onboarding doors: they judge by the wizard's own schemas, keep the
 * web's draft row, and finish through the web's functions on a real Postgres.
 */

import fs from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const caller = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiSession: async () => ({ session: await caller.read() }),
}));
vi.mock("../../lib/auth-server", () => ({ getSession: () => caller.read() }));
vi.mock("../../lib/auth", () => ({ auth: {} }));
vi.mock("../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../lib/rate-limit")>(
    "../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));

import { NextRequest } from "next/server";
import * as onboarding from "../../app/api/mobile/v1/onboarding/route";
import * as gate from "../../app/api/mobile/v1/onboarding/gate/route";
import * as expert from "../../app/api/mobile/v1/onboarding/expert/route";
import * as draft from "../../app/api/mobile/v1/onboarding/draft/route";
import { newId } from "../../lib/ids/new-id";
import { MOBILE_API_HEADER } from "../../lib/mobile/v1/path";
import { saveOnboardingDraft } from "../../lib/onboarding/draft-store";
import { STEP_ORDER } from "../../lib/onboarding/field-map";
import prisma from "../../lib/prisma";
import { ErrorResponse } from "../../schemas/mobile/v1/common";
import {
  DraftResponse,
  DraftSavedResponse,
  OnboardedResponse,
  OnboardingResponse,
} from "../../schemas/mobile/v1/onboarding";

let userId = "";
let email = "";
let domain = { id: "", name: "" };

/** The session as customSession would shape it from the rows. */
async function readSession() {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: {
      expertProfile: { select: { id: true } },
      learnerProfile: { select: { id: true } },
    },
  });
  return {
    session: { id: newId() },
    user: {
      ...user,
      onboardingCompleted: user.onboardingCompleted === true,
      expertProfileId: user.expertProfile?.id,
      learnerProfileId: user.learnerProfile?.id,
    },
  };
}
const finishAs = (profile: "learnerProfile" | "expertProfile") =>
  prisma.user.update({
    where: { id: userId },
    data: {
      onboardingCompleted: true,
      ...(profile === "learnerProfile"
        ? { learnerProfile: { create: {} } }
        : {
            expertProfile: {
              create: {
                description: "",
                scheduleType: "WEEKLY",
                domain: { connect: { id: domain.id } },
              },
            },
          }),
    },
  });
async function invite() {
  const inviter = await prisma.user.create({
    data: { name: "Inviter", email: `inviter-${newId()}@example.com` },
  });
  const org = await prisma.organization.create({
    data: { name: "Test org", slug: `org-${newId()}` },
  });
  await prisma.invitation.create({
    data: {
      organizationId: org.id,
      email,
      role: "MANAGER",
      inviterId: inviter.id,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
}
const storedDraft = () =>
  prisma.onboardingDraft.findUnique({ where: { userId } });

const LEARNER = {
  path: "LEARNER",
  name: "Lena Rao",
  timezone: "Asia/Kolkata",
  dateOfBirth: "1998-04-02",
  termsAccepted: true,
  privacyAccepted: true,
};
const expertAnswers = () => ({
  ...LEARNER,
  path: "EXPERT",
  description: "I help teams ship.",
  domain,
  scheduleType: "WEEKLY",
  weeklySlots: [
    {
      startDay: "MONDAY",
      startTimeUtc: 240,
      endDay: "MONDAY",
      endTimeUtc: 300,
    },
  ],
});

let keyCount = 0;
const request = (method: string, body?: unknown, key?: string | null) =>
  new NextRequest("http://localhost/api/mobile/v1/onboarding", {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      [MOBILE_API_HEADER]: "1",
      ...(key === null
        ? {}
        : { "Idempotency-Key": key ?? `test-key-${(keyCount += 1)}-0000` }),
    },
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

beforeEach(async () => {
  email = `lena-${newId()}@example.com`;
  ({ id: userId } = await prisma.user.create({
    data: { name: "Lena Rao", email, emailVerified: true },
  }));
  domain = await prisma.expertiseDomain.create({
    data: { name: `domain-${newId()}` },
    select: { id: true, name: true },
  });
  caller.read.mockImplementation(readSession);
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
      ["timezone", "personal", "REQUIRED"],
      ["dateOfBirth", "personal", "REQUIRED"],
      ["termsAccepted", "agreement", "REQUIRED"],
      ["privacyAccepted", "agreement", "REQUIRED"],
    ]);
  });

  it("judges an expert's draft by the submit's own rules", async () => {
    const {
      termsAccepted: _t,
      privacyAccepted: _p,
      ...answers
    } = expertAnswers();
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

  it.each([
    [
      "customSlots",
      { scheduleType: "CUSTOM", customSlots: [{ startsAt: "", endsAt: "" }] },
    ],
    ["domain", { domain: { id: "", name: "" } }],
    ["domain", { domain: undefined }],
    ["description", { description: "" }],
    ["description", { description: undefined }],
    ["timezone", { timezone: "" }],
    [
      "weeklySlots",
      {
        weeklySlots: [
          {
            startDay: "MONDAY",
            startTimeUtc: 240,
            endDay: "MONDAY",
            endTimeUtc: 300,
          },
          {
            startDay: "MONDAY",
            startTimeUtc: 270,
            endDay: "MONDAY",
            endTimeUtc: 330,
          },
        ],
      },
    ],
  ])(
    "names a %s the submit would refuse, and the submit refuses it",
    async (field, change) => {
      const answers = { ...expertAnswers(), ...change };
      const saved = await draft.PUT(
        request("PUT", {
          baseVersion: 0,
          path: "EXPERT",
          step: "review",
          answers,
        }),
        {},
      );
      expect(saved.status).toBe(200);
      expect((await read()).missing.map((m) => m.field)).toContain(field);
      const refused = await refusal(
        await onboarding.POST(request("POST", answers), {}),
      );
      expect(refused.status).toBe(422);
      expect(refused.fields).toHaveProperty(field);
    },
  );

  it("asks an invited person only for the gate's answers", async () => {
    await invite();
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
    await finishAs("learnerProfile");
    expect(await read()).toMatchObject({
      state: "COMPLETE",
      canAddExpert: true,
      allowedPaths: [],
    });
    await finishAs("expertProfile");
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
    expect((await storedDraft())?.version).toBe(2);
  });

  it("keeps an organisation's answers from the web, and asks the app for a path", async () => {
    const organisation = { answers: { name: "Acme" } };
    await saveOnboardingDraft(userId, {
      baseVersion: 0,
      path: "ORGANISATION",
      currentStep: 2,
      payload: { path: "ORGANISATION", organisation },
    });
    expect((await read()).missing[0].field).toBe("path");
    expect((await save(1, { goals: "Learn" })).status).toBe(200);
    expect((await storedDraft())?.payload).toMatchObject({
      goals: "Learn",
      organisation,
    });
  });

  it("takes no date of birth that is not in the calendar", async () => {
    expect(
      await refusal(await save(0, { dateOfBirth: "2001-02-29" })),
    ).toMatchObject({ status: 422, code: "VALIDATION_FAILED" });
  });

  it("is cleared, and stays cleared", async () => {
    await save(0);
    for (let i = 0; i < 2; i++) {
      expect((await draft.DELETE(request("DELETE"), {})).status).toBe(204);
    }
    expect(await storedDraft()).toBeNull();
  });

  it("is not kept for an account erased since its session was read", async () => {
    await prisma.user.update({
      where: { id: userId },
      data: { erasedAt: new Date() },
    });
    expect(await refusal(await save(0, { goals: "Learn" }))).toMatchObject({
      status: 401,
      code: "UNAUTHENTICATED",
    });
    expect(await storedDraft()).toBeNull();
  });

  it("is not kept for a finished expert", async () => {
    await finishAs("expertProfile");
    expect(await refusal(await save(0))).toMatchObject({
      status: 409,
      code: "ALREADY_ONBOARDED",
    });
  });
});

describe("the submit", () => {
  const submit = (body: unknown, key?: string | null) =>
    onboarding.POST(request("POST", body, key), {});

  it("makes the expert the web would make, keeps the account's email and drops the draft", async () => {
    await prisma.onboardingDraft.create({ data: { userId, payload: {} } });
    const answer = await submit({
      ...expertAnswers(),
      email: "other@example.com",
    });
    expect(answer.status).toBe(200);
    expect(OnboardedResponse.parse(await answer.json())).toMatchObject({
      user: { email, onboardingCompleted: true },
      // No document was sent, so the check waits.
      verification: "DEFERRED",
      notice: null,
    });
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: {
        expertProfile: { include: { availabilityWindowsWeekly: true } },
      },
    });
    expect(user).toMatchObject({
      email,
      timezone: "Asia/Kolkata",
      expertProfile: { domainId: domain.id },
    });
    expect(user.termsAcceptedAt).not.toBeNull();
    expect(user.expertProfile?.availabilityWindowsWeekly).toHaveLength(1);
    expect(await storedDraft()).toBeNull();
  });

  it("happens once for one key, answers the same, and refuses another body under it", async () => {
    const key = `key-${newId()}`;
    const first = await submit(LEARNER, key);
    const again = await submit(LEARNER, key);
    expect(await again.json()).toEqual(await first.json());
    expect(
      await refusal(await submit({ ...LEARNER, name: "Lena" }, key)),
    ).toMatchObject({ status: 422, code: "IDEMPOTENCY_KEY_REUSED" });
    const receipt = await prisma.idempotencyRecord.findFirstOrThrow({
      where: { key },
    });
    // Nothing about the person is stored beside the key.
    expect(receipt.responseBody).toEqual({
      verification: "NOT_NEEDED",
      notice: null,
    });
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
    expect((await readSession()).user.onboardingCompleted).toBe(false);
  });

  it("passes the web's own refusals on, and frees the key for the corrected answers", async () => {
    const phone = `+9198${String(Date.now()).slice(-8)}`;
    await prisma.user.create({
      data: { name: "Other", email: `other-${newId()}@example.com`, phone },
    });
    const key = `key-${newId()}`;
    const taken = await refusal(await submit({ ...LEARNER, phone }, key));
    expect(taken).toMatchObject({ status: 409, code: "PHONE_TAKEN" });
    expect(taken.fields).toHaveProperty("phone");
    expect((await submit(LEARNER, key)).status).toBe(200);
    expect(await refusal(await submit(expertAnswers()))).toMatchObject({
      status: 409,
      code: "ALREADY_ONBOARDED",
    });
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
  await invite();
  expect((await gate.POST(request("POST", body), {})).status).toBe(200);
  expect(
    await refusal(
      await gate.POST(request("POST", { ...body, termsAccepted: false }), {}),
    ),
  ).toMatchObject({ status: 422, code: "VALIDATION_FAILED" });
});

it("adds the expert side to a finished learner only", async () => {
  const add = (body: unknown) => expert.POST(request("POST", body), {});
  expect(await refusal(await add(expertAnswers()))).toMatchObject({
    status: 409,
    code: "EXPERT_NOT_AVAILABLE",
  });
  await finishAs("learnerProfile");
  expect((await refusal(await add(LEARNER))).fields).toHaveProperty("path");
  expect((await add(expertAnswers())).status).toBe(200);
  expect((await readSession()).user.expertProfileId).toBeTruthy();
});
