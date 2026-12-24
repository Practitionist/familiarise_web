/**
 * @vitest-environment node
 */

/** Record, Stop and the room's recording facts on a class's extra session: the class's host and setting decide. */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth-server", () => ({
  getSession: async () => ({
    user: { id: "u-1", role: "USER", expertProfileId: "p-1" },
  }),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    meeting: { findUnique: vi.fn() },
    expertProfile: { findUnique: vi.fn(async () => ({ id: "p-1" })) },
    appointmentParticipant: { findFirst: vi.fn(async () => null) },
    payment: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("@/lib/enterprise/membership-guards", () => ({
  mayHostSession: async (_db: unknown, plan: unknown) => Boolean(plan),
}));
vi.mock("@/lib/stream/live-voices", () => ({
  LiveRoomUnavailableError: class extends Error {},
  silenceMembers: vi.fn(),
}));
vi.mock("@/lib/stream/recording-service", () => ({ RecordingService: {} }));
vi.mock("@/lib/stream/recording-consent", () => ({
  checkRecordingConsent: async () => ({
    refusal: { code: "RECORDING_CONSENT_MISSING", waiting: 1 },
  }),
  learnerRefusal: vi.fn(),
}));
vi.mock("@/lib/stream/recording-stop", () => ({
  stopRecordingNow: vi.fn(async () => true),
}));

import { GET as info } from "@/app/api/stream/meetings/[streamCallId]/recording-info/route";
import { POST as start } from "@/app/api/stream/recordings/start/route";
import { POST as stop } from "@/app/api/stream/recordings/stop/route";
import prisma from "@/lib/prisma";

const m = prisma as unknown as Record<string, Record<string, Mock>>;
const room = (plan: { host?: string; recordingEnabled?: boolean } = {}) =>
  m.meeting.findUnique.mockResolvedValue({
    id: "m-1",
    streamCallId: "call-1",
    isRecording: true,
    occurrence: {
      expertProfileId: null,
      appointment: {
        id: "extra-1",
        class: null,
        mentorship: null,
        extraOf: {
          id: "class-apt",
          mentorship: null,
          class: {
            id: "class-1",
            classPlan: {
              expertProfileId: plan.host ?? "p-1",
              recordingEnabled: plan.recordingEnabled ?? true,
              collaborators: [],
            },
          },
        },
      },
    },
  });
const post = async (door: (r: NextRequest) => Promise<Response>) => {
  const response = await door(
    new NextRequest("http://localhost", {
      method: "POST",
      body: JSON.stringify({ meetingId: "m-1" }),
    }),
  );
  return { status: response.status, ...(await response.json()) };
};
const facts = async () => {
  const response = await info(new NextRequest("http://localhost"), {
    params: Promise.resolve({ streamCallId: "call-1" }),
  });
  return { status: response.status, ...(await response.json()) };
};

beforeEach(() => vi.clearAllMocks());

describe("an extra session of a class", () => {
  it("asks for everyone's yes when its class is recorded, and is refused when it is not", async () => {
    room();
    expect(await post(start)).toMatchObject({
      code: "RECORDING_CONSENT_MISSING",
    });
    room({ recordingEnabled: false });
    expect(await post(start)).toMatchObject({ code: "RECORDING_NOT_ENABLED" });
  });

  it("is started and stopped by its class's host only", async () => {
    room();
    expect((await post(stop)).status).toBe(200);
    room({ host: "p-2" });
    expect((await post(stop)).code).toBe("FORBIDDEN");
    expect((await post(start)).code).toBe("FORBIDDEN");
  });

  it("tells a learner of the class whether it is being recorded", async () => {
    room({ host: "p-2" });
    m.appointmentParticipant.findFirst.mockImplementation(
      async ({ where }: { where: { appointmentId: string } }) =>
        where.appointmentId === "class-apt" ? { id: "seat" } : null,
    );
    expect(await facts()).toMatchObject({
      status: 200,
      recordingEnabled: true,
      isRecording: true,
    });
  });
});
