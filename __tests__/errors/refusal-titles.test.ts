/**
 * @vitest-environment node
 */

/**
 * A refusal toast's title names the problem. No toast in UI code is titled
 * "Error" or "Not done", and a coded refusal reads its title from the one
 * code-keyed table in `lib/errors/mapping/payment-error-toast-map.ts`.
 */

import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import {
  codedRefusalToast,
  getErrorToast,
} from "@/lib/errors/mapping/payment-error-toast-map";
import { ErrorTypes } from "@/lib/errors/classification/payment-error-classification";
import {
  expertProposalRefusedMessage,
  expertRescheduleCapMessage,
} from "@/lib/booking/reschedule-caps";

const ROOT = process.cwd();
// Built from parts so this file is not itself a match.
const BARE_TITLE = new RegExp(
  `title:\\s*"(${["Err", "or"].join("")}|${["Not ", "done"].join("")})"`,
);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("refusal titles", () => {
  it("no toast under app/, components/, hooks/ or lib/ is titled Error or Not done", () => {
    const offenders = ["app", "components", "hooks", "lib"]
      .flatMap((dir) => sourceFiles(join(ROOT, dir)))
      .filter((file) => BARE_TITLE.test(readFileSync(file, "utf8")))
      .map((file) => relative(ROOT, file));
    expect(offenders).toEqual([]);
  });

  it("the payment toast titles are sentence case with no trailing !", () => {
    expect(getErrorToast(ErrorTypes.ROOM_UNCONFIRMED).title).toBe(
      "Some sessions may not get a time",
    );
    expect(getErrorToast(ErrorTypes.MENTORSHIP_ALREADY_ACTIVE).title).toBe(
      "You already have this plan",
    );
    expect(getErrorToast(ErrorTypes.EVENT_FULL).title).toBe(
      "This session is full",
    );
    expect(
      getErrorToast(ErrorTypes.DUPLICATE_REGISTRATION).description,
    ).not.toMatch(/!/);
  });

  it("a coded refusal takes its title from the table and keeps the server's sentence", () => {
    expect(
      codedRefusalToast(
        "EXPERT_RESCHEDULE_CAP",
        "You've already moved this session 2 times.",
        "Couldn't request a reschedule",
      ),
    ).toEqual({
      title: "No moves left for this session",
      description: "You've already moved this session 2 times.",
    });
  });

  it("an unlisted code keeps the caller's title", () => {
    expect(
      codedRefusalToast(
        "SOMETHING_ELSE",
        "The server's sentence.",
        "Couldn't request a reschedule",
      ),
    ).toEqual({
      title: "Couldn't request a reschedule",
      description: "The server's sentence.",
    });
  });

  it("EXPERT_RESCHEDULE_CAP says the recommended cancel is recorded on the reliability record", () => {
    expect(expertRescheduleCapMessage("booking")).toBe(
      "You've already moved this session 2 times. If the time no longer works, cancel it: the client is refunded for every session not yet held. Cancelling a confirmed booking, free or paid, is recorded on your reliability record. Only you and our team see it.",
    );
    expect(expertRescheduleCapMessage("plan")).toBe(
      `You've already moved this session 2 times. If its time no longer works, use "I can't make this session" on it: the session goes back to the learner's plan.`,
    );
    expect(expertRescheduleCapMessage("trial")).toMatch(
      /^You've already moved this trial once\. .*the learner gets a full refund\. .*reliability record/,
    );
  });

  it("an expert's proposal a rule refused names that rule, not the client", () => {
    const message = expertProposalRefusedMessage(
      "Every session this plan includes already has a time.",
    );
    expect(message).toBe(
      "Every session this plan includes already has a time. Nothing was sent to your client, and the booking keeps its original time. Pick another time.",
    );
    expect(message).not.toMatch(/couldn't accept/);
  });
});
