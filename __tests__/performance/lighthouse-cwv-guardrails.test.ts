/**
 * @vitest-environment node
 */

import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { resolveDefaultTracesSampleRate } from "../../sentry.shared.config";

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(process.cwd(), relPath), "utf8");
}

describe("Lighthouse CWV & Anti-Runaway Billing Guardrails", () => {
  it.each([
    "components/home/HeroSection.tsx",
    "app/explore/experts/components/ExpertsHead.tsx",
    "app/explore/programs/components/ProgramsHead.tsx",
  ])(
    "%s renders its <h1> on the server without Framer Motion or blur animate-blob repaints",
    (hero) => {
      const src = readRepoFile(hero);
      expect(src).toContain("<h1");
      expect(src).not.toContain('"use client"');
      expect(src).not.toContain("framer-motion");
      expect(src).not.toContain("animate-blob");
    },
  );

  it("leaves the below-the-fold BenefitsSection photo lazy", () => {
    const src = readRepoFile("components/home/BenefitsSection.tsx");
    expect(src).toContain('from "next/image"');
    expect(src).not.toContain("priority");
  });

  it("renders native lazy <img> in AvatarImage without Radix eager new Image() preloading", () => {
    const src = readRepoFile("components/ui/avatar.tsx");
    expect(src).toContain('loading = "lazy"');
    expect(src).toContain('decoding = "async"');
    expect(src).not.toContain("@radix-ui/react-avatar");
  });

  it("dynamically imports Sentry on interaction/idle in instrumentation-client.ts instead of bundling eagerly", () => {
    const src = readRepoFile("instrumentation-client.ts");
    expect(src).not.toMatch(/^import\s+.*from\s+["']@sentry\/nextjs["']/m);
    expect(src).not.toMatch(
      /^import\s+.*from\s+["']\.\/sentry\.shared\.config["']/m,
    );
    expect(src).toContain('from "./lib/observability/client-capture"');

    const loader = readRepoFile("lib/observability/client-capture.ts");
    expect(loader).not.toMatch(/^import\s+.*from\s+["']@sentry\/nextjs["']/m);
    expect(loader).not.toMatch(/^import\s+.*sentry\.shared\.config["']/m);
    expect(loader).toContain('import("../../sentry.shared.config")');
    expect(loader).toContain('import("@sentry/nextjs")');
  });

  it("includes all required remote image hostnames in next.config.mjs images.remotePatterns", () => {
    const cfg = readRepoFile("next.config.mjs");
    const requiredHostnames = [
      "lh3.googleusercontent.com",
      "*.supabase.co",
      "avatars.githubusercontent.com",
      "upload.wikimedia.org",
      "img.logo.dev",
      "cdn.jsdelivr.net",
    ];
    for (const host of requiredHostnames) {
      expect(cfg).toContain(`hostname: "${host}"`);
    }
  });

  it("registers dev/placeholder image hosts only outside production builds and serves a local program cover", () => {
    const cfg = readRepoFile("next.config.mjs");
    const gated = cfg.slice(
      cfg.indexOf('process.env.NODE_ENV === "production"\n        ? []'),
    );
    for (const host of [
      "picsum.photos",
      "fastly.picsum.photos",
      "images.unsplash.com",
      "plus.unsplash.com",
    ]) {
      expect(gated).toContain(`hostname: "${host}"`);
    }
    expect(cfg.indexOf('hostname: "picsum.photos"')).toBeGreaterThan(
      cfg.indexOf('process.env.NODE_ENV === "production"\n        ? []'),
    );
    expect(readRepoFile("lib/explore/programs.ts")).not.toContain("picsum");
  });

  it("caps the homepage marquees to two copies of a row instead of nine", () => {
    const marquee = readRepoFile("components/home/Marquee.tsx");
    expect(marquee.match(/^\s*\{children\}$/gm)).toHaveLength(2);
    // The two review rows are halves of one list, never the same reviews again.
    const reviews = readRepoFile("components/home/TestimonialsSection.tsx");
    expect(reviews).toContain("items: cards(quoted.slice(0, half))");
    expect(reviews).toContain("items: cards(quoted.slice(half))");
  });

  it("sets WCAG AA compliant --muted-foreground (40% lightness), static .silver-text, and .cv-auto in app/globals.css", () => {
    const css = readRepoFile("app/globals.css");
    expect(css).toContain("--muted-foreground: 0 0% 40%;");
    expect(css).toContain("content-visibility: auto;");
    expect(css).not.toContain("animation: silver-shimmer");
  });

  describe("resolveDefaultTracesSampleRate", () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origSentryEnv = process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;

    afterEach(() => {
      Object.defineProperty(process.env, "NODE_ENV", {
        value: origNodeEnv,
        configurable: true,
        writable: true,
        enumerable: true,
      });
      if (origSentryEnv === undefined) {
        delete process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
      } else {
        process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = origSentryEnv;
      }
    });

    it("caps production and preview default trace sampling at 0.1 and non-prod at 0.2", () => {
      Object.defineProperty(process.env, "NODE_ENV", {
        value: "production",
        configurable: true,
        writable: true,
        enumerable: true,
      });
      expect(resolveDefaultTracesSampleRate()).toBe(0.1);

      Object.defineProperty(process.env, "NODE_ENV", {
        value: "development",
        configurable: true,
        writable: true,
        enumerable: true,
      });
      process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT = "preview";
      expect(resolveDefaultTracesSampleRate()).toBe(0.1);

      delete process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
      expect(resolveDefaultTracesSampleRate()).toBe(0.2);
    });
  });
});
