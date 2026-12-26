"use client";

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Upload } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { FieldError } from "@/components/ui/field-error";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import {
  BULK_IMPORT_MAX_ENTRIES,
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

/** "email, name" per line; a header row or blank lines are skipped. Lower case, as the route names an address it did not reach. */
function parseBulkEntries(text: string): Entry[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.split(",").map((part) => part.trim()))
    .filter(([email]) => email?.includes("@"))
    .map(([email, ...rest]) => ({
      email: email.toLowerCase(),
      name: rest.join(",").trim() || email.split("@")[0],
    }));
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
      humanizeOrgError(errorMessageFromBody(body, "Import failed.")),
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

/**
 * Bulk import of learners: the open dialog posts the people without a result again until none are left.
 * Every request of one import carries its id, so nobody is emailed twice (docs/email/README.md).
 */
export function BulkImportDialog({ orgId }: Readonly<{ orgId: string }>) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [running, setRunning] = useState<{
    total: number;
    done: number;
  } | null>(null);
  /** People the last run left without a result; an edit of the box changes only what it says. */
  const [leftover, setLeftover] = useState(0);
  const [edited, setEdited] = useState(false);
  const closedRef = useRef(false);
  const importIdRef = useRef<string | null>(null);
  const queryClient = useQueryClient();
  const entries = parseBulkEntries(text);

  useEffect(
    () => () => {
      closedRef.current = true;
    },
    [],
  );

  const run = async () => {
    closedRef.current = false;
    const importId = (importIdRef.current ??= crypto.randomUUID());
    let pending = entries;
    let sum = progress ?? EMPTY;
    let stalls = 0;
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
        setRunning((r) => r && { ...r, done: r.done + reached });
        if (answer.sendingStop) break;
        stalls = reached > 0 ? 0 : stalls + 1;
        if (stalls > 0) {
          if (answer.inFlight.length === 0 || stalls > MAX_STALLS) break;
          await new Promise((resolve) => setTimeout(resolve, STALL_RETRY_MS));
        }
        if (closedRef.current) break;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed.");
    } finally {
      // Everyone's result is known: the next import is a new one.
      if (pending.length === 0) importIdRef.current = null;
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

  const close = (next: boolean) => {
    setOpen(next);
    if (next) return;
    closedRef.current = true;
    // Whoever has no result yet stays in the box, under the same import.
    if (running || (leftover > 0 && entries.length > 0)) return;
    importIdRef.current = null;
    setLeftover(0);
    setText("");
    setProgress(null);
    setError(null);
  };

  const finished = progress !== null && !running && leftover === 0 && !error;

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Upload className="mr-1 h-4 w-4" /> Bulk import
      </Button>
      <ResponsiveModal open={open} onOpenChange={close}>
        <ResponsiveModalContent className="sm:max-w-lg">
          <ResponsiveModalHeader>
            <ResponsiveModalTitle>Bulk import learners</ResponsiveModalTitle>
            <ResponsiveModalDescription>
              Paste one person per line as &quot;email, name&quot;, up to{" "}
              {BULK_IMPORT_MAX_ENTRIES} at a time. Everyone gets an email
              invitation and joins as a learner when they accept it.
            </ResponsiveModalDescription>
          </ResponsiveModalHeader>
          {progress && <ImportSummary progress={progress} />}
          {running && (
            <p className="text-sm text-muted-foreground" aria-live="polite">
              Importing… {running.done} of {running.total} people done.
            </p>
          )}
          {!finished && !running && (
            <div className="space-y-2">
              <Label htmlFor="bulk-import-entries">People</Label>
              <Textarea
                id="bulk-import-entries"
                rows={8}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setEdited(true);
                }}
                placeholder={
                  "alice@acme.com, Alice Rao\nbob@acme.com, Bob Iyer"
                }
              />
              <p className="text-xs text-muted-foreground">
                {leftover > 0 && !edited
                  ? `${people(leftover)} not reached yet or still being emailed; Import continues with them.`
                  : `${people(entries.length)} ready to import.`}
              </p>
              <FieldError
                message={
                  entries.length > BULK_IMPORT_MAX_ENTRIES
                    ? `Split this into batches of ${BULK_IMPORT_MAX_ENTRIES} or fewer.`
                    : error
                }
              />
            </div>
          )}
          <ResponsiveModalFooter>
            <Button variant="outline" onClick={() => close(false)}>
              {finished ? "Done" : "Cancel"}
            </Button>
            {!finished && (
              <Button
                onClick={() => void run()}
                disabled={
                  running !== null ||
                  entries.length === 0 ||
                  entries.length > BULK_IMPORT_MAX_ENTRIES
                }
              >
                {running ? "Importing…" : "Import"}
              </Button>
            )}
          </ResponsiveModalFooter>
        </ResponsiveModalContent>
      </ResponsiveModal>
    </>
  );
}
