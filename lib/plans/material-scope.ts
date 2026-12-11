import * as z from "zod";

/**
 * Where a plan material sits: the whole offering, one session of every batch
 * (`sessionOrdinal`), or one session of one batch (`sessionOrdinal` plus a
 * class or webinar id). Shared by the routes, the readers and the editor.
 */

/** Files per offering outside any session. */
export const WHOLE_OFFERING_MATERIAL_LIMIT = 25;
/** Files per session scope: one ordinal, for every batch or for one batch. */
export const SESSION_MATERIAL_LIMIT = 10;
/** A webinar run is one session, so its only ordinal is 1. */
export const WEBINAR_SESSION_COUNT = 1;

export const MaterialScopeSchema = z
  .object({
    sessionOrdinal: z.number().int().positive(),
    classId: z.string().trim().min(1).optional(),
    webinarId: z.string().trim().min(1).optional(),
  })
  .strict()
  .refine((s) => !(s.classId && s.webinarId), {
    message: "A scope names a class or a webinar, not both",
  });
export type MaterialScope = z.infer<typeof MaterialScopeSchema>;

/** A session file past its plan's session count: hosts see it as no longer scheduled, learners do not see it. */
export function sessionNoLongerScheduled(
  sessionOrdinal: number | null,
  sessionCount: number,
): boolean {
  return sessionOrdinal !== null && sessionOrdinal > sessionCount;
}

/** The scope columns as a row carries them. */
interface MaterialScopeFields {
  sessionOrdinal: number | null;
  classId: string | null;
  webinarId: string | null;
}

export function scopeOf(row: MaterialScopeFields): MaterialScope | null {
  if (row.sessionOrdinal === null) return null;
  return {
    sessionOrdinal: row.sessionOrdinal,
    ...(row.classId ? { classId: row.classId } : {}),
    ...(row.webinarId ? { webinarId: row.webinarId } : {}),
  };
}

/** The columns a scope writes; null clears every one (whole offering). */
export function scopeColumns(scope: MaterialScope | null): MaterialScopeFields {
  return {
    sessionOrdinal: scope?.sessionOrdinal ?? null,
    classId: scope?.classId ?? null,
    webinarId: scope?.webinarId ?? null,
  };
}

/** One stable string per scope, for grouping and React keys. */
export function scopeKey(scope: MaterialScope | null): string {
  if (!scope) return "whole";
  const batch = scope.classId ?? scope.webinarId;
  return batch
    ? `session:${scope.sessionOrdinal}:batch:${batch}`
    : `session:${scope.sessionOrdinal}`;
}

export function scopeLimit(scope: MaterialScope | null): number {
  return scope ? SESSION_MATERIAL_LIMIT : WHOLE_OFFERING_MATERIAL_LIMIT;
}

/** "Session 2 · Pricing basics", or "Session 2" when the curriculum has no item at that order. */
export function sessionLabel(ordinal: number, title?: string | null): string {
  const named = title?.trim();
  return named ? `Session ${ordinal} · ${named}` : `Session ${ordinal}`;
}

/** The curriculum title for an ordinal; class curriculum `order` starts at 1, like session ordinals. */
export function curriculumTitle(
  ordinal: number,
  contents: readonly { order: number; title: string }[],
): string | null {
  return contents.find((c) => c.order === ordinal)?.title ?? null;
}

const DAY = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "Asia/Kolkata",
});

export type SessionPlanKind = "class" | "webinar";

/** A batch has no label column, so it is named by when it starts. */
export function batchLabel(
  kind: SessionPlanKind,
  startsAt: Date | string | null,
  now: Date = new Date(),
): string {
  if (!startsAt) {
    return kind === "class"
      ? "Batch with no start date yet"
      : "Run with no date yet";
  }
  const at = new Date(startsAt);
  const day = DAY.format(at);
  if (kind === "webinar") return `Run on ${day}`;
  return at.getTime() <= now.getTime()
    ? `Batch that started ${day}`
    : `Batch starting ${day}`;
}

/** The every-batch half of a session scope's name. */
export function allBatchesLabel(kind: SessionPlanKind): string {
  return kind === "class" ? "All batches" : "All runs";
}

