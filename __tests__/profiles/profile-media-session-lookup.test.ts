/**
 * @jest-environment node
 */

/**
 * The cover image and intro video routes answer a failed session lookup with
 * the 503 every route gives it, never a 500 or a sign-out; a signed-out caller
 * still gets 401. The session, database and services are mocked.
 */

const mockSession = jest.fn();
jest.mock("@/lib/auth-server", () => ({
  getSession: () => mockSession(),
}));
jest.mock("@/lib/rate-limit", () => ({
  applyRateLimit: jest.fn(async () => null),
  documentUploadUrlLimiter: {},
  documentCommitLimiter: {},
}));
const mockReport = jest.fn();
jest.mock("@/lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => mockReport(...a),
  reportSentryMessage: jest.fn(),
}));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    consultantProfile: { findFirst: jest.fn(async () => ({ id: "cp1" })) },
  },
}));
jest.mock("@/lib/storage/image-upload", () => ({
  removeImage: jest.fn(async () => ({ ok: true, removed: true })),
}));
jest.mock("@/lib/profiles/intro-video", () => ({
  commitIntroVideo: jest.fn(),
  createIntroVideoUpload: jest.fn(),
  removeIntroVideo: jest.fn(async () => ({ ok: true, removed: true })),
}));

import { SessionLookupFailedError } from "@/lib/auth/session-lookup-error";
import { DELETE as deleteCover } from "@/app/api/consultant/cover-image/route";
import { DELETE as deleteVideo } from "@/app/api/consultant/intro-video/route";
import { POST as videoUploadUrl } from "@/app/api/consultant/intro-video/upload-url/route";
import { POST as commitVideo } from "@/app/api/consultant/intro-video/commit/route";

const post = () =>
  new Request("http://localhost/x", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });

const handlers: Array<[string, () => Promise<Response>]> = [
  ["cover image DELETE", () => deleteCover()],
  ["intro video DELETE", () => deleteVideo()],
  ["intro video upload-url", () => videoUploadUrl(post())],
  ["intro video commit", () => commitVideo(post())],
];

beforeEach(() => jest.clearAllMocks());

describe.each(handlers)("%s", (_name, call) => {
  it("answers a failed session lookup with 503 and Retry-After", async () => {
    mockSession.mockRejectedValue(
      new SessionLookupFailedError(new Error("pool timeout")),
    );
    const res = await call();
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("2");
    expect((await res.json()).code).toBe("SESSION_LOOKUP_FAILED");
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("still answers a signed-out caller with 401", async () => {
    mockSession.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(401);
  });
});
