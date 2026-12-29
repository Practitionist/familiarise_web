import { z } from "zod";

// Keys carry the operator's id: a shared browser never shows one person another's unsent text.
const draftKey = (viewerId: string, caseKey: string) =>
  `support-reply-draft:${viewerId}:${caseKey}`;
const noteKey = (viewerId: string, caseKey: string) =>
  `support-note-draft:${viewerId}:${caseKey}`;
const turnKey = (viewerId: string, caseId: string) =>
  `support-reply-turn:${viewerId}:${caseId}`;

const turnSchema = z.object({ message: z.string(), clientTurnId: z.string() });

function read(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function write(key: string, value: string) {
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    // Private mode or a full quota: the draft just isn't kept.
  }
}

export const readDraft = (viewerId: string, caseKey: string) =>
  read(draftKey(viewerId, caseKey));

export const writeDraft = (viewerId: string, caseKey: string, value: string) =>
  write(draftKey(viewerId, caseKey), value);

export const readNote = (viewerId: string, caseKey: string) =>
  read(noteKey(viewerId, caseKey));

export const writeNote = (viewerId: string, caseKey: string, value: string) =>
  write(noteKey(viewerId, caseKey), value);

/** Drops the kept draft only if it is still what was sent: another tab may hold a newer one. */
export function clearSentDraft(
  viewerId: string,
  caseKey: string,
  sent: string,
) {
  if (readDraft(viewerId, caseKey).trim() === sent)
    writeDraft(viewerId, caseKey, "");
}

function readTurn(viewerId: string, caseId: string) {
  try {
    const kept = JSON.parse(read(turnKey(viewerId, caseId)));
    return turnSchema.safeParse(kept).data;
  } catch {
    return undefined;
  }
}

/** The turn id of an earlier send of this same text whose outcome was never heard. */
export function unheardTurnId(
  viewerId: string,
  caseId: string,
  message: string,
) {
  const kept = readTurn(viewerId, caseId);
  return kept?.message === message ? kept.clientTurnId : undefined;
}

export const keepTurn = (
  viewerId: string,
  caseId: string,
  message: string,
  clientTurnId: string,
) =>
  write(turnKey(viewerId, caseId), JSON.stringify({ message, clientTurnId }));

export function forgetTurn(
  viewerId: string,
  caseId: string,
  clientTurnId: string,
) {
  if (readTurn(viewerId, caseId)?.clientTurnId === clientTurnId)
    write(turnKey(viewerId, caseId), "");
}
