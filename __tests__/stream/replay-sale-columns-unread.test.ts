/**
 * @jest-environment node
 */

/**
 * Nothing sells a recording, so no production code reads or writes the
 * listing, preview and purchase columns the schema still carries. Only the
 * money extension map and the response scrub of a full row may name one.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const SOURCE_DIRS = [
  "app",
  "lib",
  "actions",
  "components",
  "hooks",
  "scripts",
  "jobs",
  "utils",
  "netlify",
  "schemas",
  "types",
  "emails",
];
const SOURCE_FILES = ["middleware.ts"];

const UNREAD =
  /\b(listingStatus|listingTitle|listingDescription|unpublishedAt|consentAttestedAt|consentAttestedById|consentAttestedBy|previewClipUrl|previewClipDuration|previewClipStoragePath|previewTranscript|recordingPurchases?|RecordingPurchase\w*|RecordingListingStatus|recording_purchase|RecordingConsentAttestor)\b/;

/** `file: identifier` pairs that may stay until the columns are dropped. */
const ALLOWED = [
  // The client maps the purchase amount's BigInt while the table exists.
  "lib/prisma-extensions.ts: recordingPurchase",
  // A full row still carries the column; the mutation response strips it.
  "app/api/stream/recordings/[recordingId]/route.ts: previewClipStoragePath",
];

function sourceFiles(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" || entry.name === "__tests__"
        ? []
        : sourceFiles(full);
    }
    return /\.(ts|tsx|mts)$/.test(entry.name) ? [full] : [];
  });
}

describe("replay sale columns", () => {
  it("are named nowhere in production code but the allowed places", () => {
    const files = [
      ...SOURCE_DIRS.flatMap((dir) => sourceFiles(path.join(ROOT, dir))),
      ...SOURCE_FILES.map((file) => path.join(ROOT, file)),
    ];
    const found = files
      .flatMap((file) => {
        const rel = path.relative(ROOT, file).split(path.sep).join("/");
        return readFileSync(file, "utf8")
          .split("\n")
          .flatMap((line) => {
            const hit = UNREAD.exec(line);
            return hit ? [`${rel}: ${hit[1]}`] : [];
          });
      })
      .sort();

    expect(found).toEqual([...ALLOWED].sort());
  });
});
