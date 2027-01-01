import type { ReactNode } from "react";
import { z } from "zod";

import {
  EntityTraceView,
  type TraceMatch,
} from "@/components/dashboard/backoffice/EntityTraceView";
import { requireBackofficePage } from "@/lib/auth-guard";
import { can, type BackofficeCapability } from "@/lib/backoffice/capability";
import {
  readEntityTrace,
  readTraceCandidates,
} from "@/lib/backoffice/entity-trace";
import {
  TRACE_KINDS,
  TRACE_SURFACE,
} from "@/lib/backoffice/entity-trace-types";
import { VIEW_CASE_PARAM } from "@/lib/backoffice/payment-view-request";
import { logPaymentView } from "@/lib/backoffice/payment-views";
import { lookupRecords } from "@/lib/backoffice/lookup";
import { newId } from "@/lib/ids/new-id";
import { searchId } from "@/schemas/common/id";

const TraceQuery = z.object({
  kind: z.enum(TRACE_KINDS),
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/),
});
type TraceTarget = z.infer<typeof TraceQuery>;

const TextQuery = z.string().trim().min(1).max(200);

type SearchParams = Record<string, string | string[] | undefined>;

/**
 * The traces a typed text opens, read by the record lookup's own resolver: one
 * per payment, booking or person it names. Two records that open the same
 * trace (a refund and its payment) are one match.
 */
async function matchesFor(
  cap: BackofficeCapability,
  text: string,
): Promise<TraceMatch[]> {
  const seen = new Set<string>();
  const matches: TraceMatch[] = [];
  for (const record of await lookupRecords(cap, text)) {
    const { trace } = record;
    if (!trace) continue;
    const key = `${trace.kind}:${trace.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push({ ...record, trace });
  }
  return matches;
}

/** What the address asks for: one trace, or the view that says why there is none yet. */
async function findTrace(
  cap: BackofficeCapability,
  first: (key: string) => string | undefined,
): Promise<{ target: TraceTarget; text?: string } | { view: ReactNode }> {
  const text = TextQuery.safeParse(first("q")).data;
  // An explicit kind and id name the trace outright; otherwise the text is looked up.
  const explicit = TraceQuery.safeParse({
    kind: first("kind"),
    id: first("id"),
  });
  if (explicit.success) return { target: explicit.data, text };
  if (!text) {
    // A refused id still fills the form, so the operator can correct it.
    return {
      view: (
        <EntityTraceView
          mode="lookup"
          invalid={Boolean(first("id"))}
          query={first("id")?.slice(0, 200)}
        />
      ),
    };
  }
  const matches = await matchesFor(cap, text);
  if (matches.length === 0) {
    return { view: <EntityTraceView mode="nothing" query={text} /> };
  }
  if (matches.length > 1) {
    return {
      view: <EntityTraceView mode="matches" query={text} matches={matches} />,
    };
  }
  return { target: matches[0].trace, text };
}

/** Read-only entity trace, behind the same gate as the Payments money tab. */
export default async function BackofficeTracePage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ tree: string }>;
  searchParams: Promise<SearchParams>;
}>) {
  const { session, cap } = await requireBackofficePage(
    TRACE_SURFACE,
    (await params).tree,
  );
  const sp = await searchParams;
  const first = (key: string) => {
    const value = sp[key];
    return Array.isArray(value) ? value[0] : value;
  };
  const found = await findTrace(cap, first);
  if ("view" in found) return found.view;
  const { target, text } = found;
  const { kind, id } = target;
  // Each render is one open: nothing on this page reads again by itself.
  const openId = newId();
  const logOpen = (customerUserIds: readonly string[]) =>
    logPaymentView({
      viewId: openId,
      caseId: searchId(first(VIEW_CASE_PARAM) ?? ""),
      actorUserId: session.user.id,
      screen: "trace",
      customerUserIds,
    });

  if (kind === "user") {
    const candidates = await readTraceCandidates(id);
    if (candidates && candidates.payments.length > 0) {
      logOpen([candidates.userId]);
    }
    return candidates ? (
      <EntityTraceView
        mode="user"
        candidates={candidates}
        query={text}
        openId={openId}
      />
    ) : (
      <EntityTraceView mode="missing" kind={kind} id={id} />
    );
  }

  const trace = await readEntityTrace({
    kind,
    id,
    viewer: {
      userId: session.user.id,
      role: cap.role,
      seesSystemEvents: can(cap, "systemJobs.manage"),
    },
  });
  if (trace) logOpen(trace.buyerIds);
  return trace ? (
    <EntityTraceView mode="trace" trace={trace} query={text} openId={openId} />
  ) : (
    <EntityTraceView mode="missing" kind={kind} id={id} />
  );
}
