/** @vitest-environment node */
import { expect, it } from "vitest";
import { safeReturnTo, safeSameOriginPath } from "@/lib/navigation/safe-path";

it.each([
  ["/checkout/p-1?a=b#c", "/checkout/p-1?a=b#c"],
  ["/x/../dashboard", "/dashboard"],
  ["/explore//experts", "/explore//experts"],
])("keeps a path on this site (%s)", (raw, path) => {
  expect(safeSameOriginPath(raw)).toBe(path);
});

it.each([
  "https://elsewhere.example",
  "//elsewhere.example",
  "/\\elsewhere.example",
  "/\t/elsewhere.example",
  "/x/..//elsewhere.example",
  "/.//elsewhere.example",
  "/%2e//elsewhere.example",
  "/x/..\\\\elsewhere.example",
])("refuses what a browser would take off this site (%j)", (raw) => {
  expect(safeSameOriginPath(raw)).toBeNull();
  expect(safeReturnTo(raw, "/dashboard")).toBe("/dashboard");
});
