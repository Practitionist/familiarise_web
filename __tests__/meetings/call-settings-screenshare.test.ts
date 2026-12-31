/**
 * What a room may share and record. A settings block sent in `settings_override` replaces the call type's block, so a
 * block that omits a switch turns it off for that call.
 */
import { describe, expect, it } from "vitest";
import type { PlanScreenShare } from "@prisma/client";

import { withParentPlan } from "@/lib/booking/extra-sessions";
import {
  buildCallSettingsOverride,
  planScreenShareOf,
} from "@/lib/meetings/room-ready";
import { assertValidGetOrCreateCall } from "@/lib/stream/video-contracts";
import {
  DEFAULT_VIDEO_CONFIG,
  SCREEN_SHARE_TARGETS,
  type PlatformVideoConfig,
} from "@/lib/stream/video-quality";

const build = (
  appointmentType: string,
  screenShare: PlanScreenShare,
  config: PlatformVideoConfig = DEFAULT_VIDEO_CONFIG,
) =>
  buildCallSettingsOverride(
    appointmentType,
    3600,
    undefined,
    config,
    screenShare,
  );

const SOLD = ["CONSULTATION", "MENTORSHIP", "WEBINAR", "CLASS"];
const OFF = expect.objectContaining({
  enabled: false,
  access_request_enabled: false,
});

describe("screen share in a room's settings override", () => {
  it.each([
    ["P720", { width: 1280, height: 720, bitrate: 1_500_000 }],
    ["P1080", { width: 1920, height: 1080, bitrate: 3_000_000 }],
    ["P1440", { width: 2560, height: 1440, bitrate: 5_000_000 }],
  ] as const)(
    "sends a %s plan's screen at that size, with requests allowed",
    (choice, target_resolution) => {
      for (const type of SOLD) {
        expect(build(type, choice).screensharing).toEqual({
          enabled: true,
          access_request_enabled: true,
          target_resolution,
        });
      }
    },
  );

  it("stays inside Stream's 6 Mbps limit at every size", () => {
    for (const { bitrate } of Object.values(SCREEN_SHARE_TARGETS)) {
      expect(bitrate).toBeLessThanOrEqual(6_000_000);
    }
  });

  it.each(SOLD)("is off, requests too, for a NONE plan's %s", (type) => {
    const settings = build(type, "NONE");
    expect(settings.screensharing).toEqual(OFF);
    expect(settings.recording).toEqual({ mode: "available", quality: "720p" });
  });

  it("does not follow the staff camera setting", () => {
    const sharp = { ...DEFAULT_VIDEO_CONFIG, callTargetResolution: "1080p" };
    expect(
      build("CLASS", "P720", sharp as PlatformVideoConfig).screensharing,
    ).toMatchObject({ target_resolution: { height: 720 } });
  });
});

it.each(["NONE", "P720", "P1080", "P1440"] as const)(
  "a trial of a %s plan has a 480p camera, no screen sharing and no recording",
  (choice) => {
    const settings = build("TRIAL", choice, {
      callTargetResolution: "1080p",
      recordingQuality: "1080p",
    });
    expect(settings).toMatchObject({
      video: {
        enabled: true,
        target_resolution: { width: 640, height: 480, bitrate: 750_000 },
      },
      screensharing: OFF,
      recording: { mode: "disabled" },
    });
    expect(() =>
      assertValidGetOrCreateCall({
        data: { created_by_id: "system-video", settings_override: settings },
      }),
    ).not.toThrow();
  },
);

describe("planScreenShareOf", () => {
  const plan = { screenShare: "P1440" as const };

  it.each([
    [{ consultation: { consultationPlan: plan } }],
    [{ mentorship: { mentorshipPlan: plan } }],
    [{ webinar: { webinarPlan: plan } }],
    [{ class: { classPlan: plan } }],
  ])("reads the choice of %j", (booking) => {
    expect(planScreenShareOf(booking)).toBe("P1440");
  });

  it("gives an extra session its class's choice", () => {
    const extra = withParentPlan({
      class: null,
      mentorship: null,
      extraOf: {
        class: { classPlan: { screenShare: "NONE" as const } },
        mentorship: null,
      },
    });
    expect(planScreenShareOf(extra)).toBe("NONE");
  });

  it("is 720p where there is no plan", () => {
    expect(planScreenShareOf(null)).toBe("P720");
    expect(planScreenShareOf({})).toBe("P720");
  });
});
