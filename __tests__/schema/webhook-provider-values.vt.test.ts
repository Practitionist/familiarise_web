/**
 * @vitest-environment node
 */

/** `WebhookProvider` declares only the providers that write a `WebhookEvent`. */

import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const SCHEMA = readFileSync(
  path.resolve(__dirname, "../../prisma/schema.prisma"),
  "utf8",
);

it("WebhookProvider is RAZORPAY and STREAM", () => {
  const body = /^enum WebhookProvider \{\n([\s\S]*?)\n\}/m.exec(SCHEMA)?.[1];
  const values = (body ?? "")
    .split("\n")
    .map((line) => /^\s{2}([A-Z][A-Z0-9_]*)\b/.exec(line)?.[1])
    .filter((value): value is string => value !== undefined);
  expect(values).toEqual(["RAZORPAY", "STREAM"]);
});
