/**
 * @vitest-environment node
 */

/**
 * VIDEO is a category a creator can choose: it takes MP4 and nothing else,
 * MP4 fits no other category, and its caps are 2 GiB a file and 10 GiB and
 * 20 files a product while every other category keeps 250 MB, 1 GB and 20.
 */
import { expect, it } from "vitest";
import {
  createDigitalProductSchema,
  updateDigitalProductSchema,
} from "../../schemas/digital-products";
import {
  DIGITAL_PRODUCT_MIME_TYPES,
  SELECTABLE_DIGITAL_PRODUCT_CATEGORIES,
  digitalProductAcceptAttr,
  digitalProductCaps,
  formatRunningTime,
  isDigitalProductMime,
  maxFileBytesFor,
  mimeFitsCategory,
  resolveDigitalProductMime,
} from "../../lib/digital-products/constants";

const MB = 1024 * 1024;
const GiB = 1024 * MB;
const listing = {
  title: "Course",
  description: "Six recorded lessons.",
  pricePaise: 0,
};

it("takes VIDEO on create and update, and still takes AUDIO", () => {
  for (const category of ["VIDEO", "AUDIO"]) {
    expect(
      createDigitalProductSchema.safeParse({ ...listing, category }).success,
    ).toBe(true);
    expect(updateDigitalProductSchema.safeParse({ category }).success).toBe(
      true,
    );
  }
  expect(SELECTABLE_DIGITAL_PRODUCT_CATEGORIES).toContain("VIDEO");
  expect(
    updateDigitalProductSchema.safeParse({ allowVideoDownload: true }).success,
  ).toBe(true);
  // The download switch is edited on a product that exists, never at create.
  expect(
    createDigitalProductSchema.safeParse({
      ...listing,
      category: "VIDEO",
      allowVideoDownload: true,
    }).success,
  ).toBe(false);
});

it("makes a product files or videos, never both", () => {
  const mimes = Object.keys(DIGITAL_PRODUCT_MIME_TYPES).filter(
    isDigitalProductMime,
  );
  expect(mimes.filter((m) => mimeFitsCategory(m, "VIDEO"))).toEqual([
    "video/mp4",
  ]);
  for (const category of SELECTABLE_DIGITAL_PRODUCT_CATEGORIES) {
    if (category === "VIDEO") continue;
    expect(mimeFitsCategory("video/mp4", category)).toBe(false);
  }
  expect(mimeFitsCategory("application/pdf", "VIDEO")).toBe(false);
  expect(resolveDigitalProductMime("lesson-1.MP4", "")).toBe("video/mp4");
  // An .m4a stays audio, never video.
  expect(resolveDigitalProductMime("talk.m4a", "video/mp4")).toBe("audio/mp4");
  expect(digitalProductAcceptAttr("VIDEO")).toBe("video/mp4,.mp4");
});

it("caps a video product at 2 GiB a file, 10 GiB and 20 files, and keeps the others", () => {
  expect(digitalProductCaps("VIDEO")).toMatchObject({
    fileBytes: 2 * GiB,
    totalBytes: 10 * GiB,
    files: 20,
  });
  for (const category of [
    "DOCUMENT",
    "TEMPLATE",
    "ARCHIVE",
    "IMAGE",
    "AUDIO",
  ] as const) {
    expect(digitalProductCaps(category)).toMatchObject({
      fileBytes: 250 * MB,
      totalBytes: GiB,
      files: 20,
    });
  }
  expect(maxFileBytesFor("video/mp4")).toBe(2 * GiB);
  expect(maxFileBytesFor("application/pdf")).toBe(250 * MB);
});

it("words a running time the way the product page shows it", () => {
  expect(formatRunningTime(null)).toBeNull();
  expect(formatRunningTime(45)).toBe("45 s");
  expect(formatRunningTime(12 * 60 + 10)).toBe("12 min");
  expect(formatRunningTime(72 * 60)).toBe("1 h 12 min");
  expect(formatRunningTime(2 * 3600)).toBe("2 h");
});
