"use client";

/**
 * Import learners from a file or a pasted list. The open page posts the people
 * without a result again until none are left; every request of one import
 * carries its id, so nobody is emailed twice (docs/email/README.md).
 */
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field-error";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import {
  BULK_IMPORT_MAX_ENTRIES,
  BulkImportEntrySchema,
  BulkImportResponseSchema,
  type BulkImportResponse,
} from "@/schemas/organizations";

interface Entry {
  email: string;
  name: string;
}

/** What every request of one import did, added up; an entry counts once its result is known. */
interface Progress {
  invited: number;
  failures: { email: string; error?: string }[];
  notSent: number;
  dailyLimited: number;
  dailyLimitFreesAt: string | null;
  pausedUntil: string | null;
}

const EMPTY: Progress = {
  invited: 0,
  failures: [],
  notSent: 0,
  dailyLimited: 0,
  dailyLimitFreesAt: null,
  pausedUntil: null,
};

/** The pause before asking again about a first entry still being sent, and how many pauses without progress. */
export const STALL_RETRY_MS = 5_000;
export const MAX_STALLS = 4;

/** One line of the box: who it names, and whether it can be invited. */
interface Line extends Entry {
  ready: boolean;
}

/** "email, name" per line; a header row and blank lines are skipped. Lower case, as the route names an address it did not reach. */
function parseLines(text: string): Line[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.split(",").map((part) => part.trim()))
    .filter(
      ([first], index) => first && !(index === 0 && /^e-?mail/i.test(first)),
    )
    .map(([first, ...rest]) => {
      const email = first.toLowerCase();
      const name = rest.join(",").trim() || email.split("@")[0];
      const ready = BulkImportEntrySchema.safeParse({ email, name }).success;
      return { email, name, ready };
    });
}

const asLines = (entries: Entry[]) =>
  entries.map((e) => `${e.email}, ${e.name}`).join("\n");

const people = (n: number) => (n === 1 ? "1 person" : `${n} people`);
const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString() : "later";

async function postImport(
  orgId: string,
  importId: string,
  entries: Entry[],
): Promise<BulkImportResponse> {
  const res = await fetch(`/api/organizations/${orgId}/members/bulk-import`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ importId, entries }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(
      humanizeOrgError(
        errorMessageFromBody(
          body,
          "The import didn’t go through. Please try again.",
        ),
      ),
    );
  }
  return BulkImportResponseSchema.parse(body);
}

function addAnswer(p: Progress, a: BulkImportResponse): Progress {
  const delivered = (d: string) =>
    a.results.filter((r) => r.delivery === d).length;
  return {
    invited: p.invited + a.invited,
    failures: [...p.failures, ...a.results.filter((r) => !r.ok)],
    notSent: p.notSent + delivered("not_sent"),
    dailyLimited: p.dailyLimited + delivered("daily_limit"),
    dailyLimitFreesAt: a.dailyLimit?.freesAt ?? p.dailyLimitFreesAt,
    pausedUntil: a.sendingStop?.until ?? p.pausedUntil,
  };
}