/** A scope in words: "Whole offering", "Session 2 · All batches", "Session 2 · Batch that started 3 Oct". */
export function scopeLabel(
  kind: SessionPlanKind | null,
  scope: MaterialScope | null,
  names: { session?: string | null; batch?: string | null } = {},
): string {
  if (!scope || !kind) return "Whole offering";
  // `names.session` is a full session label, as `sessionLabel` builds it.
  const session = names.session ?? sessionLabel(scope.sessionOrdinal);
  const batch =
    scope.classId || scope.webinarId
      ? (names.batch ?? (kind === "class" ? "One batch" : "One run"))
      : allBatchesLabel(kind);
  return `${session} · ${batch}`;
}

/** What the editor's scope control holds before it becomes a request. */
export type ScopeSelection =
  | { kind: "whole" }
  | { kind: "session"; ordinal: number; batchId: string | null };

/** The request's `scope` for a selection on a class or webinar plan; null is the whole offering. */
export function scopeFromSelection(
  planKind: SessionPlanKind,
  selection: ScopeSelection,
): MaterialScope | null {
  if (selection.kind === "whole") return null;
  if (!selection.batchId) return { sessionOrdinal: selection.ordinal };
  return planKind === "class"
    ? { sessionOrdinal: selection.ordinal, classId: selection.batchId }
    : { sessionOrdinal: selection.ordinal, webinarId: selection.batchId };
}

export function selectionFromScope(
  scope: MaterialScope | null,
): ScopeSelection {
  if (!scope) return { kind: "whole" };
  return {
    kind: "session",
    ordinal: scope.sessionOrdinal,
    batchId: scope.classId ?? scope.webinarId ?? null,
  };
}

/** A session plan's sessions and batches as the editor names them. */
interface ScopeNames {
  kind: SessionPlanKind;
  sessionCount: number;
  sessions: readonly { ordinal: number; label: string }[];
  batches: readonly { id: string; label: string }[];
}

export interface MaterialGroup<T> {
  key: string;
  scope: MaterialScope | null;
  label: string;
  limit: number;
  /** False for a session past the plan's session count: learners do not see its files. */
  scheduled: boolean;
  rows: T[];
}

/**
 * Rows grouped by scope, whole offering first, then by session ordinal with
 * every-batch files before each batch's; each group keeps its rows' order.
 */
export function groupMaterialsByScope<
  T extends MaterialScopeFields & { order: number },
>(rows: readonly T[], names: ScopeNames | null): MaterialGroup<T>[] {
  const whole: MaterialGroup<T> = {
    key: scopeKey(null),
    scope: null,
    label: scopeLabel(null, null),
    limit: WHOLE_OFFERING_MATERIAL_LIMIT,
    scheduled: true,
    rows: [],
  };
  const groups = new Map<string, MaterialGroup<T>>([[whole.key, whole]]);
  const batchRank = new Map(names?.batches.map((b, i) => [b.id, i]) ?? []);
  for (const row of [...rows].sort((a, b) => a.order - b.order)) {
    const scope = names ? scopeOf(row) : null;
    const key = scopeKey(scope);
    let group = groups.get(key);
    if (!group && scope && names) {
      const batchId = scope.classId ?? scope.webinarId;
      group = {
        key,
        scope,
        label: scopeLabel(names.kind, scope, {
          session: names.sessions.find(
            (s) => s.ordinal === scope.sessionOrdinal,
          )?.label,
          batch: batchId
            ? (names.batches.find((b) => b.id === batchId)?.label ??
              (names.kind === "class"
                ? "Batch no longer listed"
                : "Run no longer listed"))
            : null,
        }),
        limit: SESSION_MATERIAL_LIMIT,
        scheduled: !sessionNoLongerScheduled(
          scope.sessionOrdinal,
          names.sessionCount,
        ),
        rows: [],
      };
      groups.set(key, group);
    }
    (group ?? whole).rows.push(row);
  }
  const rank = (g: MaterialGroup<T>): [number, number] => {
    if (!g.scope) return [-1, -1];
    const batchId = g.scope.classId ?? g.scope.webinarId;
    return [
      g.scope.sessionOrdinal,
      batchId ? (batchRank.get(batchId) ?? Number.MAX_SAFE_INTEGER) : -1,
    ];
  };
  return [...groups.values()].sort((a, b) => {
    const [ao, ab] = rank(a);
    const [bo, bb] = rank(b);
    return ao - bo || ab - bb;
  });
}
