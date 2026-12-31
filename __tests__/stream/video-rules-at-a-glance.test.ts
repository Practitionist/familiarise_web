// @vitest-environment node
/** Every video, recording and Stream price number on docs/stream/00-overview/03-rules-at-a-glance.md is the code's. */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  EXPERT_JOIN_WINDOW_MS,
  LEARNER_JOIN_WINDOW_MS,
  REJOIN_GRACE_MS,
} from "@/lib/appointments/occurrences";
import { MAX_GROUP_SESSION_PARTICIPANTS } from "@/lib/events/capacity";
import { OPEN_ROOM_MAX_SEATS } from "@/lib/meetings/class-voice";
import {
  CALL_DURATION_GRACE_MS,
  MAX_CALL_DURATION_MS,
  MAX_MEETING_EXTENSIONS,
  MEETING_EXTENSION_SECONDS,
  MIN_CALL_DURATION_MS,
} from "@/lib/meetings/duration-cap";
import {
  GROUP_CALL_HEADROOM,
  PAIR_CALL_MAX_PARTICIPANTS,
  TRIAL_CALL_RESOLUTION,
} from "@/lib/meetings/room-ready";
import {
  ATTENDANCE_SETTLE_DELAY_MS,
  ATTENDANCE_SETTLE_WAIT_MS,
} from "@/lib/meetings/settle-attendance";
import {
  MAX_STAGE_ANSWER_LENGTH,
  MAX_STAGE_CHAT_LENGTH,
  MAX_STAGE_QUESTION_LENGTH,
  STAGE_QUESTION_TTL_MS,
} from "@/lib/meetings/stage-qa";
import { UPLOAD_MAX_BYTES } from "@/lib/storage/multipart-contract";
import { DISCONNECTION_TIMEOUT_SECONDS } from "@/lib/stream/connection-state";
import { TARGET_INACTIVITY_TIMEOUT_SECONDS } from "@/lib/stream/control-plane-contract";
import { PAIR_INCOMING_VIDEO } from "@/lib/stream/incoming-video";
import { RECORDING_USD, receivedVideoUsd } from "@/lib/stream/list-prices";
import { RECORDING_EXPIRY_NOTICE_DAYS } from "@/lib/stream/recording-expiry-notice";
import { MIN_ORG_RETENTION_DAYS } from "@/lib/stream/recording-retention";
import { RECORDING_RETENTION_SCHEDULE } from "@/lib/stream/recording-retention-schedule";
import { MAX_TRANSFER_ATTEMPTS } from "@/lib/stream/recording-transfer-service";
import { MAX_UPLOADED_RECORDINGS_PER_SESSION } from "@/lib/stream/recording-upload";
import {
  RECORDING_OVERDUE_MS,
  streamCopyExpiresAt,
} from "@/lib/stream/recording-utils";
import { MAX_INTERVAL_MINUTES } from "@/lib/stream/usage-estimator";
import {
  CALL_RESOLUTIONS,
  DEFAULT_SCREEN_SHARE,
  DEFAULT_VIDEO_CONFIG,
  RECORDING_QUALITIES,
  SCREEN_SHARE_TARGETS,
  TARGET_RESOLUTIONS,
  type CallResolution,
} from "@/lib/stream/video-quality";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const spoken = (ms: number) => {
  const [count, unit] =
    ms % HOUR === 0 ? [ms / HOUR, "hour"] : [ms / MINUTE, "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
};
const either = (items: readonly string[]) =>
  `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;
const usd = (price: number) =>
  `$${Number.isInteger(price) ? price : price.toFixed(2)}`;
const height = (screen: keyof typeof SCREEN_SHARE_TARGETS) =>
  `${SCREEN_SHARE_TARGETS[screen].height}p`;

const camera = (resolution: CallResolution) =>
  usd(receivedVideoUsd(TARGET_RESOLUTIONS[resolution]));
/** A shared screen's price, the same beside a 480p and a 720p camera or the row is wrong. */
const shared = (screen: keyof typeof SCREEN_SHARE_TARGETS) =>
  [
    ...new Set(
      (["480p", "720p"] as const).map((beside) =>
        usd(
          receivedVideoUsd(
            SCREEN_SHARE_TARGETS[screen],
            TARGET_RESOLUTIONS[beside],
          ),
        ),
      ),
    ),
  ].join(" or ");

const once = MAX_MEETING_EXTENSIONS === 1 ? "once" : "more than once";
const ended = new Date("2027-01-01T00:00:00.000Z");
const streamCopyDays =
  (streamCopyExpiresAt(ended).getTime() - ended.getTime()) / DAY;

/** The Number cell of every row that shows a digit. */
const NUMBERS: Record<string, string> = {
  V1: spoken(LEARNER_JOIN_WINDOW_MS),
  V2: `For ${spoken(REJOIN_GRACE_MS)}, or while someone is still in it`,
  V5: `${spoken(MEETING_EXTENSION_SECONDS * 1000)}, ${once}`,
  V6: `The booked length plus ${spoken(EXPERT_JOIN_WINDOW_MS + CALL_DURATION_GRACE_MS)}; at least ${spoken(MIN_CALL_DURATION_MS)}, at most ${spoken(MAX_CALL_DURATION_MS)}`,
  V7: spoken(TARGET_INACTIVITY_TIMEOUT_SECONDS * 1000),
  V8: `${DISCONNECTION_TIMEOUT_SECONDS} seconds`,
  V9: `Until ${spoken(REJOIN_GRACE_MS)} after the end`,
  V10: `${PAIR_CALL_MAX_PARTICIPANTS}`,
  V11: `Its seats, up to ${MAX_GROUP_SESSION_PARTICIPANTS}, plus ${GROUP_CALL_HEADROOM}; hosts are not counted`,
  V14: `${OPEN_ROOM_MAX_SEATS} seats; a host may lock or open the room`,
  V15: `${MAX_STAGE_QUESTION_LENGTH}, ${MAX_STAGE_CHAT_LENGTH.toLocaleString("en-IN")} and ${MAX_STAGE_ANSWER_LENGTH} characters`,
  V16: spoken(STAGE_QUESTION_TTL_MS),
  V17: `${spoken(ATTENDANCE_SETTLE_DELAY_MS)}; given up ${spoken(ATTENDANCE_SETTLE_WAIT_MS)} after the booked end`,
  V18: `${either(CALL_RESOLUTIONS)}; ${DEFAULT_VIDEO_CONFIG.callTargetResolution} unless changed`,
  V19: `${PAIR_INCOMING_VIDEO}, until they pick another`,
  V21: `None, ${either([height("P720"), height("P1080"), height("P1440")])}; ${height(DEFAULT_SCREEN_SHARE)} unless changed`,
  V24: `${TRIAL_CALL_RESOLUTION} camera; no screen sharing, recording or chat`,
  R7: `${either(RECORDING_QUALITIES)}; ${DEFAULT_VIDEO_CONFIG.recordingQuality} unless changed`,
  R8: `${streamCopyDays} days`,
  R9: `${MAX_TRANSFER_ATTEMPTS}`,
  R10: `${RECORDING_RETENTION_SCHEDULE.oneToOneDays} days after the session`,
  R11: `${RECORDING_RETENTION_SCHEDULE.mentorshipDays} days after the plan ends`,
  R12: `${RECORDING_RETENTION_SCHEDULE.groupDays} days after the webinar or the last class session`,
  R13: `After ${MIN_ORG_RETENTION_DAYS} days or more`,
  R14: `${RECORDING_EXPIRY_NOTICE_DAYS} days`,
  R15: spoken(RECORDING_OVERDUE_MS),
  R18: `${MAX_UPLOADED_RECORDINGS_PER_SESSION} for each session, MP4, up to ${UPLOAD_MAX_BYTES / 1024 ** 3} GB each`,
  S2: camera("480p"),
  S3: camera("720p"),
  S4: camera("1080p"),
  S5: shared("P720"),
  S6: shared("P1080"),
  S7: shared("P1440"),
  S8: `${usd(RECORDING_USD["720p"])} at 720p, ${usd(RECORDING_USD["1080p"])} at 1080p`,
  S10: spoken(MAX_INTERVAL_MINUTES * MINUTE),
};

const page = readFileSync(
  path.join(process.cwd(), "docs/stream/00-overview/03-rules-at-a-glance.md"),
  "utf8",
);
const rows = page
  .split("\n")
  .map((line) => line.split("|").map((cell) => cell.trim()))
  .filter(([, id]) => /^[VRS]\d+$/.test(id ?? ""));

describe("video, recording and Stream price rules at a glance", () => {
  it("shows the numbers the code uses", () => {
    const onPage = Object.fromEntries(
      rows
        .map(([, id, , number]) => [id, number])
        .filter(([, number]) => /\d/.test(number)),
    );
    expect(onPage).toEqual(NUMBERS);
  });

  it("numbers each table's rules in order, with none missing", () => {
    for (const letter of ["V", "R", "S"]) {
      const ids = rows.map(([, id]) => id).filter((id) => id[0] === letter);
      expect(ids).toEqual(ids.map((_, i) => `${letter}${i + 1}`));
      expect(ids.length).toBeGreaterThan(0);
    }
  });
});
