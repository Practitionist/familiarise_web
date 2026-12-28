"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Section } from "@/components/dashboard/Section";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { OperatorTimeStack } from "@/lib/time/operator-time";

export const REFUSED_ORPHAN_PAGES_URL =
  "/api/admin/recordings/refused-orphan-pages";

const pageSchema = z.union([
  z.object({
    cursor: z.string(),
    listed: z.number(),
    named: z.number(),
    orphans: z.array(
      z.object({
        key: z.string(),
        lastModified: z.string(),
        ageMs: z.number(),
      }),
    ),
  }),
  z.object({ cursor: z.string(), error: z.string() }),
]);
const reviewSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("unconfigured") }),
  z.object({
    state: z.literal("ready"),
    total: z.number(),
    offset: z.number(),
    limit: z.number(),
    pages: z.array(pageSchema),
  }),
]);
type Review = z.infer<typeof reviewSchema>;
type ReviewedPage = z.infer<typeof pageSchema>;
const outcomeSchema = z.object({
  deleted: z.number(),
  skipped: z.number(),
  failed: z.number(),
});

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const age = (ms: number) =>
  `${Math.floor(ms / DAY_MS)} d ${Math.floor((ms % DAY_MS) / HOUR_MS)} h`;
const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

/** How many files wait for review on the batches read, whether more batches exist, and whether one could not be read. */
function waitingFiles(review: Review | null) {
  if (review?.state !== "ready")
    return { count: 0, more: false, unread: false };
  let count = 0;
  let unread = false;
  for (const page of review.pages) {
    if ("error" in page) unread = true;
    else count += page.orphans.length;
  }
  return { count, more: review.total > review.pages.length, unread };
}

/** "3 storage files have no recording.", or "At least 3 …" when not every batch was read. */
export function waitingFilesLine(waiting: {
  count: number;
  more: boolean;
  unread: boolean;
}): string {
  if (waiting.count === 0) {
    return "Some storage files with no recording could not be checked.";
  }
  const files = plural(waiting.count, "storage file has", "storage files have");
  return `${waiting.more || waiting.unread ? "At least " : ""}${files} no recording.`;
}
/** The offset of the last request's worth of pages that exists. */
const lastOffset = (total: number, limit: number) =>
  total > 0 ? Math.floor((total - 1) / limit) * limit : 0;

/**
 * Storage files that no recording names, which the nightly cleanup left alone.
 * One line while any wait, opening the review: each batch with its old files
 * and a reviewed delete. Nothing renders when none wait.
 */
