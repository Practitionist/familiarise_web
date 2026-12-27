/**
 * One grouping serves the product page and the buyer's file list: sections in
 * order with their contents line, an empty section left out, files in no
 * section last under "More files" only when a section is shown, and a product
 * with no section shown listed exactly as before.
 */
import { expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("../../components/digital-products/VideoPlayButton", () => ({
  VideoPlayButton: () => null,
}));

import { render, screen, within } from "@testing-library/react";
import {
  buyerFileView,
  type BuyerAssetRow,
} from "../../lib/digital-products/buyer-files";
import type { PublicProductFile } from "../../lib/data/digital-products-public";
import {
  contentsLine,
  groupFilesBySection,
} from "../../lib/digital-products/sections";
import { BuyerFileList } from "../../components/digital-products/BuyerFileList";

const at = (day: number) => new Date(Date.UTC(2026, 10, day));
const video = (
  id: string,
  order: number,
  sectionId: string | null,
  durationSeconds: number,
): BuyerAssetRow => ({
  id,
  lineageId: id,
  version: 1,
  status: "VERIFIED",
  originalName: `${id}.mp4`,
  mimeType: "video/mp4",
  sizeBytes: 10,
  durationSeconds,
  order,
  sectionId,
  createdAt: at(1),
  verifiedAt: at(1),
  supersededAt: null,
});
const SECTIONS = [
  { id: "sec_1", title: "Week 1" },
  { id: "sec_empty", title: "Coming soon" },
  { id: "sec_2", title: "Week 2" },
];

/** The buyer list's real reader output for these rows. */
const buyerFiles = (rows: BuyerAssetRow[]) =>
  buyerFileView({
    purchasedAt: at(5),
    rows,
    lastDownloadByLineage: new Map(),
    nameOf: (r) => r.originalName,
    allowVideoDownload: false,
  }).files;

/** The product page's file shape, as `toPublicProduct` builds it. */
const publicFile = (row: BuyerAssetRow): PublicProductFile => ({
  id: row.id,
  originalName: row.originalName,
  mimeType: row.mimeType,
  sizeBytes: row.sizeBytes,
  durationSeconds: row.durationSeconds,
  sectionId: row.sectionId,
});

const ROWS = [
  video("intro", 0, null, 120),
  video("w2a", 1, "sec_2", 600),
  video("w1a", 2, "sec_1", 1500),
  video("w1b", 3, "sec_1", 1020),
];

it("groups the buyer list and the product page alike", () => {
  const expected = [
    ["Week 1", ["w1a", "w1b"]],
    ["Week 2", ["w2a"]],
    ["More files", ["intro"]],
  ];
  const fromBuyer = groupFilesBySection(SECTIONS, buyerFiles(ROWS));
  const fromPage = groupFilesBySection(SECTIONS, ROWS.map(publicFile));
  for (const groups of [fromBuyer, fromPage]) {
    expect(groups.map((g) => [g.title, g.files.map((f) => f.id)])).toEqual(
      expected,
    );
  }
  expect(
    contentsLine(
      fromBuyer[0].files.map((f) => ({
        video: f.video !== null,
        durationSeconds: f.video?.durationSeconds ?? null,
      })),
    ),
  ).toBe("2 videos · 42 min");
  expect(contentsLine([{ video: false, durationSeconds: null }])).toBe(
    "1 file",
  );
});

it("leaves out the More files heading when every file is in a section", () => {
  const groups = groupFilesBySection(SECTIONS, buyerFiles(ROWS.slice(1)));
  expect(groups.map((g) => g.title)).toEqual(["Week 1", "Week 2"]);
});

it("lists a product with no section shown as one unlabelled group equal to today's list", () => {
  const files = buyerFiles(ROWS.map((r) => ({ ...r, sectionId: null })));
  for (const sections of [[], SECTIONS]) {
    expect(groupFilesBySection(sections, files)).toEqual([
      { sectionId: null, title: null, files },
    ]);
  }
});

it("renders section headings with their contents line in the buyer's list", () => {
  const files = buyerFiles(ROWS);
  render(
    <BuyerFileList
      productId="dp_1"
      files={files}
      removed={[]}
      sections={SECTIONS}
      free
      refundable={false}
    />,
  );
  const headings = screen.getAllByRole("heading", { level: 3 });
  expect(headings.map((h) => h.textContent)).toEqual([
    "Week 12 videos · 42 min",
    "Week 21 video · 10 min",
    "More files1 video · 2 min",
  ]);
  expect(screen.queryByText("Coming soon")).toBeNull();
  const lists = screen.getAllByRole("list");
  expect(within(lists[0]).getByText("w1a.mp4")).toBeTruthy();
});
