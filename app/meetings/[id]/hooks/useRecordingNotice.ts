"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

import {
  consentAnswerSchema,
  recordingNoticeSchema,
  staleNoticeSchema,
  type ConsentDecision,
  type RecordingNotice,
} from "@/lib/stream/recording-consent-contract";

export type ConsentResult =
  | { ok: true; recordingStopped: boolean; stopPending: boolean }
  | { ok: false; error: string };

export interface RecordingChoice {
  status: "loading" | "ready" | "failed";
  /** What this person is asked, null until it is read. */
  notice: RecordingNotice | null;
  saving: boolean;
  /** Saves an answer; resolves null while another one is being saved. */
  decide: (decision: ConsentDecision) => Promise<ConsentResult | null>;
  reload: () => void;
}

const errorSchema = z.object({ error: z.string() });
/** How often a no asks again while Stream has not confirmed it. */
export const STOP_RETRY_MS = 10_000;
const FALLBACK_ERROR = "Could not save your choice. Please try again.";

/** This person's recording notice and answer for a room; nothing is read without a call id. */
export function useRecordingNotice(
  callId: string | undefined,
): RecordingChoice {
  const [state, setState] = useState<
    Pick<RecordingChoice, "status" | "notice">
  >({ status: "loading", notice: null });
  const [reads, setReads] = useState(0);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  /** Moves when an answer is sent and when it lands, so a read that overlaps one never replaces it. */
  const answers = useRef(0);
  const noticeVersion = state.notice?.noticeVersion;
  const url = callId
    ? `/api/meetings/${encodeURIComponent(callId)}/recording-consent`
    : null;

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    const readAt = answers.current;
    const isOld = () => cancelled || answers.current !== readAt;
    void (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error("The recording notice did not load");
        const notice = recordingNoticeSchema.parse(await res.json());
        if (!isOld()) setState({ status: "ready", notice });
      } catch {
        // A notice already on screen outlives a failed re-read.
        if (!cancelled) {
          setState((prev) =>
            prev.notice ? prev : { status: "failed", notice: null },
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [url, reads]);

  const reload = useCallback(() => setReads((n) => n + 1), []);

  const decide = useCallback(
    async (decision: ConsentDecision): Promise<ConsentResult | null> => {
      if (!url || inFlight.current) return null;
      inFlight.current = true;
      answers.current++;
      setSaving(true);
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision, noticeVersion }),
        });
        const body: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          const stale = staleNoticeSchema.safeParse(body);
          if (stale.success) {
            setState({ status: "ready", notice: stale.data.notice });
          }
          if (res.status >= 500) reload();
          const parsed = errorSchema.safeParse(body);
          return {
            ok: false,
            error: parsed.success ? parsed.data.error : FALLBACK_ERROR,
          };
        }
        const { recordingStopped, ...notice } = consentAnswerSchema.parse(body);
        setState({ status: "ready", notice });
        return { ok: true, recordingStopped, stopPending: notice.stopPending };
      } catch {
        // The answer may be saved although the reply was lost, so the page reads what holds.
        reload();
        return { ok: false, error: FALLBACK_ERROR };
      } finally {
        answers.current++;
        inFlight.current = false;
        setSaving(false);
      }
    },
    [url, noticeVersion, reload],
  );

  // Until Stream confirms a no, the page keeps asking, as long as it is open.
  const { notice } = state;
  useEffect(() => {
    if (!notice?.stopPending || saving) return;
    const timer = setTimeout(() => void decide("DECLINED"), STOP_RETRY_MS);
    return () => clearTimeout(timer);
  }, [notice, saving, decide]);

  return { ...state, saving, decide, reload };
}
