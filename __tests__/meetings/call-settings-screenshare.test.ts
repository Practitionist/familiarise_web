/**
 * A settings block sent in `settings_override` replaces the call type's block, so a
 * block that omits a switch turns it off for that call.
 */
import { describe, expect, it } from "vitest";

import { buildCallSettingsOverride } from "@/lib/meetings/room-ready";
import { DEFAULT_VIDEO_CONFIG } from "@/lib/stream/video-quality";

describe("screen share in a room's settings override", () => {
  it.each(["CONSULTATION", "MENTORSHIP", "TRIAL", "WEBINAR", "CLASS"])(
    "stays on for %s, with requests allowed as on the call type",
    (appointmentType) => {
      expect(
        buildCallSettingsOverride(
          appointmentType,
          3600,
          undefined,
          DEFAULT_VIDEO_CONFIG,
        ).screensharing,
      ).toEqual({
        enabled: true,
        access_request_enabled: true,
        target_resolution: { width: 1920, height: 1080, bitrate: 3_000_000 },
      });
    },
  );
});
