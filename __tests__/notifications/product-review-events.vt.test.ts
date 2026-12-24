/**
 * The three product review bells: on the feedback switch, plain wording that
 * never asks for a good rating, and every documented event count equal to the
 * events `families.ts` maps.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { EVENT_FAMILY, templateFor } from "@/lib/novu/templates";
import { Liquid } from "liquidjs";

const ROOT = path.join(__dirname, "..", "..");
const PRODUCT_REVIEW_EVENTS = [
  NOVU_WORKFLOWS.PRODUCT_REVIEW_RECEIVED,
  NOVU_WORKFLOWS.PRODUCT_REVIEW_REPLIED,
  NOVU_WORKFLOWS.PRODUCT_REVIEW_REMINDER,
];

describe("product review bells", () => {
  it.each(PRODUCT_REVIEW_EVENTS)(
    "%s is a feedback bell with plain wording",
    (event) => {
      expect(EVENT_FAMILY[event]).toBe("feedback");
      const template = templateFor(event);
      expect(template?.category).toBe("FEEDBACK");
      expect(template?.required).toBeUndefined();
      const text = `${template?.inApp.subject} ${template?.inApp.body}`;
      expect(text).not.toMatch(
        /\b(positive|5-star|five|great|love|hurry|soon|today|now|last chance|reward|credit|discount|win)\b/i,
      );
    },
  );

  it.each([
    [
      NOVU_WORKFLOWS.PRODUCT_REVIEW_RECEIVED,
      "Your product Calm mornings has a new review.",
    ],
    [
      NOVU_WORKFLOWS.PRODUCT_REVIEW_REPLIED,
      "The seller replied to your review of Calm mornings.",
    ],
    [
      NOVU_WORKFLOWS.PRODUCT_REVIEW_REMINDER,
      "You can rate Calm mornings from your library.",
    ],
  ])("%s names only the product: %s", async (event, rendered) => {
    const template = templateFor(event);
    const text = `${template?.inApp.subject} ${template?.inApp.body}`;
    expect([...text.matchAll(/payload\.(\w+)/g)].map((m) => m[1])).toEqual([
      "productTitle",
    ]);
    // A payload carrying a name, a rating or review text still renders none of them.
    const payload = {
      productTitle: "Calm mornings",
      reviewerName: "Priya S.",
      sellerName: "Asha Rao",
      rating: 4,
      comment: "Clear and short",
      reply: "Thanks",
    };
    await expect(
      new Liquid().parseAndRender(template?.inApp.body ?? "", { payload }),
    ).resolves.toBe(rendered);
  });

  it("reminds in one sentence that the buyer can rate the product", () => {
    expect(
      templateFor(NOVU_WORKFLOWS.PRODUCT_REVIEW_REMINDER)?.inApp.body,
    ).toBe("You can rate {{payload.productTitle}} from your library.");
  });
});

describe("documented event counts", () => {
  const events = Object.keys(EVENT_FAMILY).length;
  const DOCS = [
    "docs/notifications/README.md",
    "docs/notifications/02-workflows-and-api.md",
    "docs/notifications/03-novu-template-specs.md",
    "docs/notifications/04-ecosystem-architecture.md",
    ".claude/skills/notifications/SKILL.md",
    "lib/novu/templates/families.ts",
  ];
  const COUNT =
    /\b(\d+) (?:notification )?(?:events?\b|event id)|has (\d+) events|of the (\d+) events|(\d+) events:/g;

  it.each(DOCS)("%s states the mapped event count", (file) => {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    const counts = [...text.matchAll(COUNT)].map((m) =>
      Number(m[1] ?? m[2] ?? m[3] ?? m[4]),
    );
    expect(counts.length).toBeGreaterThan(0);
    expect(new Set(counts)).toEqual(new Set([events]));
  });

  it("lists each family's events in the family table", () => {
    const table = fs.readFileSync(
      path.join(ROOT, "docs/notifications/02-workflows-and-api.md"),
      "utf8",
    );
    const families = new Set(Object.values(EVENT_FAMILY));
    for (const family of families) {
      const row = table.match(
        new RegExp(
          `^\\| \`${family}\`\\s*\\|[^|]*\\|\\s*(\\d+)\\s*\\|([^|]*)\\|`,
          "m",
        ),
      );
      const ids = Object.entries(EVENT_FAMILY)
        .filter(([, f]) => f === family)
        .map(([id]) => id)
        .sort();
      expect(row).not.toBeNull();
      expect(Number(row?.[1])).toBe(ids.length);
      expect(
        row?.[2]
          .split(",")
          .map((id) => id.trim())
          .sort(),
      ).toEqual(ids);
    }
  });
});
