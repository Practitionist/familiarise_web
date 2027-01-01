/** @vitest-environment node */
/** Every public page names its one address; every auth and onboarding page has a title and stays out of search. */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(path.join("app", file), "utf8");
const pages = readdirSync("app", { recursive: true, encoding: "utf8" })
  .filter((file) => path.basename(file) === "page.tsx")
  .map((file) => file.split(path.sep).join("/"));

/** Behind a sign-in, a one-time link, or out of search by their own metadata. */
const NOT_FOR_SEARCH =
  /^(auth|checkout|dashboard|files|form|maintenance|meetings|onboarding|organizations|settings)\/|\/email\/unsubscribe\/|\/compliance-certificate\//;
/** Built by a shared helper that sets the canonical address. */
const HELPER = /@\/lib\/(seo|blog\/seo)/;

describe("public pages", () => {
  it.each(pages.filter((page) => !NOT_FOR_SEARCH.test(page)))(
    "%s has a canonical address",
    (page) => {
      const source = read(page);
      expect(HELPER.test(source) || /canonical:/.test(source)).toBe(true);
    },
  );
});

describe("auth pages", () => {
  it("are kept out of search by their layout", () => {
    expect(read("auth/layout.tsx")).toContain(
      "robots: { index: false, follow: false }",
    );
  });

  it.each(pages.filter((page) => page.startsWith("auth/")))(
    "%s has its own title",
    (page) => {
      const own = [page, page.replace("page.tsx", "layout.tsx")].some(
        (file) => {
          try {
            return /title:/.test(read(file));
          } catch {
            return false;
          }
        },
      );
      expect(own).toBe(true);
    },
  );
});

it.each(["form/onboarding/page.tsx", "onboarding/gate/page.tsx"])(
  "%s has a title and stays out of search",
  (page) => {
    expect(read(page)).toMatch(/title: "[^"]+ \| Familiarise"/);
    expect(read(page)).toContain("robots: { index: false, follow: false }");
  },
);
