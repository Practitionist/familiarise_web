/**
 * @vitest-environment node
 */

/**
 * Route contract for `POST /api/uploads/image/upload-url` and `/commit`: what
 * each uploader sends parses under the route's schema, and each target's
 * authoriser refuses the wrong caller before anything is minted or written.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));
const mockRequireOrgAccess = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: (...a: unknown[]) => mockRequireOrgAccess(...a),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  documentUploadUrlLimiter: {},
  documentCommitLimiter: {},
}));
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
const mockCreate = vi.hoisted(() => vi.fn());
const mockCommit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storage/image-upload", () => ({
  createImageUpload: (...a: unknown[]) => mockCreate(...a),
  commitImageUpload: (...a: unknown[]) => mockCommit(...a),
}));
const planOwner = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => {
  const plan = { findUnique: () => planOwner() };
  return {
    __esModule: true,
    default: {
      classPlan: plan,
      webinarPlan: plan,
      consultationPlan: plan,
      mentorshipPlan: plan,
      digitalProduct: plan,
    },
  };
});
const mockPut = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => undefined));
vi.mock("@/lib/documents/direct-upload", () => ({
  putFileWithProgress: (...a: unknown[]) => mockPut(...a),
}));

import { POST as uploadUrl } from "@/app/api/uploads/image/upload-url/route";
import { POST as commit } from "@/app/api/uploads/image/commit/route";
import {
  ImageCommitRequestSchema,
  ImageUploadUrlRequestSchema,
  type ImageSubject,
} from "@/lib/storage/image-upload-policy";
import { uploadImage } from "@/lib/storage/image-upload-client";
import { commitPlanImage } from "@/components/plans/PlanImageUploader";

const KEY = "11111111-2222-4333-8444-555555555555";
const post = (handler: (r: Request) => Promise<Response>, body: unknown) =>
  handler(
    new Request("http://x.test/api/uploads/image", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: { id: "u1", role: "CONSULTANT" } });
  mockCreate.mockResolvedValue({
    ok: true,
    path: `avatars/u1/${KEY}.png`,
    signedUrl: "https://proj.supabase.co/storage/v1/object/upload/sign/x",
    token: "tok",
    mimeType: "image/png",
  });
  mockCommit.mockResolvedValue({
    ok: true,
    url: "https://proj.supabase.co/storage/v1/object/public/x.png",
  });
  planOwner.mockResolvedValue({ expertProfile: { userId: "u1" } });
  mockRequireOrgAccess.mockResolvedValue({
    org: { status: "ACTIVE" },
    member: { id: "mem_1" },
  });
});

describe("what each uploader sends", () => {
  const sent: unknown[] = [];
  beforeEach(() => {
    sent.length = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      const body = String(url).endsWith("/upload-url")
        ? {
            path: `x/${KEY}.png`,
            signedUrl: "https://proj.supabase.co/sign",
            token: "tok",
            mimeType: "image/png",
          }
        : { url: "https://proj.supabase.co/public/x.png" };
      return new Response(JSON.stringify(body), { status: 200 });
    });
  });

  const png = () =>
    new File([new Uint8Array(10)], "a.png", { type: "image/png" });

  it.each<[string, ImageSubject]>([
    ["the avatar editor", { target: "AVATAR" }],
    ["the branding logo", { target: "ORG_LOGO", orgId: "org_1" }],
    ["the branding banner", { target: "ORG_BANNER", orgId: "org_1" }],
  ])("%s parses under both schemas", async (_label, subject) => {
    await uploadImage(subject, png(), () => undefined);
    expect(ImageUploadUrlRequestSchema.safeParse(sent[0]).success).toBe(true);
    expect(ImageCommitRequestSchema.safeParse(sent[1]).success).toBe(true);
  });

  it.each(["class-plans", "digital-products"] as const)(
    "the %s cover uploader parses under both schemas",
    async (planType) => {
      await commitPlanImage(planType, "plan_1", {
        kind: "upload",
        file: png(),
      });
      expect(ImageUploadUrlRequestSchema.parse(sent[0])).toMatchObject({
        target: "PLAN_COVER",
        planType,
        planId: "plan_1",
      });
      expect(ImageCommitRequestSchema.safeParse(sent[1]).success).toBe(true);
    },
  );

  it("refuses an SVG before any request", async () => {
    const svg = new File(["<svg/>"], "a.svg", { type: "image/svg+xml" });
    await expect(
      uploadImage({ target: "ORG_LOGO", orgId: "org_1" }, svg, () => undefined),
    ).rejects.toThrow("JPEG, PNG or WebP");
    expect(sent).toEqual([]);
  });
});

describe("authorisers", () => {
  const upload = (subject: object) =>
    post(uploadUrl, { ...subject, mimeType: "image/png", sizeBytes: 100 });

  it("answers 401 without a session", async () => {
    mockGetSession.mockResolvedValue(null);
    expect((await upload({ target: "AVATAR" })).status).toBe(401);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("answers 400 for an unknown target", async () => {
    expect((await upload({ target: "CONSULTANT_COVER" })).status).toBe(400);
  });

  it("scopes an avatar to the session's user whatever the body names", async () => {
    const res = await upload({ target: "AVATAR", userId: "u2" });
    expect(res.status).toBe(200);
    expect(mockCreate).toHaveBeenCalledWith(
      { target: "AVATAR", userId: "u1" },
      { mimeType: "image/png", sizeBytes: 100 },
    );
  });

  it.each([
    upload,
    (s: object) => post(commit, { ...s, path: `x/${KEY}.png` }),
  ])("refuses a plan cover for another expert's plan", async (call) => {
    planOwner.mockResolvedValue({ expertProfile: { userId: "u2" } });
    const res = await call({
      target: "PLAN_COVER",
      planType: "digital-products",
      planId: "dp_1",
    });
    expect(res.status).toBe(403);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockCommit).not.toHaveBeenCalled();
  });

  it("refuses a plan cover for a plan that does not exist", async () => {
    planOwner.mockResolvedValue(null);
    const res = await upload({
      target: "PLAN_COVER",
      planType: "class-plans",
      planId: "missing",
    });
    expect(res.status).toBe(403);
  });

  it("asks for settings.manage on the organisation and passes its refusal through", async () => {
    mockRequireOrgAccess.mockResolvedValue({
      error: Response.json({ error: "Forbidden" }, { status: 403 }),
    });
    const res = await upload({ target: "ORG_LOGO", orgId: "org_1" });
    expect(res.status).toBe(403);
    expect(mockRequireOrgAccess).toHaveBeenCalledWith("org_1", {
      permission: "settings.manage",
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("refuses branding for a suspended organisation", async () => {
    mockRequireOrgAccess.mockResolvedValue({
      org: { status: "SUSPENDED" },
      member: { id: "mem_1" },
    });
    const res = await post(commit, {
      target: "ORG_BANNER",
      orgId: "org_1",
      path: `banners/org_1/${KEY}.png`,
    });
    expect(res.status).toBe(409);
    expect(mockCommit).not.toHaveBeenCalled();
  });

  it("commits for the org member with their membership as the audit actor", async () => {
    const res = await post(commit, {
      target: "ORG_LOGO",
      orgId: "org_1",
      path: `logos/org_1/${KEY}.png`,
    });
    expect(res.status).toBe(200);
    expect(mockCommit).toHaveBeenCalledWith(
      { target: "ORG_LOGO", orgId: "org_1", memberId: "mem_1" },
      `logos/org_1/${KEY}.png`,
    );
  });

  it("answers a refused commit with its code and sentence", async () => {
    mockCommit.mockResolvedValue({ ok: false, code: "IMAGE_CONTENT_MISMATCH" });
    const res = await post(commit, {
      target: "AVATAR",
      path: `avatars/u1/${KEY}.png`,
    });
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({
      code: "IMAGE_CONTENT_MISMATCH",
      error: expect.stringContaining("isn't a real"),
    });
  });
});
