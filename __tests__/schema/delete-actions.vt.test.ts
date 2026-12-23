import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const schema = readFileSync(
  join(process.cwd(), "prisma/schema.prisma"),
  "utf8",
);

function modelBody(name: string): string {
  const match = new RegExp(`^model ${name} \\{([\\s\\S]*?)^\\}`, "m").exec(
    schema,
  );
  if (!match) throw new Error(`model ${name} not found`);
  return match[1];
}

/** The `onDelete` action of the relation field `field` on `model`. */
function onDelete(model: string, field: string): string {
  const line = modelBody(model)
    .split("\n")
    .find((l) => new RegExp(`^\\s*${field}\\s`).test(l));
  if (!line) throw new Error(`${model}.${field} not found`);
  const action = /onDelete: (\w+)/.exec(line);
  if (!action) throw new Error(`${model}.${field} has no onDelete`);
  return action[1];
}

describe("the relations that keep session and evidence rows", () => {
  it.each([
    ["InvoiceLineItem", "invoice"],
    ["IncidentRemedy", "incident"],
    ["IncidentRemedy", "occurrence"],
    ["SupportCaseEvent", "case"],
    ["ModerationAction", "report"],
  ])("%s.%s refuses to delete its parent", (model, field) => {
    expect(onDelete(model, field)).toBe("Restrict");
  });

  it.each([
    ["AppointmentOccurrence", "appointment"],
    ["AppointmentParticipant", "appointment"],
  ])(
    "%s.%s cascades: a re-plan hard-deletes an empty appointment",
    (model, field) => {
      expect(onDelete(model, field)).toBe("Cascade");
    },
  );
});
