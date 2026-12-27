import { expect, it } from "vitest";

import { newId } from "@/lib/ids/new-id";
import { formatReportReference } from "@/lib/moderation/report-reference";

it("reports filed in the same moment get different references", () => {
  const references = Array.from({ length: 50 }, () =>
    formatReportReference(newId()),
  );
  expect(new Set(references).size).toBe(50);
});
