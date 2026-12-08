import { readFileSync } from "fs";
import { join } from "path";
import * as client from "@prisma/client";

const ROLE_ENUMS = [
  "PlatformRole",
  "ParticipantRole",
  "AppointmentFeedbackRole",
  "RescheduleInitiatorRole",
  "DocumentUploadRole",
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

describe("the learner role value", () => {
  it.each(ROLE_ENUMS)(
    "%s names the value LEARNER and stores CONSULTEE",
    (name) => {
      expect(enumBody(name)).toMatch(/^\s*LEARNER @map\("CONSULTEE"\)\s*$/m);
      expect(enumBody(name)).not.toMatch(/^\s*CONSULTEE\b/m);
      expect(Object.keys(client[name])).toContain("LEARNER");
      expect(Object.keys(client[name])).not.toContain("CONSULTEE");
    },
  );
});
