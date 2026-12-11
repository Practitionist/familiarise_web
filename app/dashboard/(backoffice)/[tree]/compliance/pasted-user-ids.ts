import { searchUserId } from "@/schemas/common/id";

export interface PastedUserIds {
  /** Each user id once, in its stored form, in the order pasted. */
  valid: string[];
  /** Each entry that is not a user id, once, as it was typed. */
  invalid: string[];
}

/** Reads pasted text as user ids: one per line, or separated by commas or spaces. */
export function readPastedUserIds(text: string): PastedUserIds {
  const valid = new Set<string>();
  const invalid = new Set<string>();
  for (const entry of text.split(/[\s,]+/)) {
    if (!entry) continue;
    const id = searchUserId(entry);
    if (id) valid.add(id);
    else invalid.add(entry);
  }
  return { valid: [...valid], invalid: [...invalid] };
}
