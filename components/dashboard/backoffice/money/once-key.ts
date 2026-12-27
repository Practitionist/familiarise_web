"use client";

import { useState } from "react";

import { OpsDoorError } from "./ops-door";

/**
 * One key for one confirmed action, so trying again never does it twice: it is kept while the last try may still have
 * landed, and a refusal starts a new one. `usedCode` is the door's answer when an earlier try, sent with other values,
 * did go through; `usedCopy` says so.
 */
export function useOnceKey(answers: { usedCode: string; usedCopy: string }) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  return async <T>(send: (key: string) => Promise<T>): Promise<T> => {
    // Random v4, not newId(): an idempotency key.
    const key = openKey ?? crypto.randomUUID();
    try {
      const answer = await send(key);
      setOpenKey(null);
      return answer;
    } catch (error) {
      if (error instanceof OpsDoorError && error.status < 500) {
        setOpenKey(null);
        throw error.code === answers.usedCode
          ? new Error(answers.usedCopy)
          : error;
      }
      setOpenKey(key);
      throw new Error(
        "We can’t tell if that went through. Press it again: it won’t happen twice.",
      );
    }
  };
}
