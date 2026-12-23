/**
 * The refund door shows how many file links a digital product buyer was
 * issued, as evidence only: the count and the first link, in IST. A link
 * issued is not a file delivered.
 */
import { expect, it } from "vitest";
import { downloadEvidenceText } from "@/components/dashboard/backoffice/money/DownloadEvidence";

const purchase = (downloads: number, firstDownloadedAt: string | null) => ({
  status: "SUCCEEDED",
  firstDownloadedAt,
  product: { title: "Workbook" },
  _count: { downloads },
});

it("states the file link count and the time of the first link", () => {
  expect(downloadEvidenceText(purchase(0, null))).toBe(
    "No file link issued yet",
  );
  expect(downloadEvidenceText(purchase(1, "2026-11-02T08:30:00Z"))).toBe(
    "File link issued 1 time, first at 2 Nov 2026, 2:00 pm IST",
  );
  expect(downloadEvidenceText(purchase(31, "2026-11-02T08:30:00Z"))).toMatch(
    /^File link issued 31 times, first at /,
  );
});
