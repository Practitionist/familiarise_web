/** Both netlify.app hosts of production send visitors to the canonical domain and keep webhooks. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

const toml = readFileSync(
  path.resolve(__dirname, "../../netlify.toml"),
  "utf8",
);
const rules = toml
  .split("[[redirects]]")
  .slice(1)
  .map((rule) => ({
    from: /from = "([^"]+)"/.exec(rule)?.[1],
    to: /to = "([^"]+)"/.exec(rule)?.[1],
    status: /status = (\d+)/.exec(rule)?.[1],
    force: /force = (\w+)/.exec(rule)?.[1],
  }));

it.each(["familiarise.netlify.app", "prod--familiarise.netlify.app"])(
  "%s",
  (host) => {
    // The first rule that matches wins, so the webhooks come first.
    expect(
      rules.filter(({ from }) => from?.startsWith(`https://${host}/`)),
    ).toEqual([
      {
        from: `https://${host}/api/webhooks/*`,
        to: "/api/webhooks/:splat",
        status: "200",
        force: "true",
      },
      {
        from: `https://${host}/*`,
        to: "https://familiarisenow.com/:splat",
        status: "301",
        force: "true",
      },
    ]);
  },
);
