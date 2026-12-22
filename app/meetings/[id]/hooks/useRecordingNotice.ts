"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

import {
  consentAnswerSchema,
  recordingNoticeSchema,
  type ConsentDecision,
  type RecordingNotice,
} from "@/lib/stream/recording-consent-contract";

export type ConsentResult =
  { ok: true; recordingStopped: boolean } | { ok: false; error: string };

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
  const url = callId
    ? `/api/meetings/${encodeURIComponent(callId)}/recording-consent`
    : null;

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error("The recording notice did not load");
        const notice = recordingNoticeSchema.parse(await res.json());
        if (!cancelled) setState({ status: "ready", notice });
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
      setSaving(true);
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision }),
        });
        const body: unknown = await res.json().catch(() => null);
        if (!res.ok) {
          const parsed = errorSchema.safeParse(body);
          return {
            ok: false,
            error: parsed.success ? parsed.data.error : FALLBACK_ERROR,
          };
        }
        const { recordingStopped, ...notice } = consentAnswerSchema.parse(body);
        setState({ status: "ready", notice });
        return { ok: true, recordingStopped };
      } catch {
        return { ok: false, error: FALLBACK_ERROR };
      } finally {
        inFlight.current = false;
        setSaving(false);
      }
    },
    [url],
  );

  return { ...state, saving, decide, reload };
}
