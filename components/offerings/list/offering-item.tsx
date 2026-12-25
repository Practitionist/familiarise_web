"use client";

/**
 * Everything one offering shows and does, so the list row and the grid card
 * cannot drift apart: each only arranges these pieces.
 */

import Link from "next/link";
import { useState, type ReactNode } from "react";
import {
  Archive,
  Copy,
  Gift,
  Link2,
  Loader2,
  MoreHorizontal,
  Pencil,
  Trash2,
  Undo2,
  Video,
} from "lucide-react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { RunPhaseBadge } from "@/components/dashboard/RunPhaseBadge";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useToast } from "@/hooks/use-toast";
import { appendExpertShareAttribution } from "@/hooks/useExpertShareHref";
import type { OfferingStat } from "@/lib/offerings/stats";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  batchPhase,
  publicOfferingHref,
  type OfferingRow,
} from "./offering-rows";

const ORG_GOVERNED_HINT = "Managed by your organisation";

const MENU_ITEM = "min-h-10 sm:min-h-0";

export interface OfferingItemProps {
  row: OfferingRow;
  /** Absent for collaborated rows and while the stats read is in flight. */
  stat?: OfferingStat;
  editHref: string | null;
  duplicateHref: string | null;
  /** Signed expert share link whose `?via=<token>` param is appended to owned offering links. */
  shareAttributionHref?: string | null;
  trials?: { href: string };
  /** Where an owned, unscheduled webinar or class gets its times. */
  scheduleHref?: string | null;
  join?: { canJoin: boolean; isJoining: boolean; onJoin: () => void };
  onArchiveToggle?: () => Promise<unknown>;
  onDelete?: () => Promise<unknown>;
  /** False while the expert is unverified (learners can neither open nor book it); null while unknown. */
  listed?: boolean | null;
  /** The clock a batch is judged upcoming, running or finished against. */
  now?: Date;
}

export interface OfferingFact {
  label: string;
  value: ReactNode;
}

/** The chip a published offering shows while learners cannot see it yet. */
const LIVE_ONCE_VERIFIED = {
  label: "Live once verified",
  tone: "caution",
} as const;

function formatStart(date: Date | null): string {
  if (!date) return "Not scheduled yet";
  return date.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

const counted = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** Throws the server's sentence so ConfirmDialog shows it inline. */
async function runOrExplain(action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : "That didn't work. Try again.",
    );
  }
}

