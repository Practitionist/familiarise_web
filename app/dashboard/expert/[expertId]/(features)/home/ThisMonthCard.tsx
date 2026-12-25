"use client";

import Link from "next/link";
import { useState } from "react";
import { Check, Copy, Share2 } from "lucide-react";

import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import { formatCurrencyAmount } from "@/utils/formatting";
import { useExpertShareHref } from "@/hooks/useExpertShareHref";
import { useSession } from "@/lib/auth-client";
import { useOfferingsListed } from "@/hooks/useVerificationStatus";
import { SocialShareDialog } from "../reviews/SocialShareDialog";
import { scoreProgressLabel } from "@/lib/reviews-display";
import type {
  TExpertDashboardResponse,
  TPerformanceSnapshot,
} from "@/types/expert-events";

/** Round numbers worth a line of recognition; the next one ahead is shown. */
const MILESTONES = [1, 10, 25, 50, 100, 250, 500, 1000];

/** One motivating line: what was reached and how far the next one is. */
export function milestoneLine(delivered: number): string | null {
  const reached = MILESTONES.findLast((m) => delivered >= m);
  const next = MILESTONES.find((m) => delivered < m);
  if (!reached) return next ? "Your first delivered session is ahead." : null;
  const done = `${reached} ${reached === 1 ? "session" : "sessions"} delivered`;
  return next ? `${done} · ${next - delivered} to ${next}` : done;
}

function Figure({
  label,
  value,
  hint,
  href,
}: Readonly<{ label: string; value: string; hint: string; href: string }>) {
  return (
    <li>
      <Link
        href={href}
        className="flex min-h-[60px] items-center justify-between gap-3 px-4 py-2.5 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5"
      >
        <span className="min-w-0">
          <span className="block text-sm">{label}</span>
          <span className="block text-xs text-muted-foreground">{hint}</span>
        </span>
        <span className="shrink-0 text-xl font-semibold tabular-nums">
          {value}
        </span>
      </Link>
    </li>
  );
}

/** The month in figures. A figure whose read is missing is left out, never shown as zero. */
export function ThisMonthCard({
  expertId,
  sessionsThisMonth,
  sessionsDelivered,
  availablePaise,
  rating,
  responseRate,
}: Readonly<{
  expertId: string;
  sessionsThisMonth: number | null;
  sessionsDelivered: number | null;
  availablePaise: number | null;
  rating?: TPerformanceSnapshot;
  responseRate?: TExpertDashboardResponse["responseRate"];
}>) {
  const base = `/dashboard/expert/${expertId}`;
  const shareHref = useExpertShareHref(expertId);
  const [shareOpen, setShareOpen] = useState(false);

  const milestone =
    sessionsDelivered === null ? null : milestoneLine(sessionsDelivered);
  const reachedMilestone =
    sessionsDelivered === null
      ? undefined
      : MILESTONES.findLast((m) => sessionsDelivered >= m);

  const fullShareUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}${shareHref}`
      : shareHref;
  const sessionWord =
    reachedMilestone === 1 ? "delivered session" : "delivered sessions";
  const milestonePostText = reachedMilestone
    ? `I just crossed ${reachedMilestone} ${sessionWord} mentoring on Familiarise! Book a 1:1 session or join an upcoming cohort with me: ${fullShareUrl}`
    : "";

  const answered = responseRate?.withinTargetPct ?? null;

  return (
    <Panel title="This month">
      <ul className="divide-y divide-border">
        {sessionsThisMonth !== null && (
          <Figure
            label="Sessions"
            value={String(sessionsThisMonth)}
            hint="Delivered since the 1st"
            href={`${base}/appointments?tab=past`}
          />
        )}
        {availablePaise !== null && (
          <Figure
            label="Available"
            value={formatCurrencyAmount(availablePaise, "INR")}
            hint="Ready for your next payout"
            href={`${base}/earnings`}
          />
        )}
        {rating && (
          <Figure
            label="Rating"
            value={rating.publishedRating?.toFixed(1) ?? "None yet"}
            hint={scoreProgressLabel(
              rating.publishedRating,
              rating.ratedReviewerCount,
            )}
            href={`${base}/reviews`}
          />
        )}
        {responseRate && answered !== null && (
          <Figure
            label="Answered in a day"
            value={`${answered}%`}
            hint={`Requests, last 30 days (${responseRate.total} answered)`}
            href={`${base}/requests`}
          />
        )}
      </ul>
      {milestone && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 sm:px-5">
          <p className="text-sm text-muted-foreground">{milestone}</p>
          {reachedMilestone && (
            <Button
              type="button"
              variant="outline"
              onClick={() => setShareOpen(true)}
              className="min-h-10 gap-1.5"
            >
              <Share2 className="h-3.5 w-3.5" aria-hidden />
              Share milestone
            </Button>
          )}
        </div>
      )}

      <SocialShareDialog
        open={shareOpen}
        onOpenChange={setShareOpen}
        title="Share your milestone"
        description="When a buyer first discovers and purchases from you via your shared link (?via=), their relationship with you stays on the reduced personal-link platform fee rate instead of the Marketplace rate."
        postText={milestonePostText}
        shareUrl={fullShareUrl}
        textareaAriaLabel="Milestone social post"
        copyLabel="Copy post & link"
        copiedLabel="Copied post"
      />
    </Panel>
  );
}

/** People book from the public page, so sharing it is one click. */
export function ShareProfilePrompt({
  expertId,
}: Readonly<{ expertId: string }>) {
  const [copied, setCopied] = useState(false);
  const href = `/explore/experts/${expertId}`;
  const shareHref = useExpertShareHref(expertId);
  const { data: session, isPending: sessionPending } = useSession();
  const ownerListed = useOfferingsListed(
    session?.user?.id,
    session?.user?.expertProfileId === expertId,
  );
  // The public page answers 404 until the owner is verified; null while that is unknown.
  const listed = sessionPending ? null : ownerListed;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(
        `${window.location.origin}${shareHref}`,
      );
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <Panel title="Share your page" padded>
      <p className="text-sm text-muted-foreground">
        A buyer who first finds and buys from you through your shared link{" "}
        <span className="whitespace-nowrap">(?via=)</span> books you at the
        personal-link platform fee rate, not the Marketplace rate. Add it to
        your bio, emails and posts.
      </p>
      {listed === false && (
        <p className="mt-2 text-sm font-medium">
          Your page goes live for learners once you are verified.
        </p>
      )}
      {listed === true && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            variant="outline"
            className="min-h-10"
            onClick={() => void copy()}
          >
            {copied ? (
              <Check className="mr-1.5 h-4 w-4" aria-hidden />
            ) : (
              <Copy className="mr-1.5 h-4 w-4" aria-hidden />
            )}
            {copied ? "Copied" : "Copy link"}
          </Button>
          <Button variant="ghost" className="min-h-10" asChild>
            <Link href={href}>Open</Link>
          </Button>
        </div>
      )}
    </Panel>
  );
}
