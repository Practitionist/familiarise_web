import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import * as client from "@prisma/client";
import { ledgerAccountId } from "@/lib/payments/ledger/post";

const VALUES = [
  ["LedgerAccountKind", "EXPERT_PAYABLE", "CONSULTANT_PAYABLE"],
  ["LedgerAccountKind", "EXPERT_RECEIVABLE", "CONSULTANT_RECEIVABLE"],
  ["CancellationReason", "EXPERT_UNAVAILABLE", "CONSULTANT_UNAVAILABLE"],
  ["CancellationReason", "EXPERT_EMERGENCY", "CONSULTANT_EMERGENCY"],
  ["CancellationReason", "EXPERT_ISSUE", "CONSULTANT_ISSUE"],
  ["SupportIssueType", "EXPERT_NO_SHOW", "CONSULTANT_NO_SHOW"],
  ["SupportIssueType", "EXPERT_LATE", "CONSULTANT_LATE"],
  ["SupportIssueType", "WRONG_EXPERT", "WRONG_CONSULTANT"],
] as const;

const schema = readFileSync(
  join(process.cwd(), "prisma/schema.prisma"),
  "utf8",
);

function enumBody(name: string): string {
  const match = new RegExp(`^enum ${name} \\{([\\s\\S]*?)^\\}`, "m").exec(
    schema,
  );
  if (!match) throw new Error(`enum ${name} not found`);
  return match[1];
}

describe("the compound expert enum values", () => {
  it.each(VALUES)("%s.%s replaces %s", (name, member, old) => {
    expect(enumBody(name)).toMatch(
      new RegExp(`^\\s*${member}\\s*(//.*)?$`, "m"),
    );
    expect(Object.keys(client[name])).toContain(member);
    expect(Object.keys(client[name])).not.toContain(old);
  });

  it("spells the account id with the current kind", () => {
    expect(
      ledgerAccountId({ kind: "EXPERT_PAYABLE", expertProfileId: "cp1" }),
    ).toBe("EXPERT_PAYABLE|_|cp1|INR");
    expect(
      ledgerAccountId({
        kind: "EXPERT_RECEIVABLE",
        expertProfileId: "cp1",
      }),
    ).toBe("EXPERT_RECEIVABLE|_|cp1|INR");
    expect(ledgerAccountId({ kind: "ORG_PAYABLE", organizationId: "o1" })).toBe(
      "ORG_PAYABLE|o1|_|INR",
    );
  });
});
