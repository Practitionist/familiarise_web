import { readFileSync } from "node:fs";
import path from "node:path";
import {
  PRODUCTION_STREAM_API_KEY,
  StreamEnvironmentError,
  assertStreamKeyAllowedHere,
} from "@/lib/stream/environment-guard";
import { scriptClientOptions } from "../../scripts/stream/target";

const DEV_KEY = "dev-app-key";

const HOST_KEYS = [
  "NETLIFY",
  "CONTEXT",
  "SITE_ID",
  "VERCEL",
  "VERCEL_ENV",
  "NEXT_PUBLIC_SENTRY_ENVIRONMENT",
] as const;

type HostVars = Partial<Record<(typeof HOST_KEYS)[number], string>>;

// Next bundles see the build-inlined CONTEXT; netlify/functions see only SITE_ID and our own variables.
const NETLIFY_PRODUCTION: HostVars = {
  CONTEXT: "production",
  NEXT_PUBLIC_SENTRY_ENVIRONMENT: "production",
};
const NETLIFY_PREVIEW: HostVars = {
  CONTEXT: "deploy-preview",
  NEXT_PUBLIC_SENTRY_ENVIRONMENT: "preview",
};
const NETLIFY_FUNCTION_PRODUCTION: HostVars = {
  SITE_ID: "site",
  NEXT_PUBLIC_SENTRY_ENVIRONMENT: "production",
};
const NETLIFY_FUNCTION_PREVIEW: HostVars = {
  SITE_ID: "site",
  NEXT_PUBLIC_SENTRY_ENVIRONMENT: "preview",
};
const VERCEL_PRODUCTION: HostVars = {
  VERCEL: "1",
  VERCEL_ENV: "production",
  NEXT_PUBLIC_SENTRY_ENVIRONMENT: "production",
};
const VERCEL_PREVIEW: HostVars = { VERCEL: "1", VERCEL_ENV: "preview" };
const CONTAINER_PRODUCTION: HostVars = {
  NEXT_PUBLIC_SENTRY_ENVIRONMENT: "production",
};
const LOCAL: HostVars = { NEXT_PUBLIC_SENTRY_ENVIRONMENT: "development" };

const saved = Object.fromEntries(HOST_KEYS.map((k) => [k, process.env[k]]));

function useHost(vars: HostVars): void {
  for (const key of HOST_KEYS) delete process.env[key];
  Object.assign(process.env, vars);
}

afterEach(() => {
  for (const key of HOST_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("Stream environment guard", () => {
  it.each<[string, HostVars]>([
    ["a Netlify deploy preview", NETLIFY_PREVIEW],
    ["a Netlify background function on a preview", NETLIFY_FUNCTION_PREVIEW],
    ["a Vercel preview", VERCEL_PREVIEW],
    ["local development", LOCAL],
    ["a host with no environment marker", {}],
  ])("refuses the production key on %s", (_name, vars) => {
    useHost(vars);
    expect(() => assertStreamKeyAllowedHere(PRODUCTION_STREAM_API_KEY)).toThrow(
      StreamEnvironmentError,
    );
  });

  it.each<[string, HostVars]>([
    ["a Netlify branch deploy", { CONTEXT: "branch-deploy" }],
    ["a Netlify deploy preview", { CONTEXT: "deploy-preview" }],
    ["a Vercel preview", { VERCEL: "1", VERCEL_ENV: "preview" }],
  ])(
    "an explicit non-production context on %s outranks an inherited production marker, with NETLIFY absent at runtime",
    (_name, vars) => {
      useHost({ ...vars, NEXT_PUBLIC_SENTRY_ENVIRONMENT: "production" });
      expect(() =>
        assertStreamKeyAllowedHere(PRODUCTION_STREAM_API_KEY),
      ).toThrow(StreamEnvironmentError);
    },
  );

  it.each<[string, HostVars]>([
    ["Netlify production", NETLIFY_PRODUCTION],
    [
      "a Netlify background function on production",
      NETLIFY_FUNCTION_PRODUCTION,
    ],
    ["Vercel production", VERCEL_PRODUCTION],
    ["a container host marked production", CONTAINER_PRODUCTION],
  ])("allows the production key on %s", (_name, vars) => {
    useHost(vars);
    expect(() =>
      assertStreamKeyAllowedHere(PRODUCTION_STREAM_API_KEY),
    ).not.toThrow();
  });

  it.each([NETLIFY_PREVIEW, NETLIFY_PRODUCTION, VERCEL_PREVIEW, LOCAL])(
    "allows the development key everywhere (%o)",
    (vars) => {
      useHost(vars);
      expect(() => assertStreamKeyAllowedHere(DEV_KEY)).not.toThrow();
    },
  );

  it("allows the production key for a script invoked with --target=production only", () => {
    useHost(LOCAL);
    expect(() =>
      assertStreamKeyAllowedHere(
        PRODUCTION_STREAM_API_KEY,
        scriptClientOptions(["--apply", "--target=production"]),
      ),
    ).not.toThrow();
    expect(() =>
      assertStreamKeyAllowedHere(
        PRODUCTION_STREAM_API_KEY,
        scriptClientOptions(["--apply"]),
      ),
    ).toThrow(StreamEnvironmentError);
  });

  it("checks lazily: importing the module with the production key configured does not throw", async () => {
    const savedKey = process.env.NEXT_PUBLIC_STREAM_API_KEY;
    process.env.NEXT_PUBLIC_STREAM_API_KEY = PRODUCTION_STREAM_API_KEY;
    try {
      await expect(
        import("@/lib/stream/environment-guard"),
      ).resolves.toBeDefined();
    } finally {
      if (savedKey === undefined) delete process.env.NEXT_PUBLIC_STREAM_API_KEY;
      else process.env.NEXT_PUBLIC_STREAM_API_KEY = savedKey;
    }
  });
});

describe("the host signals survive the build", () => {
  const read = (file: string) =>
    readFileSync(path.join(process.cwd(), file), "utf8");

  it("next.config.mjs inlines Netlify's build-time CONTEXT into the server build", () => {
    const envBlock =
      /\n {2}env:\s*\{([\s\S]*?)\n {2}\},/.exec(read("next.config.mjs"))?.[1] ??
      "";
    expect(envBlock).toMatch(
      /process\.env\.CONTEXT\s*\?\s*\{\s*CONTEXT:\s*process\.env\.CONTEXT\s*\}/,
    );
  });

  it("the guard reads every host variable as a literal process.env access", () => {
    const code = read("lib/stream/environment-guard.ts")
      .split("\n")
      .filter((line) => !/^\s*(\*|\/\/|\/\*\*)/.test(line))
      .join("\n");
    for (const key of ["CONTEXT", "VERCEL", "VERCEL_ENV"]) {
      expect(code).toMatch(new RegExp(`process\\.env\\.${key}\\b`));
    }
    expect(code).toMatch(/process\.env\.NEXT_PUBLIC_SENTRY_ENVIRONMENT\b/);
    expect(code).not.toMatch(/(?<![.\w])env\.[A-Z]/);
    expect(code).not.toMatch(/NodeJS\.ProcessEnv/);
  });
});
