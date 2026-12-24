/**
 * @vitest-environment node
 *
 * The structural accepted items on the cutover baseline, read from the schema
 * and the sidecar: the end reason is an enum whose stored labels are the old
 * text, phones are E.164-sized, a recording may hold no URL, and a plan's
 * prerequisites and materials have no "None" placeholder.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

import { MeetingEndReason } from "@prisma/client";

import {
  END_REASON_POLICY,
  endReasonFromStored,
} from "@/lib/meetings/end-reasons";

const root = path.join(__dirname, "../..");
const schema = readFileSync(path.join(root, "prisma/schema.prisma"), "utf8");
const sidecar = readFileSync(
  path.join(root, "prisma/sql/check-constraints.sql"),
  "utf8",
);

function block(kind: "model" | "enum", name: string): string {
  const start = schema.indexOf(`${kind} ${name} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  return schema.slice(start, schema.indexOf("\n}", start));
}

function field(model: string, name: string): string {
  const line = block("model", model)
    .split("\n")
    .find((l) => l.trim().split(/\s+/)[0] === name);
  expect(line).toBeDefined();
  return line ?? "";
}

describe("AC-A3: Meeting.endedReason is the MeetingEndReason enum", () => {
  it("types the column with the enum and drops the sidecar CHECK", () => {
    expect(field("Meeting", "endedReason")).toMatch(
      /endedReason\s+MeetingEndReason\?/,
    );
    expect(sidecar).not.toContain("meeting_ended_reason_known");
  });

  it("stores each value as its lowercase label, and the reader maps every label back", () => {
    const labels = [
      ...block("enum", "MeetingEndReason").matchAll(
        /^\s+([A-Z_]+)\s+@map\("([a-z_]+)"\)/gm,
      ),
    ].map(([, value, label]) => [value, label]);
    expect(labels.map(([value]) => value).sort()).toEqual(
      Object.values(MeetingEndReason).sort(),
    );
    for (const [value, label] of labels) {
      expect(label).toBe(value.toLowerCase());
      expect(endReasonFromStored(label)).toBe(value);
    }
    expect(endReasonFromStored(null)).toBeNull();
    expect(Object.keys(END_REASON_POLICY).sort()).toEqual(
      Object.values(MeetingEndReason).sort(),
    );
  });
});

describe("AC-C4: phone columns hold E.164", () => {
  it.each([
    ["User", "phone"],
    ["Lead", "phone"],
    ["SupportCase", "callbackPhone"],
  ])("%s.%s is VarChar(16)", (model, name) => {
    expect(field(model, name)).toContain("@db.VarChar(16)");
  });
});

describe("AC-E1: a recording may hold no vendor URL", () => {
  it("makes Recording.recordingUrl optional", () => {
    expect(field("Recording", "recordingUrl")).toMatch(
      /recordingUrl\s+String\?/,
    );
  });
});

describe('AC-E6: no "None" placeholder on plan text', () => {
  it.each(["ConsultationPlan", "WebinarPlan", "MentorshipPlan", "ClassPlan"])(
    "%s.prerequisites and materialProvided have no default",
    (model) => {
      for (const name of ["prerequisites", "materialProvided"]) {
        expect(field(model, name)).toMatch(new RegExp(`${name}\\s+String\\?`));
        expect(field(model, name)).not.toContain("@default");
      }
    },
  );

  it('leaves no @default("None") anywhere in the schema', () => {
    expect(schema).not.toContain('@default("None")');
  });
});
