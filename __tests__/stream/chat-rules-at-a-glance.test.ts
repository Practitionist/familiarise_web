/**
 * @vitest-environment node
 *
 * The chat table of `docs/stream/00-overview/03-rules-at-a-glance.md` is what a
 * reader trusts for the numbers, so every number shown there is built here from
 * the constant that enforces it.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import { CHAT_DIGEST_WINDOW_MS } from "@/lib/stream/chat/unread-digest";
import {
  CHAT_HISTORY_RETENTION_DAYS,
  CHAT_OPEN_DAYS,
  EVENT_SLOW_MODE,
} from "@/lib/stream/chat-channel/rules";
import {
  TARGET_CHAT_MESSAGE_WINDOWS,
  TARGET_CHAT_REMINDERS,
} from "@/lib/stream/control-plane-contract";
import { CHAT_READ_TTL_MS } from "@/lib/support/chat-access";
import { SUPPORT_CHAT_INTERVENTION_HOURS } from "@/schemas/support-chat";

const MINUTE = 60_000;
const [first, second, last] = SUPPORT_CHAT_INTERVENTION_HOURS;

/** The Number cell of every chat row that shows a digit. */
const NUMBERS: Record<string, string> = {
  T4: `${CHAT_OPEN_DAYS.singleSession} days`,
  T5: `${CHAT_OPEN_DAYS.mentorship} days`,
  // A group seat's direct chat takes the mentorship window.
  T6: `${CHAT_OPEN_DAYS.mentorship} days`,
  T7: `${CHAT_OPEN_DAYS.event} days`,
  T9: `${CHAT_HISTORY_RETENTION_DAYS} days, and never while a message is newer than that`,
  T11: `${TARGET_CHAT_REMINDERS.remindersIntervalSeconds / 60} minutes`,
  T12: `At most one each in ${CHAT_DIGEST_WINDOW_MS / MINUTE} minutes`,
  T14: `${TARGET_CHAT_MESSAGE_WINDOWS.message_edit_window / 60} minutes`,
  T16: `${EVENT_SLOW_MODE.seconds} seconds between messages, if it starts with ${EVENT_SLOW_MODE.fromMembers} people`,
  T19: `Only through an open support case, for ${CHAT_READ_TTL_MS / (60 * MINUTE)} hours`,
  T20: `${first}, ${second} or ${last} hours`,
};

const page = readFileSync(
  path.join(process.cwd(), "docs/stream/00-overview/03-rules-at-a-glance.md"),
  "utf8",
);
const rows = page
  .split("\n")
  .map((line) => line.split("|").map((cell) => cell.trim()))
  .filter(([, id]) => /^T\d+$/.test(id ?? ""));

describe("chat rules at a glance", () => {
  it("shows the numbers the code uses", () => {
    const onPage = Object.fromEntries(
      rows
        .map(([, id, , number]) => [id, number])
        .filter(([, number]) => /\d/.test(number)),
    );
    expect(onPage).toEqual(NUMBERS);
  });

  it("gives an edit and a delete the same time, as the page says", () => {
    expect(TARGET_CHAT_MESSAGE_WINDOWS.message_delete_window).toBe(
      TARGET_CHAT_MESSAGE_WINDOWS.message_edit_window,
    );
  });

  it("numbers its rows without a gap", () => {
    expect(rows.map(([, id]) => id)).toEqual(
      rows.map((_row, i) => `T${i + 1}`),
    );
  });
});
