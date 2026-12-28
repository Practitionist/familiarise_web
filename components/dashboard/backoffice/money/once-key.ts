"use client";

import { useState } from "react";

import { OpsDoorError } from "./ops-door";

/** A try whose outcome isn't known: its key, and the values it was sent with. */
interface OpenTry<Values> {
  key: string;
  values: Values;
}

/** The open tries of one door by what they change; made once per door, so an open one outlives its dialog. */
export type OpenTries<Values> = Map<string, OpenTry<Values>>;

export const OPEN_TRY_NOTE =
  "We can’t tell if this went through, so finish it first. Pressing it again won’t do it twice.";

/**
 * Does one confirmed change once. A try that may have landed stays open: every next press sends the same values under
 * the same key, also after the dialog was closed, until the door answers for that key. That is a success, or a code in
 * `settles`, which the door gives only after it has looked for the key. Any other refusal says nothing about the first try.
 */
export function useOnce<Values>(
  tries: OpenTries<Values>,
  target: string,
  settles: readonly string[],
) {
  const [open, setOpen] = useState(() => tries.get(target) ?? null);
  const send = async (
    values: Values,
    request: (values: Values, key: string) => Promise<unknown>,
  ): Promise<void> => {
    // Random v4, not newId(): an idempotency key.
    const sent = open ?? { key: crypto.randomUUID(), values };
    tries.set(target, sent);
    try {
      await request(sent.values, sent.key);
    } catch (error) {
      const refusal =
        error instanceof OpsDoorError && error.status < 500 ? error : null;
      if (!refusal || (open && !settles.includes(refusal.code))) {
        setOpen(sent);
        throw refusal ?? new Error("No clear answer came back.");
      }
      tries.delete(target);
      setOpen(null);
      throw refusal;
    }
    tries.delete(target);
    setOpen(null);
  };
  return { open: open?.values ?? null, send };
}