export function RefusedOrphanPagesPanel({
  canDelete,
}: Readonly<{ canDelete: boolean }>) {
  const [open, setOpen] = useState(false);
  const [offset, setOffset] = useState(0);
  const [review, setReview] = useState<Review | null>(null);
  const [loadError, setLoadError] = useState("");
  // Only the latest request may change the panel; starting one cancels the one before.
  const latest = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    latest.current?.abort();
    const request = new AbortController();
    latest.current = request;
    try {
      const res = await fetch(`${REFUSED_ORPHAN_PAGES_URL}?offset=${offset}`, {
        cache: "no-store",
        signal: request.signal,
      });
      if (!res.ok) throw new Error(String(res.status));
      const next = reviewSchema.parse(await res.json());
      if (request.signal.aborted) return;
      // An offset the shrunk list no longer reaches moves back to its last pages.
      if (
        next.state === "ready" &&
        next.pages.length === 0 &&
        next.offset > 0
      ) {
        setOffset(lastOffset(next.total, next.limit));
        return;
      }
      setReview(next);
      setLoadError("");
    } catch {
      if (request.signal.aborted) return;
      setLoadError(
        "Storage files with no recording could not be loaded. Reload to retry.",
      );
    }
  }, [offset]);
  useEffect(() => {
    void load();
  }, [load]);

  if (loadError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {loadError}
      </p>
    );
  }
  const waiting = waitingFiles(review);
  if (!open) {
    if (waiting.count === 0 && !waiting.unread) return null;
    return (
      <p className="flex flex-wrap items-center gap-2 text-sm">
        {waitingFilesLine(waiting)}
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          Review
        </Button>
      </p>
    );
  }

  return (
    <Section
      variant="card"
      title="Storage files with no recording"
      description="The nightly cleanup deletes nothing from a batch where no recording names any file, or where more than half the files older than 2 days would go. Check these files and delete the ones nobody needs."
      actions={
        <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
          Hide
        </Button>
      }
    >
      {review?.state === "unconfigured" ? (
        <EmptyState
          title="Recording storage is not set up"
          description="There is no recording storage here, so there is nothing to review."
        />
      ) : null}
      {review?.state === "ready" ? (
        <div className="space-y-6">
          {review.pages.length === 0 ? (
            <EmptyState
              title="No files to review"
              description="Every batch has since been cleared."
            />
          ) : null}
          {review.pages.map((page) => (
            <RefusedPage
              key={page.cursor}
              page={page}
              canDelete={canDelete}
              onDone={load}
            />
          ))}
          {review.total > review.limit ? (
            <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
              <span>
                {`Batches ${review.offset + 1}–${review.offset + review.pages.length} of ${review.total}`}
              </span>
              <span className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={review.offset === 0}
                  onClick={() =>
                    setOffset(Math.max(0, review.offset - review.limit))
                  }
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={review.offset + review.pages.length >= review.total}
                  onClick={() => setOffset(review.offset + review.limit)}
                >
                  Next
                </Button>
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </Section>
  );
}

function RefusedPage({
  page,
  canDelete,
  onDone,
}: Readonly<{
  page: ReviewedPage;
  canDelete: boolean;
  onDone: () => Promise<void>;
}>) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [outcome, setOutcome] = useState("");
  const label = page.cursor
    ? `Batch after ${page.cursor}`
    : "First batch of files";

  if ("error" in page) {
    return (
      <div className="space-y-1">
        <p className="text-sm font-medium [overflow-wrap:anywhere]">{label}</p>
        <p role="alert" className="text-sm text-destructive">
          {page.error}
        </p>
      </div>
    );
  }

  const keys = page.orphans.map((o) => o.key);
  // A selection counts only while its file is still listed; a refresh can drop it.
  const chosen = keys.filter((k) => selected.has(k));
  const allSelected = keys.length > 0 && chosen.length === keys.length;
  const toggle = (key: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(key);
    else next.delete(key);
    setSelected(next);
  };

  const remove = async (reason: string) => {
    const res = outcomeSchema.parse(
      await callOpsDoor(REFUSED_ORPHAN_PAGES_URL, {
        cursor: page.cursor,
        keys: chosen,
        reason,
      }),
    );
    setSelected(new Set());
    setOutcome(
      `Deleted ${res.deleted}, skipped ${res.skipped}, failed ${res.failed}.`,
    );
    await onDone();
  };

  return (
    <div className="space-y-2">
      <div>
        <p className="text-sm font-medium [overflow-wrap:anywhere]">{label}</p>
        <p className="text-xs text-muted-foreground">
          {plural(page.listed, "file", "files")} listed, {page.named} named by a
          recording, {page.orphans.length} named by none and older than 2 days.
        </p>
      </div>
      {outcome ? <output className="block text-sm">{outcome}</output> : null}
      {page.orphans.length === 0 ? (
        <EmptyState
          title="Nothing left to delete in this batch"
          description="It stays listed until the nightly cleanup reads this exact batch again, which it may never do once files before it change, or until 20 newer batches replace it. Nothing here needs doing."
        />
      ) : (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                {canDelete ? (
                  <TableHead className="w-8">
                    <Checkbox
                      aria-label="Select all"
                      checked={allSelected}
                      onCheckedChange={(on) =>
                        setSelected(on === true ? new Set(keys) : new Set())
                      }
                    />
                  </TableHead>
                ) : null}
                <TableHead>File</TableHead>
                <TableHead>Last modified</TableHead>
                <TableHead>Age</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {page.orphans.map((o) => (
                <TableRow key={o.key}>
                  {canDelete ? (
                    <TableCell>
                      <Checkbox
                        aria-label={`Select ${o.key}`}
                        checked={selected.has(o.key)}
                        onCheckedChange={(on) => toggle(o.key, on === true)}
                      />
                    </TableCell>
                  ) : null}
                  <TableCell className="font-mono text-xs [overflow-wrap:anywhere]">
                    {o.key}
                  </TableCell>
                  <TableCell>
                    <OperatorTimeStack value={o.lastModified} />
                  </TableCell>
                  <TableCell>{age(o.ageMs)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {canDelete ? (
            <ConfirmDialog
              trigger={
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={chosen.length === 0}
                >
                  Delete selected ({chosen.length})
                </Button>
              }
              title={`Delete ${plural(chosen.length, "file", "files")}?`}
              description={`${plural(chosen.length, "file is", "files are")} deleted from recording storage for good; this cannot be undone. Each file is checked again first and skipped if a recording now names it, it is under 2 days old or it is no longer listed.`}
              confirmLabel="Delete permanently"
              tone="destructive"
              requireReason={{ label: "Reason (kept in the activity log)" }}
              onConfirm={({ reason }) => remove(reason ?? "")}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              Only an admin can delete these files.
            </p>
          )}
        </>
      )}
    </div>
  );
}
