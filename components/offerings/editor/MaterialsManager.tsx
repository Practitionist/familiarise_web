"use client";

import { useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ExternalLink,
  FileText,
  FolderInput,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import * as z from "zod";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { postJson } from "@/lib/documents/direct-upload";
import { formatFileSize } from "@/lib/documents/document-utils";
import {
  FileActionError,
  friendlyErrorFromResponse,
  friendlyFileError,
} from "@/lib/documents/file-errors";
import {
  FILE_ACCEPT_ATTR,
  FILE_POLICY_HINT,
} from "@/lib/documents/file-policy";
import { materialKeys } from "@/lib/documents/query-keys";
import { getMaterialViewerUrl } from "@/lib/documents/urls";
import {
  addPlanMaterial,
  planMaterialsPath,
  replacePlanMaterial,
  type MaterialPlanKind,
} from "@/lib/plans/material-client";
import {
  allBatchesLabel,
  groupMaterialsByScope,
  scopeFromSelection,
  scopeKey,
  scopeLimit,
  selectionFromScope,
  type MaterialGroup,
  type MaterialScope,
  type ScopeSelection,
} from "@/lib/plans/material-scope";

const MaterialRowSchema = z.object({
  id: z.string(),
  originalName: z.string(),
  fileSize: z.number(),
  mimeType: z.string(),
  description: z.string().nullable(),
  order: z.number(),
  sessionOrdinal: z.number().nullable(),
  classId: z.string().nullable(),
  webinarId: z.string().nullable(),
  isStorageMissing: z.boolean(),
});
export type ManagedMaterial = z.infer<typeof MaterialRowSchema>;

const OrgChangeSchema = z.object({
  action: z.enum(["added", "updated", "removed"]),
  materialId: z.string().nullable(),
  fileName: z.string().nullable(),
  orgName: z.string(),
  actorName: z.string().nullable(),
  at: z.string(),
});
export type OrgMaterialChange = z.infer<typeof OrgChangeSchema>;

const ScopeOptionsSchema = z.object({
  kind: z.enum(["class", "webinar"]),
  sessionCount: z.number().int().nonnegative(),
  sessions: z.array(z.object({ ordinal: z.number(), label: z.string() })),
  batches: z.array(
    z.object({ id: z.string(), label: z.string(), cancelled: z.boolean() }),
  ),
});
type ScopeOptions = z.infer<typeof ScopeOptionsSchema>;

const MaterialsResponseSchema = z.object({
  data: z.array(MaterialRowSchema),
  orgChanges: z.array(OrgChangeSchema).optional(),
  scopeOptions: ScopeOptionsSchema.optional(),
});

async function send(url: string, init: RequestInit): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    throw new FileActionError(friendlyFileError("NETWORK"));
  }
  if (!res.ok) throw new FileActionError(await friendlyErrorFromResponse(res));
}

function typeLabel(mimeType: string, name: string): string {
  const ext = name.includes(".") ? name.split(".").pop()?.toUpperCase() : null;
  if (ext && ext.length <= 5) return ext;
  return mimeType.split("/").pop()?.toUpperCase() ?? "File";
}

const SELECT_CLASS =
  "h-9 w-full rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:w-auto";

/**
 * Where a file goes on a class or webinar plan: the whole offering, or one
 * session for every batch or for one batch. Its value becomes the request's
 * `scope` through `scopeFromSelection`.
 */