export function useOfferingItem({
  row,
  stat,
  editHref,
  duplicateHref,
  shareAttributionHref,
  trials,
  scheduleHref,
  join,
  onArchiveToggle,
  onDelete,
  listed = true,
  now = new Date(),
}: Readonly<OfferingItemProps>) {
  const { toast } = useToast();
  const [confirm, setConfirm] = useState<"archive" | "delete" | null>(null);
  const [restoring, setRestoring] = useState(false);

  const owned = !row.isCollaborated;
  // A share link to a page learners cannot open yet would only 404.
  const baseShareHref =
    listed === true && row.planId && !row.isDraft && !row.isArchived
      ? publicOfferingHref(row.type, row.planId)
      : null;
  // An unknown standing shows no published chip, so neither answer flashes.
  let chip: { label: string; tone: typeof row.status.tone } | null = row.status;
  if (row.status.label === "Published" && listed !== true) {
    chip = listed === false ? LIVE_ONCE_VERIFIED : null;
  }
  let shareHref = baseShareHref;
  if (baseShareHref && owned) {
    shareHref = appendExpertShareAttribution(
      baseShareHref,
      shareAttributionHref,
    );
  }
  const orgGoverned = stat?.orgGoverned ?? false;
  const canDelete = !!onDelete && stat?.canDelete === true;
  const isDevJoin = process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS === "true";

  const copyShareLink = async () => {
    if (!shareHref) return;
    const isAttributed = shareHref !== baseShareHref;
    try {
      await navigator.clipboard.writeText(
        `${window.location.origin}${shareHref}`,
      );
      toast({
        title: "Link copied",
        description: isAttributed
          ? `${row.title} — new learners who first book via your link stay on your personal-link fee rate.`
          : row.title,
      });
    } catch {
      toast({
        title: "Couldn't copy the link",
        description: "Open the public page and copy it from the address bar.",
        variant: "destructive",
      });
    }
  };

  const restore = async () => {
    if (!onArchiveToggle) return;
    setRestoring(true);
    try {
      await onArchiveToggle();
    } catch (error) {
      toast({
        title: "Couldn't restore it",
        description:
          error instanceof Error ? error.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setRestoring(false);
    }
  };

  const archiveItem = onArchiveToggle && (
    <DropdownMenuItem
      className={MENU_ITEM}
      disabled={orgGoverned || restoring}
      onSelect={() => {
        if (row.isArchived) void restore();
        else setConfirm("archive");
      }}
    >
      {row.isArchived ? (
        <Undo2 className="mr-2 h-4 w-4" aria-hidden />
      ) : (
        <Archive className="mr-2 h-4 w-4" aria-hidden />
      )}
      {row.isArchived ? "Restore" : "Archive"}
    </DropdownMenuItem>
  );

  const menu = owned && (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="h-10 w-10 shrink-0 sm:h-9 sm:w-9"
          aria-label={`More actions for ${row.title}`}
        >
          <MoreHorizontal className="h-4 w-4" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {duplicateHref && (
          <DropdownMenuItem asChild className={MENU_ITEM}>
            <Link href={duplicateHref}>
              <Copy className="mr-2 h-4 w-4" aria-hidden />
              Duplicate
            </Link>
          </DropdownMenuItem>
        )}
        {archiveItem &&
          (orgGoverned ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <div>{archiveItem}</div>
                </TooltipTrigger>
                <TooltipContent>{ORG_GOVERNED_HINT}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            archiveItem
          ))}
        {canDelete && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className={`${MENU_ITEM} text-destructive focus:text-destructive`}
              onSelect={() => setConfirm("delete")}
            >
              <Trash2 className="mr-2 h-4 w-4" aria-hidden />
              Delete
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const dialogs = (
    <>
      {onArchiveToggle && (
        <ConfirmDialog
          open={confirm === "archive"}
          onOpenChange={(open) => setConfirm(open ? "archive" : null)}
          title={`Archive “${row.title}”?`}
          description="It stops taking new bookings and leaves the marketplace. Existing bookings are unaffected, and you can restore it any time."
          confirmLabel="Archive"
          onConfirm={() => runOrExplain(onArchiveToggle)}
        />
      )}
      {canDelete && onDelete && (
        <ConfirmDialog
          open={confirm === "delete"}
          onOpenChange={(open) => setConfirm(open ? "delete" : null)}
          title={`Delete “${row.title}”?`}
          description="Nobody has booked or paid for it, so it can be removed for good. This can't be undone."
          confirmLabel="Delete"
          tone="destructive"
          onConfirm={() => runOrExplain(onDelete)}
        />
      )}
    </>
  );

  const phase = batchPhase(row, now);
  // A completed batch already reads "Finished"; it does not need both words.
  const saidByPhase = phase === "finished" && chip?.label === "Completed";
  let statusChip: ReactNode = chip ? (
    <StatusBadge label={chip.label} tone={chip.tone} size="sm" />
  ) : (
    // Holds the chip's place while the standing loads, so nothing shifts.
    <span
      aria-hidden="true"
      data-testid="chip-placeholder"
      className="invisible"
    >
      <StatusBadge label={"\u00a0"} tone="neutral" size="sm" />
    </span>
  );
  if (saidByPhase) statusChip = null;

  const offerFacts: OfferingFact[] = [
    {
      label: "Price",
      value: (
        <span className="font-medium tabular-nums text-foreground">
          {row.priceText}
        </span>
      ),
    },
    { label: "Duration", value: row.durationText },
    ...(row.cadenceText ? [{ label: "Cadence", value: row.cadenceText }] : []),
    ...(row.topicCount > 0
      ? [{ label: "Topics", value: counted(row.topicCount, "topic") }]
      : []),
    ...(row.moduleCount > 0
      ? [{ label: "Modules", value: counted(row.moduleCount, "module") }]
      : []),
  ];

  const isGroup = row.type === "webinar" || row.type === "class";
  const setTimesHref = !row.startsAt ? (scheduleHref ?? null) : null;
  let startText = formatStart(row.startsAt);
  if (phase && row.startsAt) {
    startText = `${phase === "not_started" ? "Starts" : "Started"} ${startText}`;
  }
  const startFact: OfferingFact | null = isGroup
    ? { label: "First session", value: startText }
    : null;
  const seatsFact: OfferingFact | null = row.seats
    ? {
        label: "Seats",
        value: (
          <span className="tabular-nums">
            {row.seats.taken}/{row.seats.capacity} seats
          </span>
        ),
      }
    : null;

  const stats = stat && (
    <>
      <span className="font-medium tabular-nums text-foreground">
        {stat.bookings}
      </span>{" "}
      {stat.bookings === 1 ? "booking" : "bookings"} ·{" "}
      <span className="font-medium tabular-nums text-foreground">
        {formatCurrencyAmount(stat.earningsPaise, "INR")}
      </span>{" "}
      earned
      {/* Stats are kept per plan, not per batch. */}
      {row.batch && " across all batches"}
    </>
  );

  const joinButton = join && (join.canJoin || isDevJoin) && (
    <Button
      className="min-h-10"
      onClick={join.onJoin}
      disabled={join.isJoining}
    >
      {join.isJoining ? (
        <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden />
      ) : (
        <Video className="mr-1.5 h-4 w-4" aria-hidden />
      )}
      {join.canJoin ? "Join" : "Join (Dev)"}
    </Button>
  );
  const editButton = owned && editHref && (
    <Button asChild variant="outline" className="min-h-10">
      <Link href={editHref}>
        <Pencil className="mr-1.5 h-4 w-4" aria-hidden />
        Edit
      </Link>
    </Button>
  );
  const shareButton = shareHref && (
    <Button
      variant="ghost"
      className="min-h-10"
      onClick={() => void copyShareLink()}
    >
      <Link2 className="mr-1.5 h-4 w-4" aria-hidden />
      Share link
    </Button>
  );
  const trialsHref = trials && row.trialEnabled ? trials.href : null;
  const trialsContent = (
    <>
      <Gift className="mr-1.5 h-4 w-4" aria-hidden />
      Trials
    </>
  );
  let trialText: string | null = null;
  if (row.trialEnabled) {
    trialText = row.trialIsFree ? "Free trial" : "Trial available";
  }

  const phaseBadge = phase && <RunPhaseBadge phase={phase} />;

  return {
    statusChip,
    phaseBadge,
    menu,
    dialogs,
    offerFacts,
    startFact,
    seatsFact,
    setTimesHref,
    stats,
    joinButton,
    editButton,
    shareButton,
    trialsHref,
    trialsContent,
    trialText,
  };
}
