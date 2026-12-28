/**
 * @vitest-environment node
 */

/**
 * The registry is the only job list: the console's job rows and the admin Run
 * door both derive from it, so a new job cannot be missing from either. Each
 * entry also says, in one operator sentence, what the job does.
 */

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { CLEANUP_JOB_BUILDERS } from "@/lib/cron/cleanup-registry";
import { MANUAL_RUN_WORDS } from "@/lib/backoffice/manual-run-words";
import { backgroundJobSchema } from "@/lib/cron/dispatch-background";
import { FINANCIAL_JOB_NAMES } from "@/lib/cron/financial-jobs";
import { JOB_CATEGORIES } from "@/lib/cron/job-categories";
import { systemJobRows } from "@/lib/cron/job-catalog";
import { ITEM_KEYS } from "@/lib/cron/run-outcome";

const ROOT = path.join(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("cleanup registry metadata", () => {
  const slugs = Object.keys(CLEANUP_JOB_BUILDERS);

  it("gives every slug complete meta and lists every slug on the panel", () => {
    for (const [slug, { meta }] of Object.entries(CLEANUP_JOB_BUILDERS)) {
      expect({ slug, ok: meta.title.length > 0 }).toEqual({ slug, ok: true });
      expect(meta.description.length).toBeGreaterThan(0);
      expect(JOB_CATEGORIES).toContain(meta.category);
      expect(["inline", "after"]).toContain(meta.manualRun);
    }
    expect(systemJobRows().map((row) => row.id)).toEqual(slugs);
  });

  it("gives the console one plain sentence per job, on the registry entry itself", () => {
    const rows = new Map(systemJobRows().map((row) => [row.id, row]));
    const JARGON =
      /\b(sweeps?|doors?|ladder|healers?|buckets?|outbox|lease|dead.?letter|novu|stream|cron|consultants?|consultees?)\b/i;
    for (const [slug, { meta }] of Object.entries(CLEANUP_JOB_BUILDERS)) {
      const sentence = meta.operatorDescription;
      // The row carries the registry's sentence, or null for the page to fall back to the name.
      expect(rows.get(slug)?.operatorDescription).toBe(sentence ?? null);
      expect({ slug, title: JARGON.test(meta.title) }).toEqual({
        slug,
        title: false,
      });
      if (sentence === undefined) continue;
      expect({ slug, ok: /^[A-Z][^.]*[^.\s]$/.test(sentence) }).toEqual({
        slug,
        ok: true,
      });
      expect(sentence.length).toBeLessThan(140);
      expect({ slug, jargon: JARGON.test(sentence) }).toEqual({
        slug,
        jargon: false,
      });
    }
    expect(rows.get("appointment-reminders")?.operatorDescription).toBe(
      "Sends session reminders 24 hours, 1 hour and 15 minutes before a session, and tells each host once a day how many people joined",
    );
  });

  it("names a job's run rows on its console row, so its runs and figures are found", () => {
    const rows = new Map(systemJobRows().map((row) => [row.id, row]));
    expect(rows.get("reconcile-refunds")?.jobName).toBe(
      "reconcile-pending-refunds",
    );
    expect(rows.get("ops-digest")?.jobName).toBe("ops-digest");
  });

  it("lets the Run door accept exactly the registry slugs, background jobs included", () => {
    for (const job of backgroundJobSchema.options) {
      expect(slugs).toContain(job);
    }
    const route = read("app/api/admin/system-jobs/run/route.ts");
    // The door resolves through the registry alone; no second hand list survives.
    expect(route).toContain("Object.hasOwn(CLEANUP_JOB_BUILDERS, jobId)");
    expect(route).not.toMatch(/JOB_FUNCTIONS|BACKGROUND_JOBS|SYSTEM_JOBS/);
    expect(read("components/dashboard/SystemJobsPanel.tsx")).not.toMatch(
      /cleanup-registry|SYSTEM_JOBS/,
    );
  });

  it("asks REFUND, PAY or CANCEL for exactly the jobs that can refund, pay or cancel for people", () => {
    expect(MANUAL_RUN_WORDS).toEqual({
      "abandoned-org-top-ups": "REFUND",
      "auto-complete-appointments": "REFUND",
      "drain-vendor-revocations": "REFUND",
      "expire-stale-requests": "REFUND",
      "expire-unpaid-trials": "CANCEL",
      "handle-stuck-payouts": "PAY",
      "maintenance-booking-remediation": "CANCEL",
      "process-payouts": "PAY",
      "reconcile-disputes": "CANCEL",
      "reconcile-orphaned-confirmations": "REFUND",
      "reconcile-orphaned-payments": "REFUND",
      "reconcile-payment-status": "REFUND",
      "reconcile-refunds": "REFUND",
      "reconcile-standalone-purchases": "REFUND",
      "retry-auto-refunds": "REFUND",
      "settle-cancelled-sessions": "REFUND",
      "settle-platform-incidents": "REFUND",
      "support-sla-sweep": "REFUND",
      "sweep-orphaned-topup-captures": "REFUND",
      "sweep-stuck-webhook-events": "REFUND",
    });
    for (const slug of Object.keys(MANUAL_RUN_WORDS)) {
      expect(slugs).toContain(slug);
    }
    // A new money job is either given a word or added here as one that sends and cancels nothing.
    const financial = systemJobRows()
      .filter((row) => FINANCIAL_JOB_NAMES.has(row.jobName))
      .map((row) => row.id)
      .filter((slug) => !Object.hasOwn(MANUAL_RUN_WORDS, slug));
    expect(financial.sort()).toEqual([
      "abandoned-payments",
      "advance-program-cycles",
      "auto-renew-contracts",
      "create-payout-batch",
      "detect-expert-no-shows",
      "dunning",
      "expire-contracts",
      "expire-referral-credits",
      "generate-subscription-invoices",
      "gst-outward-register-export",
      "heal-consumer-invoices",
      "irp-uploader",
      "reconcile-gateway-settlements",
      "reconcile-org-invoice-payments",
      "reconcile-payout-status",
      "release-earnings",
      "settle-invoice-accruals",
      "sweep-abandoned-overage-charges",
      "sync-payment-earnings",
      "timeout-member-overages",
      "vest-referral-credits",
    ]);
  });

  describe("run item counts", () => {
    // Entries with no `summarize` whose core result itself carries a recognised item key.
    const RAW_KEYED = [
      "prune-system-events",
      "advance-program-cycles",
      "auto-renew-contracts",
      "expire-contracts",
      "heal-consumer-invoices",
      "irp-uploader",
      "reconcile-org-invoice-payments",
      "reconcile-sessions",
      "timeout-member-overages",
      "wallet-low-balance",
    ];
    const registry = read("lib/cron/cleanup-registry.ts");
    const blocks = new Map(
      registry
        .split(/ {2}\/\/ @cleanup-twin (\S+)\n/)
        .slice(1)
        .reduce<Array<[string, string]>>((acc, part, i, all) => {
          if (i % 2 === 0) acc.push([part, all[i + 1]]);
          return acc;
        }, []),
    );
    const hasItemKey = (text: string) =>
      ITEM_KEYS.some((key) => new RegExp(`\\b${key}:`).test(text));

    it("gives every job a recognised item key or an items hook", () => {
      const missing = [...blocks]
        .filter(([slug, block]) => {
          if (block.includes("items:")) return false;
          if (block.includes("dispatchBackgroundJob(")) return false;
          if (RAW_KEYED.includes(slug)) return false;
          const summarize = /summarize:[\s\S]*?failureMessage/.exec(block);
          return !(summarize && hasItemKey(summarize[0]));
        })
        .map(([slug]) => slug);
      expect(missing).toEqual([]);
    });

    it("keeps the raw-keyed list to entries with neither summarize nor items", () => {
      expect(blocks.size).toBe(slugs.length);
      for (const slug of RAW_KEYED) {
        const block = blocks.get(slug) ?? "";
        expect(block).not.toMatch(/summarize:|items:/);
      }
    });
  });
});
