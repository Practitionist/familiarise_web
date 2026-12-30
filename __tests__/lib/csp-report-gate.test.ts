/** @vitest-environment node */
/**
 * A CSP report bypasses every Sentry SDK hook and is a billed error, so reports leave only an
 * enforced build and only on their own key. Asks the real `next.config.mjs`, in its own process.
 */
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

const APP_DSN = "https://appkey@o1.ingest.us.sentry.io/11";
const REPORT_DSN = "https://cspkey@o1.ingest.us.sentry.io/11";
const REPORT_URL =
  "https://o1.ingest.us.sentry.io/api/11/security/?sentry_key=cspkey&sentry_environment=production";

/** The policy's header name, its report directives and the Reporting-Endpoints header, for every path. */
function reporting(env: Record<string, string>) {
  const script = `
    const { default: config } = await import("./next.config.mjs");
    const rules = await config.headers();
    const { headers } = rules.find((rule) => rule.source === "/(.*)");
    const csp = headers.find((h) => h.key.startsWith("Content-Security-Policy"));
    console.log("RESULT" + JSON.stringify({
      policy: csp.key,
      directives: csp.value.split("; ").filter((d) => d.startsWith("report-")),
      endpoints: headers.find((h) => h.key === "Reporting-Endpoints")?.value ?? null,
    }));
  `;
  const { ENABLE_CSP_ENFORCE: _, CSP_REPORT_DSN: __, ...base } = process.env;
  const out = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      env: {
        ...base,
        NEXT_PUBLIC_SENTRY_DSN: APP_DSN,
        NEXT_PUBLIC_SENTRY_ENVIRONMENT: "production",
        ...env,
      },
      encoding: "utf8",
    },
  );
  return JSON.parse(out.slice(out.indexOf("RESULT") + 6)) as unknown;
}

it("a report-only build sends no reports, even with a key", () => {
  expect(reporting({ CSP_REPORT_DSN: REPORT_DSN })).toEqual({
    policy: "Content-Security-Policy-Report-Only",
    directives: [],
    endpoints: null,
  });
}, 30_000);

it("an enforced build without its own key sends none, and never uses the app's", () => {
  expect(reporting({ ENABLE_CSP_ENFORCE: "true" })).toEqual({
    policy: "Content-Security-Policy",
    directives: [],
    endpoints: null,
  });
}, 30_000);

it("an enforced build reports on its own key", () => {
  expect(
    reporting({ ENABLE_CSP_ENFORCE: "true", CSP_REPORT_DSN: REPORT_DSN }),
  ).toEqual({
    policy: "Content-Security-Policy",
    directives: [`report-uri ${REPORT_URL}`, "report-to csp-endpoint"],
    endpoints: `csp-endpoint="${REPORT_URL}"`,
  });
}, 30_000);