export function MaterialScopeControl({
  options,
  value,
  onChange,
  disabled,
  idPrefix,
}: Readonly<{
  options: ScopeOptions;
  value: ScopeSelection;
  onChange: (next: ScopeSelection) => void;
  disabled?: boolean;
  idPrefix: string;
}>) {
  const firstSession = options.sessions[0]?.ordinal ?? null;
  const batchWord = options.kind === "class" ? "batch" : "run";
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      <legend className="text-xs font-medium text-foreground">
        Who gets these files
      </legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <label className="inline-flex items-center gap-1.5">
          <input
            type="radio"
            name={`${idPrefix}-scope`}
            checked={value.kind === "whole"}
            onChange={() => onChange({ kind: "whole" })}
          />
          Whole offering
        </label>
        <label className="inline-flex items-center gap-1.5">
          <input
            type="radio"
            name={`${idPrefix}-scope`}
            checked={value.kind === "session"}
            disabled={firstSession === null}
            onChange={() =>
              firstSession !== null &&
              onChange({
                kind: "session",
                ordinal: firstSession,
                batchId: null,
              })
            }
          />
          One session
        </label>
      </div>
      {firstSession === null && (
        <p className="text-xs text-muted-foreground">
          This offering has no sessions yet, so files go to the whole offering.
        </p>
      )}
      {value.kind === "session" && (
        <div className="flex flex-col gap-2 sm:flex-row">
          <label className="space-y-1 text-xs text-muted-foreground">
            <span className="block">Session</span>
            <select
              className={SELECT_CLASS}
              value={value.ordinal}
              onChange={(e) =>
                onChange({ ...value, ordinal: Number(e.target.value) })
              }
            >
              {options.sessions.map((s) => (
                <option key={s.ordinal} value={s.ordinal}>
                  {s.label}
                </option>
              ))}
              {value.ordinal > options.sessionCount && (
                <option value={value.ordinal}>
                  Session {value.ordinal} (no longer scheduled)
                </option>
              )}
            </select>
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">
            <span className="block">
              {options.kind === "class" ? "Batch" : "Run"}
            </span>
            <select
              className={SELECT_CLASS}
              value={value.batchId ?? ""}
              onChange={(e) =>
                onChange({ ...value, batchId: e.target.value || null })
              }
            >
              <option value="">{allBatchesLabel(options.kind)}</option>
              {options.batches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.cancelled ? `${b.label} (cancelled)` : b.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {value.kind === "session" && options.batches.length === 0 && (
        <p className="text-xs text-muted-foreground">
          No {batchWord} is scheduled yet; the file will reach every {batchWord}{" "}
          you add later.
        </p>
      )}
    </fieldset>
  );
}

/**
 * Add, rename, describe, reorder, replace, move and delete a plan's materials,
 * grouped by scope on a class or webinar plan. Used by the offering editor and
 * by an organisation's Catalog › Materials.
 */
export function MaterialsManager({
  kind,
  planId,
  annotate,
  footer,
  onChanged,
}: Readonly<{
  kind: MaterialPlanKind;
  planId: string;
  /** An extra line per material, from the organisation's change trail. */
  annotate?: (materialId: string, changes: OrgMaterialChange[]) => ReactNode;
  /** Shown under the list, e.g. files the organisation removed. */
  footer?: (changes: OrgMaterialChange[], liveIds: Set<string>) => ReactNode;
  onChanged?: () => void;
}>) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const addInput = useRef<HTMLInputElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const [replacing, setReplacing] = useState<string | null>(null);
  const [editing, setEditing] = useState<{
    id: string;
    name: string;
    description: string;
  } | null>(null);
  const [moving, setMoving] = useState<{
    id: string;
    selection: ScopeSelection;
  } | null>(null);
  const [deleting, setDeleting] = useState<ManagedMaterial | null>(null);
  const [target, setTarget] = useState<ScopeSelection>({ kind: "whole" });
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [lastFailure, setLastFailure] = useState<string | null>(null);
  const key = materialKeys.offering(kind, planId);

  const { data, isPending, isError, refetch } = useQuery({
    queryKey: key,
    queryFn: async () => {
      const res = await fetch(planMaterialsPath(kind, planId));
      if (!res.ok) {
        throw new FileActionError(await friendlyErrorFromResponse(res));
      }
      const parsed = MaterialsResponseSchema.safeParse(await res.json());
      if (!parsed.success) {
        throw new FileActionError(friendlyFileError("SERVER_ERROR"));
      }
      return parsed.data;
    },
  });
  const options = data?.scopeOptions ?? null;

  const done = (title: string) => {
    setLastFailure(null);
    toast({ title });
    void queryClient.invalidateQueries({ queryKey: key });
    onChanged?.();
  };
  const fail = (error: unknown) => {
    const copy =
      error instanceof FileActionError
        ? { title: error.title, description: error.message }
        : friendlyFileError("SERVER_ERROR");
    setLastFailure(copy.description);
    toast({ ...copy, variant: "destructive" });
    void queryClient.invalidateQueries({ queryKey: key });
  };
  const scopeFor = (selection: ScopeSelection) =>
    options ? scopeFromSelection(options.kind, selection) : null;

  const add = useMutation({
    mutationFn: async (files: File[]) => {
      const scope = scopeFor(target);
      setProgress({ done: 0, total: files.length });
      for (const [index, file] of files.entries()) {
        await addPlanMaterial({ kind, planId, file, scope });
        setProgress({ done: index + 1, total: files.length });
      }
    },
    onSuccess: () => done("Files added"),
    onError: fail,
    onSettled: () => setProgress(null),
  });
  const replace = useMutation({
    mutationFn: (args: { materialId: string; file: File }) =>
      replacePlanMaterial({ kind, planId, ...args }),
    onSuccess: () => done("File replaced"),
    onError: fail,
    onSettled: () => setReplacing(null),
  });
  const update = useMutation({
    mutationFn: (args: { id: string; body: Record<string, unknown> }) =>
      send(`/api/plans/materials/${encodeURIComponent(args.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args.body),
      }),
    onSuccess: (_data, args) => {
      if ("scope" in args.body) {
        setMoving(null);
        done("File moved");
      } else {
        setEditing(null);
        done("Saved");
      }
    },
    onError: fail,
  });
  const reorder = useMutation({
    mutationFn: (args: { orderedIds: string[]; scope: MaterialScope | null }) =>
      postJson(
        `${planMaterialsPath(kind, planId)}/order`,
        args.scope ? args : { orderedIds: args.orderedIds },
        "PUT",
      ).then(() => undefined),
    onSuccess: () => done("Order saved"),
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      send(`/api/plans/materials/${encodeURIComponent(id)}`, {
        method: "DELETE",
      }),
    onSuccess: () => done("File deleted"),
    onError: fail,
  });

  if (isPending) {
    return <p className="text-sm text-muted-foreground">Loading materials…</p>;
  }
  if (isError) {
    return (
      <div className="space-y-1 text-sm text-muted-foreground">
        <p>Couldn&apos;t load the materials for this offering.</p>
        <Button size="sm" variant="outline" onClick={() => void refetch()}>
          Retry
        </Button>
      </div>
    );
  }

  const rows = data.data;
  const changes = data.orgChanges ?? [];
  const groups = groupMaterialsByScope(rows, options);
  const move = (
    group: MaterialGroup<ManagedMaterial>,
    index: number,
    delta: -1 | 1,
  ) => {
    const ids = group.rows.map((m) => m.id);
    const to = index + delta;
    if (to < 0 || to >= ids.length) return;
    [ids[index], ids[to]] = [ids[to]!, ids[index]!];
    reorder.mutate({ orderedIds: ids, scope: group.scope });
  };
  const busy =
    add.isPending ||
    replace.isPending ||
    update.isPending ||
    reorder.isPending ||
    remove.isPending;
  const targetKey = scopeKey(scopeFor(target));
  const targetGroup = groups.find((g) => g.key === targetKey);
  const targetLimit = scopeLimit(scopeFor(target));
  const targetFull = (targetGroup?.rows.length ?? 0) >= targetLimit;

  const renderRow = (
    m: ManagedMaterial,
    index: number,
    group: MaterialGroup<ManagedMaterial>,
  ) => (
    <li key={m.id} className="space-y-2 p-3 text-sm">
      {editing?.id === m.id ? (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (editing.name.trim()) {
              update.mutate({
                id: editing.id,
                body: {
                  originalName: editing.name.trim(),
                  description: editing.description.trim() || null,
                },
              });
            }
          }}
        >
          <Input
            aria-label="File name"
            value={editing.name}
            maxLength={200}
            onChange={(e) => setEditing({ ...editing, name: e.target.value })}
          />
          <Input
            aria-label="Description"
            placeholder="Description (optional)"
            value={editing.description}
            maxLength={500}
            onChange={(e) =>
              setEditing({ ...editing, description: e.target.value })
            }
          />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              Save
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setEditing(null)}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex items-start gap-3">
          <FileText
            className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{m.originalName}</p>
            <p className="text-xs text-muted-foreground">
              {typeLabel(m.mimeType, m.originalName)} ·{" "}
              {formatFileSize(m.fileSize)}
            </p>
            {m.isStorageMissing && (
              <p className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
                <AlertTriangle className="h-3 w-3" aria-hidden />
                File missing. Nobody can open it until you replace it.
              </p>
            )}
            {m.description && (
              <p className="break-words text-xs text-muted-foreground">
                {m.description}
              </p>
            )}
            {annotate?.(m.id, changes)}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-0.5">
            {!m.isStorageMissing && (
              <Button asChild size="sm" variant="ghost" className="h-7 px-2">
                <a
                  href={getMaterialViewerUrl(m.id)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open
                  <ExternalLink className="ml-1 h-3 w-3" aria-hidden />
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0"
              aria-label={`Move ${m.originalName} up`}
              disabled={busy || index === 0}
              onClick={() => move(group, index, -1)}
            >
              <ArrowUp className="h-3.5 w-3.5" aria-hidden />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0"
              aria-label={`Move ${m.originalName} down`}
              disabled={busy || index === group.rows.length - 1}
              onClick={() => move(group, index, 1)}
            >
              <ArrowDown className="h-3.5 w-3.5" aria-hidden />
            </Button>
            {options && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 w-7 p-0"
                aria-label={`Change who gets ${m.originalName}`}
                disabled={busy}
                onClick={() =>
                  setMoving({
                    id: m.id,
                    selection: selectionFromScope(group.scope),
                  })
                }
              >
                <FolderInput className="h-3.5 w-3.5" aria-hidden />
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0"
              aria-label={`Rename ${m.originalName}`}
              disabled={busy}
              onClick={() =>
                setEditing({
                  id: m.id,
                  name: m.originalName,
                  description: m.description ?? "",
                })
              }
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0"
              aria-label={`Replace ${m.originalName}`}
              disabled={busy}
              onClick={() => {
                setReplacing(m.id);
                replaceInput.current?.click();
              }}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${replacing === m.id && replace.isPending ? "animate-spin" : ""}`}
                aria-hidden
              />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 w-7 p-0 text-destructive"
              aria-label={`Delete ${m.originalName}`}
              disabled={busy}
              onClick={() => setDeleting(m)}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden />
            </Button>
          </div>
        </div>
      )}
      {options && moving?.id === m.id && (
        <form
          className="space-y-2 rounded-md border bg-muted/30 p-2"
          onSubmit={(e) => {
            e.preventDefault();
            update.mutate({
              id: m.id,
              body: {
                scope: scopeFromSelection(options.kind, moving.selection),
              },
            });
          }}
        >
          <MaterialScopeControl
            options={options}
            value={moving.selection}
            onChange={(selection) => setMoving({ id: m.id, selection })}
            disabled={busy}
            idPrefix={`move-${m.id}`}
          />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              {update.isPending ? "Moving…" : "Move file"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setMoving(null)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </li>
  );

  return (
    <div className="space-y-3">
      {options && (
        <MaterialScopeControl
          options={options}
          value={target}
          onChange={setTarget}
          disabled={busy}
          idPrefix="add"
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">{FILE_POLICY_HINT}</p>
        <Button
          type="button"
          size="sm"
          disabled={busy || targetFull}
          onClick={() => addInput.current?.click()}
        >
          <Upload className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          {progress
            ? progress.total > 1
              ? `Uploading ${Math.min(progress.done + 1, progress.total)} of ${progress.total}…`
              : "Uploading…"
            : "Add files"}
        </Button>
        <input
          ref={addInput}
          type="file"
          multiple
          accept={FILE_ACCEPT_ATTR}
          className="sr-only"
          aria-label="Add files"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (files.length > 0) add.mutate(files);
          }}
        />
        <input
          ref={replaceInput}
          type="file"
          accept={FILE_ACCEPT_ATTR}
          className="sr-only"
          aria-label="Choose a replacement file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file && replacing)
              replace.mutate({ materialId: replacing, file });
          }}
        />
      </div>
      {targetFull && (
        <p className="text-xs text-muted-foreground">
          {targetGroup?.label ?? "This scope"} already has {targetLimit} files,
          the most it can hold. Remove one or choose another session.
        </p>
      )}
      {lastFailure && !busy && (
        <p
          role="alert"
          className="flex items-center gap-1 text-xs text-destructive"
        >
          <AlertTriangle className="h-3 w-3" aria-hidden />
          {lastFailure}
        </p>
      )}

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {options
            ? "No materials are attached to this offering yet. Add files for the whole offering or for one session."
            : "No materials are attached to this offering yet."}
        </p>
      ) : (
        groups
          .filter((g) => g.rows.length > 0 || !g.scope)
          .map((group) => (
            <section
              key={group.key}
              aria-label={group.label}
              className="space-y-1.5"
            >
              <h4 className="flex flex-wrap items-baseline gap-x-2 text-xs font-semibold text-foreground">
                {options ? group.label : "Files"}
                <span className="font-normal tabular-nums text-muted-foreground">
                  {group.rows.length} of {group.limit}
                </span>
                {!group.scheduled && (
                  <span className="font-normal text-amber-700 dark:text-amber-400">
                    · Session no longer scheduled
                  </span>
                )}
              </h4>
              {!group.scheduled && (
                <p className="text-xs text-muted-foreground">
                  This offering has fewer sessions now, so learners don&apos;t
                  see these files. Move them to a scheduled session or delete
                  them.
                </p>
              )}
              {group.rows.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No files for the whole offering yet.
                </p>
              ) : (
                <ul className="divide-y rounded-md border">
                  {group.rows.map((m, index) => renderRow(m, index, group))}
                </ul>
              )}
            </section>
          ))
      )}

      {footer?.(changes, new Set(rows.map((m) => m.id)))}

      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete {deleting?.originalName}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Buyers of this offering will no longer see this file.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleting) remove.mutate(deleting.id);
                setDeleting(null);
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
