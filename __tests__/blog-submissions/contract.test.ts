/** @vitest-environment node */
import { expect, it } from "vitest";

import {
  BLOG_CONFIRMATIONS,
  BlogSubmissionInputSchema,
} from "@/lib/blog-submissions/contract";

const FILE = "0190a000-0000-7000-8000-000000000001";
const input = {
  title: "How to read a term sheet",
  summary: "What each clause costs you.",
  category: "business",
  subcategory: "saas-metrics",
  sources: "  ",
  authorBio: "Two lines about me.",
  containsAdvice: false,
  articleFileId: FILE,
  imageFileIds: [FILE, FILE],
  confirmsOwnWork: true,
  confirmsMayPublish: true,
  confirmationVersion: BLOG_CONFIRMATIONS.version,
};

it("takes a complete form, with blank sources as none and a repeated image once", () => {
  expect(BlogSubmissionInputSchema.parse(input)).toMatchObject({
    sources: null,
    imageFileIds: [FILE],
  });
});

it.each([
  ["a topic of another category", { subcategory: "choosing-an-expert" }],
  ["an unknown category", { category: "sport" }],
  ["a missing confirmation", { confirmsMayPublish: false }],
  ["old confirmation wording", { confirmationVersion: "2020-01-01" }],
  ["six images", { imageFileIds: Array.from({ length: 6 }, () => FILE) }],
])("refuses %s", (_what, change) => {
  expect(
    BlogSubmissionInputSchema.safeParse({ ...input, ...change }).success,
  ).toBe(false);
});
