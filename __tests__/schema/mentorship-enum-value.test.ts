import { readFileSync } from "fs";
import { join } from "path";
import * as client from "@prisma/client";

const VALUE_ENUMS = [
  ["CoveredPlanType", "MENTORSHIP", "SUBSCRIPTION", "SUBSCRIPTION"],
  ["BookingHistoryEntity", "MENTORSHIP", "SUBSCRIPTION", "SUBSCRIPTION"],
  ["AppointmentsType", "MENTORSHIP", "SUBSCRIPTION", "SUBSCRIPTION"],
  [
    "IncidentRemedyKind",
    "MENTORSHIP_EXTEND",
    "SUBSCRIPTION_EXTEND",
    "SUBSCRIPTION_EXTEND",
  ],
] as const;

const schema = readFileSync(
  join(process.cwd(), "prisma/schema.prisma"),
  "utf8",
);

function enumBody(name: string): string {
  const match = new RegExp(`^enum ${name} \\{([^}]*)\\}`, "m").exec(schema);
  if (!match) throw new Error(`enum ${name} not found`);
  return match[1];
}

describe("the mentorship enum values", () => {
  it.each(VALUE_ENUMS)(
    "%s names the value %s and stores the old value",
    (name, member, stored, oldMember) => {
      expect(enumBody(name)).toMatch(
        new RegExp(`^\\s*${member} @map\\("${stored}"\\)\\s*$`, "m"),
      );
      expect(enumBody(name)).not.toMatch(
        new RegExp(`^\\s*${oldMember}\\b`, "m"),
      );
      expect(Object.keys(client[name])).toContain(member);
      expect(Object.keys(client[name])).not.toContain(oldMember);
    },
  );

  it("the appointment parent check constraint still compares the stored value", () => {
    const sidecar = readFileSync(
      join(process.cwd(), "prisma/sql/check-constraints.sql"),
      "utf8",
    );
    expect(sidecar).toContain("WHEN 'SUBSCRIPTION' THEN");
  });
});
