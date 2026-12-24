/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetSession = vi.hoisted(() => vi.fn());
const mockConsultantProfileFindUnique = vi.hoisted(() => vi.fn());
const mockRequireApiAuth = vi.hoisted(() => vi.fn());
const mockRecordingCount = vi.hoisted(() => vi.fn());
const mockRecordingFindMany = vi.hoisted(() => vi.fn());
const mockConsulteeProfileFindUnique = vi.hoisted(() => vi.fn());
const mockConsultationFindMany = vi.hoisted(() => vi.fn());
const mockSubscriptionFindMany = vi.hoisted(() => vi.fn());
const mockWebinarFindMany = vi.hoisted(() => vi.fn());
const mockClassFindMany = vi.hoisted(() => vi.fn());
const mockTrialFindMany = vi.hoisted(() => vi.fn());
const mockGetBestRecordingUrl = vi.hoisted(() => vi.fn());
const mockRecordingFindUnique = vi.hoisted(() => vi.fn());
const mockAuditOperatorRecordingAccess = vi.hoisted(() => vi.fn());

vi.mock("../../lib/auth-client", () => ({
  __esModule: true,
  useSession: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireApiAuth: (...args: unknown[]) => mockRequireApiAuth(...args),
  forbiddenResponse: (msg: string) =>
    new Response(JSON.stringify({ error: msg }), { status: 403 }),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: { findUnique: async () => ({ country: "IN" }) },
    expertProfile: {
      findUnique: (...args: unknown[]) =>
        mockConsultantProfileFindUnique(...args),
    },
    recording: {
      count: (...args: unknown[]) => mockRecordingCount(...args),
      findMany: (...args: unknown[]) => mockRecordingFindMany(...args),
      findUnique: (...args: unknown[]) => mockRecordingFindUnique(...args),
    },
    learnerProfile: {
      findUnique: (...args: unknown[]) =>
        mockConsulteeProfileFindUnique(...args),
    },
    consultation: {
      findMany: (...args: unknown[]) => mockConsultationFindMany(...args),
    },
    mentorship: {
      findMany: (...args: unknown[]) => mockSubscriptionFindMany(...args),
    },
    webinar: {
      findMany: (...args: unknown[]) => mockWebinarFindMany(...args),
    },
    class: {
      findMany: (...args: unknown[]) => mockClassFindMany(...args),
    },
    trial: {
      findMany: (...args: unknown[]) => mockTrialFindMany(...args),
    },
  },
}));

vi.mock("../../lib/stream/recording-storage", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/stream/recording-storage")
  >("../../lib/stream/recording-storage");
  return {
    __esModule: true,
    ...actual,
    getBestRecordingUrl: (...args: unknown[]) =>
      mockGetBestRecordingUrl(...args),
  };
});

vi.mock("../../lib/stream/recording-operator-access", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/stream/recording-operator-access")
  >("../../lib/stream/recording-operator-access");
  return {
    __esModule: true,
    ...actual,
    auditOperatorRecordingAccess: (...args: unknown[]) =>
      mockAuditOperatorRecordingAccess(...args),
  };
});

vi.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: (...args: unknown[]) => mockGetSession(...args),
}));

import { chatAffordancesForVm } from "@/components/appointments/consultee/ConsulteeAppointmentsAdapter";
import { resolveActivePlaybackUrl } from "@/components/recordings/RecordingPlayerModal";
import { buildCaptionTrackDataUri } from "@/components/recordings/caption-track";
import type { AppointmentVM } from "@/lib/appointments/view-model";

