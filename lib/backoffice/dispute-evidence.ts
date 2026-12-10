/**
 * What was sent to the gateway for a dispute, read from the stored evidence
 * object: the known keys become a list of submitted items, and anything else
 * becomes plain "label: value" lines. Client-safe: no Prisma.
 */

import { z } from "zod";

/** The document lists Razorpay takes, in the order the evidence form shows them. */
const DOCUMENT_KINDS = {
  proof_of_service: "Proof of service",
  customer_communication: "Customer communication",
  refund_cancellation_policy: "Refund and cancellation policy",
  term_and_conditions: "Terms and conditions",
  explanation_letter: "Explanation letter",
} as const;
type DocumentKind = keyof typeof DOCUMENT_KINDS;
const DOCUMENT_KIND_KEYS: DocumentKind[] = [
  "proof_of_service",
  "customer_communication",
  "refund_cancellation_policy",
  "term_and_conditions",
  "explanation_letter",
];

const documentIds = z.array(z.string());

const documentsSchema = z
  .object({
    proof_of_service: documentIds,
    customer_communication: documentIds,
    refund_cancellation_policy: documentIds,
    term_and_conditions: documentIds,
    explanation_letter: documentIds,
    others: z.array(z.object({ type: z.string(), document_ids: documentIds })),
  })
  .partial()
  .passthrough();

const storedEvidenceSchema = z
  .object({
    action: z.enum(["draft", "submit"]),
    summary: z.string(),
    amountPaise: z.number().nullable(),
    documents: documentsSchema,
    savedAt: z.string(),
  })
  .partial()
  .passthrough();

/** Keys read above, and the gateway name, which the page already shows. */
const KNOWN_KEYS = new Set([
  "gateway",
  "action",
  "summary",
  "amountPaise",
  "documents",
  "savedAt",
]);
const KNOWN_DOCUMENT_KEYS = new Set<string>([...DOCUMENT_KIND_KEYS, "others"]);

export interface EvidenceItem {
  /** What the documents show, e.g. "Proof of service". */
  kind: string;
  /** The gateway's ids of the uploaded files. */
  documentIds: string[];
}

export interface EvidenceLine {
  label: string;
  value: string;
}

export interface DisputeEvidenceView {
  /** A draft is saved at the gateway but not sent. */
  draft: boolean;
  /** The note sent with the documents. */
  note: string | null;
  /** The amount contested, when it is less than the whole dispute. */
  amountPaise: number | null;
  savedAt: string | null;
  items: EvidenceItem[];
  /** Stored values with no known meaning, one line each. */
  other: EvidenceLine[];
}

/** A stored key path as words: `["shipping_carrier"]` reads "Shipping carrier". */
function labelOf(path: string[]): string {
  const words = path.map((key) => key.replaceAll("_", " ").trim()).join(", ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function scalarText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

/** One line per stored scalar; a nested object or list is walked, never printed whole. */
function plainLines(value: unknown, path: string[]): EvidenceLine[] {
  if (Array.isArray(value)) {
    const scalars = value.map(scalarText);
    if (scalars.every((text) => text !== null)) {
      return scalars.length > 0
        ? [{ label: labelOf(path), value: scalars.join(", ") }]
        : [];
    }
    return value.flatMap((entry, index) =>
      plainLines(entry, [...path, String(index + 1)]),
    );
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, entry]) =>
      plainLines(entry, [...path, key]),
    );
  }
  const text = scalarText(value);
  return text === null || text === ""
    ? []
    : [{ label: labelOf(path), value: text }];
}

function documentItems(
  documents: z.infer<typeof documentsSchema> | undefined,
): EvidenceItem[] {
  if (!documents) return [];
  const listed = DOCUMENT_KIND_KEYS.flatMap((key) => {
    const ids = documents[key] ?? [];
    return ids.length > 0
      ? [{ kind: DOCUMENT_KINDS[key], documentIds: ids }]
      : [];
  });
  const others = (documents.others ?? []).map((other) => ({
    kind: other.type,
    documentIds: other.document_ids,
  }));
  return [...listed, ...others];
}

const unknownEntries = (
  record: Record<string, unknown>,
  known: Set<string>,
  path: string[],
) =>
  Object.entries(record)
    .filter(([key]) => !known.has(key))
    .flatMap(([key, entry]) => plainLines(entry, [...path, key]));

/** Null when nothing is stored. A stored value of an unknown shape still lists every scalar it holds. */
export function readDisputeEvidence(
  evidence: unknown,
): DisputeEvidenceView | null {
  if (evidence === null || evidence === undefined) return null;
  const parsed = storedEvidenceSchema.safeParse(evidence);
  if (!parsed.success) {
    return {
      draft: false,
      note: null,
      amountPaise: null,
      savedAt: null,
      items: [],
      other: plainLines(evidence, ["Evidence"]),
    };
  }
  const stored = parsed.data;
  return {
    draft: stored.action === "draft",
    note: stored.summary?.trim() || null,
    amountPaise: stored.amountPaise ?? null,
    savedAt: stored.savedAt ?? null,
    items: documentItems(stored.documents),
    other: [
      ...unknownEntries(stored, KNOWN_KEYS, []),
      ...unknownEntries(stored.documents ?? {}, KNOWN_DOCUMENT_KEYS, []),
    ],
  };
}
