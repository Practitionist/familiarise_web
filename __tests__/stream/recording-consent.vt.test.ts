/**
 * @vitest-environment node
 *
 * The consent rule shared by a live start and an upload. Who must say yes, and what each
 * route does with the answer, is proven on real rows in
 * `__tests__/db/stream/recording-consent.db.vt.test.ts`.
 */
import { expect, it } from "vitest";
import {
  consentRefusal,
  RECORDING_NOTICE_VERSION,
} from "../../lib/stream/recording-consent";

const answer = (
  userId: string,
  decision: "GRANTED" | "DECLINED",
  noticeVersion = RECORDING_NOTICE_VERSION,
) => ({ userId, decision, noticeVersion });
const missing = (waiting: number) => ({
  code: "RECORDING_CONSENT_MISSING",
  waiting,
});

it.each([
  ["no answer", [], ["a"], missing(1)],
  ["nobody seated", [], [], missing(1)],
  ["an older yes", [answer("a", "GRANTED", 1)], ["a"], missing(1)],
  ["one yes of two", [answer("a", "GRANTED")], ["a", "b"], missing(1)],
  ["every yes", [answer("a", "GRANTED")], ["a"], null],
  [
    "a no, whatever the notice it answered",
    [answer("a", "GRANTED"), answer("b", "DECLINED", 1)],
    ["a"],
    { code: "RECORDING_DECLINED", waiting: 0 },
  ],
])("a 1:1 with %s", (_label, answers, learners, refusal) => {
  expect(
    consentRefusal("ONE_TO_ONE", answers, { learners, speakers: [] }),
  ).toEqual(refusal);
});

it.each([
  ["a speaker without an answer", [], ["s"], missing(1)],
  ["a speaker's no", [answer("s", "DECLINED")], ["s"], missing(1)],
  ["a viewer's no", [answer("v", "DECLINED")], [], null],
  ["every speaker's yes", [answer("s", "GRANTED")], ["s"], null],
])("a group with %s", (_label, answers, speakers, refusal) => {
  expect(consentRefusal("GROUP", answers, { learners: [], speakers })).toEqual(
    refusal,
  );
});

it("a second host's no in a 1:1 is not the learner's: it reads as missing, and only while that host counts", () => {
  const answers = [answer("learner", "GRANTED"), answer("host", "DECLINED")];
  const parties = { learners: ["learner"], hosts: new Set(["host"]) };
  expect(
    consentRefusal("ONE_TO_ONE", answers, { ...parties, speakers: ["host"] }),
  ).toEqual(missing(1));
  expect(
    consentRefusal("ONE_TO_ONE", answers, { ...parties, speakers: [] }),
  ).toBeNull();
});
