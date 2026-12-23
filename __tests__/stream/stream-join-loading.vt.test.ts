/**
 * @vitest-environment node
 */

/**
 * Stream and meeting request-path reads load their
 * relation trees in one statement. Each case runs the real reader or route
 * against a recording Prisma stub; handlers that need richer rows than the
 * stub seeds may error after the target read, so only recorded calls are
 * asserted.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  expectJoinedCalls,
  resetRecording,
  settled,
} from "../fixtures/recording-prisma.vt";
import { mockAuthState, type MockCaller } from "../fixtures/auth-mocks.vt";

vi.mock(
  "@/lib/prisma",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/recording-prisma.vt")>(
        "../fixtures/recording-prisma.vt",
      )
    ).recordingPrismaModule,
);
vi.mock(
  "@/lib/auth-helpers",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks.vt")>(
        "../fixtures/auth-mocks.vt",
      )
    ).routeAuthModule,
);
vi.mock(
  "@/lib/auth-server",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks.vt")>(
        "../fixtures/auth-mocks.vt",
      )
    ).authServerModule,
);
vi.mock(
  "@/lib/rate-limit",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks.vt")>(
        "../fixtures/auth-mocks.vt",
      )
    ).rateLimitModule,
);
vi.mock("@/lib/meetings/access", async () => ({
  ...(await vi.importActual<typeof import("@/lib/meetings/access")>(
    "@/lib/meetings/access",
  )),
  hasStreamConsent: vi.fn(async () => true),
}));
vi.mock("@/lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("@/lib/stream-client")>(
    "@/lib/stream-client",
  )),
  isStreamConfigured: () => true,
}));
vi.mock("@/lib/novu/service", () => ({
  notifyRecordingRemoved: vi.fn(async () => undefined),
}));
vi.mock("@/lib/email/senders/booking", () => ({
  stageDocumentAndRecordingEmail: vi.fn(async () => undefined),
}));
vi.mock(
  "@/lib/observability/report",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks.vt")>(
        "../fixtures/auth-mocks.vt",
      )
    ).reportModule,
);
vi.mock(
  "@sentry/nextjs",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks.vt")>(
        "../fixtures/auth-mocks.vt",
      )
    ).sentryModule,
);

import { GET as recordingInfo } from "@/app/api/stream/meetings/[streamCallId]/recording-info/route";
import { POST as recordingStart } from "@/app/api/stream/recordings/start/route";
import { POST as recordingStop } from "@/app/api/stream/recordings/stop/route";
import { GET as searchAppointments } from "@/app/api/stream/channels/search-appointments/route";
import { POST as reopen } from "@/app/api/meetings/[meetingId]/reopen/route";
import { RecordingService } from "@/lib/stream/recording-service";
import { prepareRecordingRemovedNotice } from "@/lib/stream/recording-removal-notice";
import { readSlotForCaller } from "@/lib/meetings/call-provisioning";

const ID = "11111111-1111-4111-8111-111111111111";
const expert: MockCaller = {
  id: "u2",
  role: "CONSULTANT",
  expertProfileId: "cp1",
};

function postReq(path: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  resetRecording();
  mockAuthState.caller = expert;
  mockAuthState.sessionUser = expert;
});

it("recording info reads in one joined statement", async () => {
  await settled(
    recordingInfo(new NextRequest("http://localhost/x"), {
      params: Promise.resolve({ streamCallId: "call-1" }),
    }),
  );
  expect(
    expectJoinedCalls("meeting", "findUnique", (a) => "include" in a),
  ).toBeGreaterThan(0);
});

it("recording start reads in one joined statement", async () => {
  await settled(recordingStart(postReq("/x", { meetingId: ID })));
  expect(
    expectJoinedCalls("meeting", "findUnique", (a) => "include" in a),
  ).toBeGreaterThan(0);
});

it("recording stop reads in one joined statement", async () => {
  await settled(recordingStop(postReq("/x", { meetingId: ID })));
  expect(
    expectJoinedCalls("meeting", "findUnique", (a) => "include" in a),
  ).toBeGreaterThan(0);
});

it("channel search reads in joined statements", async () => {
  await settled(
    searchAppointments(
      new NextRequest(
        "http://localhost/api/stream/channels/search-appointments?q=deep",
      ),
    ),
  );
  expect(expectJoinedCalls("consultation", "findMany")).toBeGreaterThan(0);
  expect(expectJoinedCalls("mentorship", "findMany")).toBeGreaterThan(0);
  expect(expectJoinedCalls("webinar", "findMany")).toBeGreaterThan(0);
  expect(expectJoinedCalls("class", "findMany")).toBeGreaterThan(0);
});

it("reopen meeting lookups read in joined statements", async () => {
  await settled(
    reopen(postReq("/x", {}), {
      params: Promise.resolve({ meetingId: ID }),
    }),
  );
  expect(
    expectJoinedCalls("meeting", "findUnique", (a) => "select" in a),
  ).toBeGreaterThan(0);
});

it("getRecordingById reads in one joined statement", async () => {
  await settled(RecordingService.getRecordingById(ID));
  expect(expectJoinedCalls("recording", "findUnique")).toBeGreaterThan(0);
});

it("recording removal notice reads in one joined statement", async () => {
  await settled(
    prepareRecordingRemovedNotice({
      recordingId: ID,
      appointmentId: ID,
      recordingTitle: "Session",
      removedBy: "Support",
    }),
  );
  expect(expectJoinedCalls("appointment", "findUnique")).toBeGreaterThan(0);
});

it("readSlotForCaller reads in one joined statement", async () => {
  await settled(readSlotForCaller(ID));
  expect(
    expectJoinedCalls("appointmentOccurrence", "findUnique"),
  ).toBeGreaterThan(0);
});
