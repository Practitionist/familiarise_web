/**
 * @vitest-environment node
 */

/**
 * AC-J1 and AC-J7 of the cutover baseline: the payment list relations are
 * plural, and the eight models that carry `caseId` name the owning case `case`.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SCHEMA = readFileSync(
  path.resolve(__dirname, "../../prisma/schema.prisma"),
  "utf8",
);

function fields(model: string): string[] {
  const match = new RegExp(
    `^model ${model} \\{\\n([\\s\\S]*?)\\n\\}`,
    "m",
  ).exec(SCHEMA);
  if (!match) throw new Error(`model ${model} is not declared`);
  return match[1]
    .split("\n")
    .map((line) => /^\s{2}([a-zA-Z]\w*)\s/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
}

describe("the Payment list relations", () => {
  it.each(["User", "DiscountCode"])("%s.payments replaces Payment", (model) => {
    expect(fields(model)).toContain("payments");
    expect(fields(model)).not.toContain("Payment");
  });

  it("leaves no capitalised relation field behind", () => {
    const models = [...SCHEMA.matchAll(/^model \w+ \{\n([\s\S]*?)\n\}/gm)];
    const capitalised = models.flatMap((m) =>
      [...m[1].matchAll(/^ {2}([A-Z]\w*)\s+[A-Z]\w*(\[\])?\??\s/gm)].map(
        (f) => f[1],
      ),
    );
    expect(capitalised).toEqual([]);
  });
});

describe("the owning case of a support row", () => {
  it.each([
    "SupportCaseSubject",
    "SupportCaseMessage",
    "SupportCaseEvent",
    "SupportCaseEvidenceRequest",
    "SupportCaseDecision",
    "SupportFinancialRecommendation",
    "SupportCaseAttachment",
    "SupportCaseChatAccess",
  ])("%s names the relation case and keeps caseId", (model) => {
    expect(fields(model)).toContain("case");
    expect(fields(model)).toContain("caseId");
    expect(fields(model)).not.toContain("supportCase");
  });

  it("keeps supportCase on the report that opened a case", () => {
    expect(fields("ModerationReport")).toContain("supportCase");
  });
});
