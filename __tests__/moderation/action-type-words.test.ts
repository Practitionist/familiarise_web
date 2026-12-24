/**
 * A moderation action reads in words wherever a report lists it. Every stored action type has its
 * own words: a value the map did not know used to read "Moderation action", which is how the three
 * reversals of an appeal (a review, a reply or a rating put back) were shown.
 */

import { describe, expect, it } from "vitest";
import { ModerationActionType } from "@prisma/client";

import {
  describeChatGap,
  humaniseActionType,
} from "@/components/dashboard/backoffice/moderation/report-display";

const FALLBACK = "Moderation action";

describe("a moderation action's words", () => {
  it.each(Object.values(ModerationActionType))(
    "%s has its own words",
    (actionType) => {
      const words = humaniseActionType(actionType);
      expect(words).not.toBe(FALLBACK);
      expect(words).not.toMatch(/_/);
    },
  );

  it("names the reversals an appeal makes", () => {
    expect(humaniseActionType("REVIEW_RESTORED")).toBe("Review restored");
    expect(humaniseActionType("REVIEW_REPLY_RESTORED")).toBe(
      "Review reply restored",
    );
    expect(humaniseActionType("RATING_REINSTATED")).toBe(
      "Rating counted again",
    );
  });

  it("falls back for a value that is not an action type", () => {
    expect(humaniseActionType("SOMETHING_NEW")).toBe(FALLBACK);
    expect(humaniseActionType("toString")).toBe(FALLBACK);
  });

  it("says what a chat failure left true only for the actions that reach chat", () => {
    expect(describeChatGap("USER_BANNED")).toMatch(/ban did not reach chat/);
    expect(describeChatGap("NO_ACTION")).toBe(
      "the chat side of this action did not apply",
    );
    expect(describeChatGap("constructor")).toBe(
      "the chat side of this action did not apply",
    );
  });
});