function ImportSummary({ progress }: Readonly<{ progress: Progress }>) {
  const { invited, failures, notSent, dailyLimited } = progress;
  return (
    <div className="space-y-2 text-sm">
      <p>
        Invited {invited}
        {failures.length > 0
          ? `; ${failures.length} could not be invited.`
          : "."}
      </p>
      {dailyLimited > 0 && (
        <p>
          {dailyLimited} invitation emails were not sent: this organization
          reached its daily limit. They show as Not sent under Invitations; use
          Send all unsent after {when(progress.dailyLimitFreesAt)}.
        </p>
      )}
      {notSent > 0 && (
        <p>
          {notSent} invitation emails were not sent. They show as Not sent under
          Invitations, where you can send them again.
        </p>
      )}
      {progress.pausedUntil && (
        <p role="alert">
          Email sending is paused until {when(progress.pausedUntil)}.
        </p>
      )}
      {failures.length > 0 && (
        <ul className="max-h-40 space-y-1 overflow-y-auto text-xs text-muted-foreground">
          {failures.map((f) => (
            <li key={f.email}>
              {f.email}: {humanizeOrgError(f.error ?? "Not invited")}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** What an import left behind, kept while the person is elsewhere in the app. */
interface Draft {
  text: string;
  importId: string | null;
  progress: Progress | null;
  /** People the last run left without a result. */
  leftover: number;
}
const BLANK: Draft = { text: "", importId: null, progress: null, leftover: 0 };
const drafts = new Map<string, Draft>();

/** How many lines are listed before the rest are only counted. */
const SHOWN = 50;

export function ImportPeople({ orgId }: Readonly<{ orgId: string }>) {
  const [kept] = useState(() => drafts.get(orgId) ?? BLANK);
  const [text, setText] = useState(kept.text);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(kept.progress);
  const [running, setRunning] = useState<{
    total: number;
    done: number;
  } | null>(null);
  // An edit of the box changes only what it says about who is left.
  const [leftover, setLeftover] = useState(kept.leftover);
  const [edited, setEdited] = useState(false);
  const leftRef = useRef(false);
  const importIdRef = useRef(kept.importId);
  const queryClient = useQueryClient();
  const lines = parseLines(text);
  const entries = lines
    .filter((l) => l.ready)
    .map(({ email, name }) => ({ email, name }));
  const toFix = lines.length - entries.length;
  const back = `/dashboard/organization/${orgId}/members`;

  useEffect(() => {
    leftRef.current = false;
    return () => {
      leftRef.current = true;
    };
  }, []);

  const run = async () => {
    const importId = (importIdRef.current ??= crypto.randomUUID());
    let pending = entries;
    let sum = progress ?? EMPTY;
    let stalls = 0;
    const keep = () =>
      drafts.set(orgId, {
        text: asLines(pending),
        importId: pending.length ? importId : null,
        progress: pending.length ? sum : null,
        leftover: pending.length,
      });
    keep();
    setError(null);
    setRunning({ total: pending.length, done: 0 });
    try {
      while (pending.length > 0) {
        const answer = await postImport(orgId, importId, pending);
        sum = addAnswer(sum, answer);
        setProgress(sum);
        const left = new Set([...answer.inFlight, ...answer.notReached]);
        const reached = pending.length - left.size;
        pending = pending.filter((e) => left.has(e.email));
        keep();
        setRunning((r) => r && { ...r, done: r.done + reached });
        if (answer.sendingStop) break;
        stalls = reached > 0 ? 0 : stalls + 1;
        if (stalls > 0) {
          if (answer.inFlight.length === 0 || stalls > MAX_STALLS) break;
          await new Promise((resolve) => setTimeout(resolve, STALL_RETRY_MS));
        }
        if (leftRef.current) break;
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "The import didn’t go through. Please try again.",
      );
    } finally {
      // Everyone's result is known: the next import is a new one.
      if (pending.length === 0) {
        importIdRef.current = null;
        drafts.delete(orgId);
      } else {
        keep();
      }
      setRunning(null);
      setLeftover(pending.length);
      setEdited(false);
      setText(asLines(pending));
      void queryClient.invalidateQueries({ queryKey: ["org-members", orgId] });
      void queryClient.invalidateQueries({
        queryKey: ["org-invitations", orgId],
      });
    }
  };

  const change = (next: string) => {
    setText(next);
    setEdited(true);
  };
  const readFile = async (file: File | undefined) => {
    if (file) change((await file.text()).trim());
  };

  const finished = progress !== null && !running && leftover === 0 && !error;

  return (
    <>
      <DashboardHeader
        title="Import people"
        description="Everyone in the file is invited as a member who learns."
        back={{ href: back, label: "Members" }}
      />
      <DashboardContent>
        {progress && (
          <Panel title="Result" padded>
            <ImportSummary progress={progress} />
          </Panel>
        )}
        {running && (
          <p className="text-sm text-muted-foreground" aria-live="polite">
            Importing… {running.done} of {running.total} people done.
          </p>
        )}
        {!finished && !running && (
          <>
            <Panel title="1. Your list" padded>
              <div className="grid gap-4 md:grid-cols-2">
                <label className="flex min-h-36 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-muted-foreground/40 p-4 text-center text-sm focus-within:ring-2 focus-within:ring-ring hover:bg-muted/50">
                  <span className="font-semibold">Choose a CSV file</span>
                  <span className="text-[13px] text-muted-foreground">
                    Two columns, email and name. Up to {BULK_IMPORT_MAX_ENTRIES}{" "}
                    people.
                  </span>
                  <input
                    type="file"
                    accept=".csv,.txt,text/csv,text/plain"
                    className="sr-only"
                    onChange={(e) => {
                      void readFile(e.target.files?.[0]);
                      e.target.value = "";
                    }}
                  />
                </label>
                <div className="space-y-1.5">
                  <Label htmlFor="import-lines">Or paste them</Label>
                  <Textarea
                    id="import-lines"
                    rows={6}
                    value={text}
                    onChange={(e) => change(e.target.value)}
                    placeholder={
                      "alice@acme.com, Alice Rao\nbob@acme.com, Bob Iyer"
                    }
                  />
                  <p className="text-[13px] text-muted-foreground">
                    {leftover > 0 && !edited
                      ? `${people(leftover)} not reached yet or still being emailed; Invite continues with them.`
                      : `${people(entries.length)} ready to import.`}
                  </p>
                  <FieldError
                    message={
                      entries.length > BULK_IMPORT_MAX_ENTRIES
                        ? `Split this into lists of ${BULK_IMPORT_MAX_ENTRIES} or fewer.`
                        : error
                    }
                  />
                </div>
              </div>
            </Panel>
            {lines.length > 0 && (
              <Panel
                title="2. Check them"
                count={`${entries.length} ready${toFix ? `, ${toFix} to fix` : ""}`}
              >
                <PanelRows>
                  {[...lines]
                    .sort((a, b) => Number(a.ready) - Number(b.ready))
                    .slice(0, SHOWN)
                    .map((l, i) => (
                      <PanelRow
                        key={`${l.email}-${i}`}
                        title={<span className="break-all">{l.email}</span>}
                        detail={
                          l.ready
                            ? l.name
                            : `${l.name} · the email address isn’t complete`
                        }
                        status={
                          <StatusBadge
                            label={l.ready ? "Ready" : "Needs fixing"}
                            tone={l.ready ? "success" : "critical"}
                          />
                        }
                      />
                    ))}
                </PanelRows>
                {lines.length > SHOWN && (
                  <p className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
                    {lines.length - SHOWN} more are not listed.
                  </p>
                )}
              </Panel>
            )}
          </>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border py-3">
          <Button asChild variant="ghost" className="min-h-10">
            <Link href={finished ? `${back}?tab=invitations` : back}>
              {finished ? "See invitations" : "Cancel"}
            </Link>
          </Button>
          {!finished && (
            <Button
              className="min-h-10"
              onClick={() => void run()}
              disabled={
                running !== null ||
                entries.length === 0 ||
                entries.length > BULK_IMPORT_MAX_ENTRIES
              }
            >
              {running && "Importing…"}
              {!running &&
                (entries.length > 0
                  ? `Invite ${people(entries.length)}`
                  : "Invite people")}
            </Button>
          )}
        </div>
      </DashboardContent>
    </>
  );
}
