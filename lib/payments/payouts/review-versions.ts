/**
 * Opaque stamps of the evidence an administrator reviews. A page shows the stamp of what it
 * displayed and the decision sends it back, so a record changed since the page loaded is refused.
 * Each is a SHA-256 digest; neither reveals the PAN, whose stored form is encrypted with a random IV.
 */

import { createHash } from "node:crypto";

import { normalisePanHolderName } from "./holder-name-match";

const digest = (parts: (string | Uint8Array)[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\u0000");
  return hash.digest("hex");
};

const statedName = (name: string | null) =>
  name === null ? "" : normalisePanHolderName(name);

/** The PAN on file and the name stated beside it: a new PAN, even with the same last four, changes it. */
export function panReviewVersion(record: {
  panEncrypted: Uint8Array | null;
  panHolderName: string | null;
}): string {
  return digest([
    record.panEncrypted ?? new Uint8Array(),
    statedName(record.panHolderName),
  ]);
}

/** What a payout account's name decision rests on: the bank's name, its score and the PAN name. */
export function accountNameEvidenceVersion(evidence: {
  bankRegisteredName: string | null;
  nameMatchScore: number | null;
  panHolderName: string | null;
}): string {
  return digest([
    evidence.bankRegisteredName ?? "",
    evidence.nameMatchScore === null ? "" : String(evidence.nameMatchScore),
    statedName(evidence.panHolderName),
  ]);
}

/** A stamp as a request carries it. */
export const REVIEW_VERSION = /^[0-9a-f]{64}$/;