describe("Recordings Library & Contextual Appointment Chat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetBestRecordingUrl.mockReturnValue(
      "https://signed.example.com/rec.mp4",
    );
    mockAuditOperatorRecordingAccess.mockResolvedValue(undefined);
  });

  describe("Player race guard & Contextual Appointment Chat", () => {
    it("ignores a stale presigned URL response for recording A after switching to recording B", () => {
      const recordingB = { id: "rec-B", playbackUrl: null };
      const lateResponseFromA = {
        recordingId: "rec-A",
        url: "https://signed.example.com/rec-A.mp4",
      };
      expect(
        resolveActivePlaybackUrl(recordingB, lateResponseFromA),
      ).toBeNull();

      const matchingResponseForB = {
        recordingId: "rec-B",
        url: "https://signed.example.com/rec-B.mp4",
      };
      expect(resolveActivePlaybackUrl(recordingB, matchingResponseForB)).toBe(
        "https://signed.example.com/rec-B.mp4",
      );
    });

    it("builds contextual DM and Event Chat affordances across DM_ELIGIBLE_STATUSES and OPENABLE_EVENT_STATUSES while requiring counterpartyUserId and excluding trials", () => {
      const baseConsultationVm = {
        id: "vm-1",
        appointmentId: "apt-1",
        kind: "CONSULTATION",
        status: "APPROVED",
        raw: {
          appointment: {
            consultation: {
              requestedBy: { user: { id: "u-consultee-1" } },
              consultationPlan: {
                expertProfile: { user: { id: "u-consultant-1" } },
              },
            },
          },
        },
      } as unknown as AppointmentVM;

      // APPROVED is in DM_ELIGIBLE_STATUSES for both consultee and consultant
      const consulteeDmItems = chatAffordancesForVm({
        vm: baseConsultationVm,
        messagesBasePath: "/dashboard/consultee/ce-1/messages",
        role: "consultee",
        push: vi.fn(),
      });
      expect(consulteeDmItems).toEqual([
        expect.objectContaining({
          key: "message",
          label: "Message Consultant",
          href: "/dashboard/consultee/ce-1/messages?contextAppointmentId=apt-1&counterpartyUserId=u-consultant-1",
        }),
      ]);

      const consultantDmItems = chatAffordancesForVm({
        vm: baseConsultationVm,
        messagesBasePath: "/dashboard/consultant/cp-1/messages",
        role: "consultant",
        push: vi.fn(),
      });
      expect(consultantDmItems).toEqual([
        expect.objectContaining({
          key: "message",
          label: "Message Consultee",
          href: "/dashboard/consultant/cp-1/messages?contextAppointmentId=apt-1&counterpartyUserId=u-consultee-1",
        }),
      ]);

      // Missing counterpartyUserId omits the DM link instead of emitting a broken link
      const missingCounterpartyVm = {
        ...baseConsultationVm,
        raw: { appointment: {} },
      } as unknown as AppointmentVM;
      expect(
        chatAffordancesForVm({
          vm: missingCounterpartyVm,
          messagesBasePath: "/dashboard/consultee/ce-1/messages",
          role: "consultee",
          push: vi.fn(),
        }),
      ).toEqual([]);

      // Group webinar in SCHEDULED status offers Webinar chat + Message Consultant when host userId is resolved
      const webinarVm = {
        id: "vm-web-1",
        appointmentId: "apt-web-1",
        kind: "WEBINAR",
        status: "SCHEDULED",
        raw: {
          appointment: {
            webinarId: "web-1",
            webinar: {
              id: "web-1",
              webinarPlan: {
                expertProfile: { user: { id: "u-host-1" } },
              },
            },
          },
        },
      } as unknown as AppointmentVM;
      const webinarItems = chatAffordancesForVm({
        vm: webinarVm,
        messagesBasePath: "/dashboard/consultee/ce-1/messages",
        role: "consultee",
        push: vi.fn(),
      });
      expect(webinarItems.map((i) => i.label)).toEqual([
        "Webinar chat",
        "Message Consultant",
      ]);

      // Trial bookings never emit direct chat or event chat items
      const trialVm = {
        ...baseConsultationVm,
        kind: "TRIAL",
        status: "SCHEDULED",
      } as unknown as AppointmentVM;
      expect(
        chatAffordancesForVm({
          vm: trialVm,
          messagesBasePath: "/dashboard/consultee/ce-1/messages",
          role: "consultee",
          push: vi.fn(),
        }),
      ).toEqual([]);
    });

    it("builds WebVTT caption tracks", () => {
      const vttUri = buildCaptionTrackDataUri("Key takeaways from the webinar");
      expect(vttUri.startsWith("data:text/vtt;charset=utf-8,")).toBe(true);
      expect(
        decodeURIComponent(vttUri.replace("data:text/vtt;charset=utf-8,", "")),
      ).toContain("Key takeaways from the webinar");
    });
  });
});
