import { z } from "zod";

/** What `/api/meetings/[meetingId]/recording-consent` takes and answers. Client-safe. */

export const consentDecisionSchema = z.enum(["GRANTED", "DECLINED"]);
export type ConsentDecision = z.infer<typeof consentDecisionSchema>;

export const consentRequestSchema = z.object({
  decision: consentDecisionSchema,
});

export const consentRegimeSchema = z.enum(["ONE_TO_ONE", "GROUP"]);
export type ConsentRegime = z.infer<typeof consentRegimeSchema>;

export const recordingNoticeSchema = z.object({
  /** False when the plan has recording off, or for a host nobody else can record. */
  required: z.boolean(),
  regime: consentRegimeSchema,
  /** Whose choice this is: a 1:1 learner, one of two hosts of a 1:1, someone who will be heard in a group, or someone who watches. */
  audience: z.enum(["LEARNER", "HOST", "SPEAKER", "VIEWER"]),
  noticeVersion: z.number(),
  /** The caller's answer to the current notice, null when they have not given one. */
  decision: consentDecisionSchema.nullable(),
  /** False after a learner's no in a recorded 1:1: a later yes would bring back the recording that no discards. */
  canChange: z.boolean(),
});
export type RecordingNotice = z.infer<typeof recordingNoticeSchema>;
export type ConsentAudience = RecordingNotice["audience"];

export const consentAnswerSchema = recordingNoticeSchema.extend({
  recordingStopped: z.boolean(),
});

/** The stage route's code when the person has not allowed recording. */
export const RECORDING_CONSENT_REQUIRED = "RECORDING_CONSENT_REQUIRED";
