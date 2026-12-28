import { z } from "zod";

import { safeSameOriginPath } from "@/lib/navigation/safe-path";

/** The two personal dashboards an operator may open with a recorded reason. */
export const dashboardKindSchema = z.enum(["expert", "learner"]);
export type DashboardKind = z.infer<typeof dashboardKindSchema>;

/** The audit action one recorded reason writes, and how long it opens that dashboard for. */
export const VIEW_DASHBOARD_ACTION = "user.view-dashboard";
export const DASHBOARD_VIEW_WINDOW_MS = 60 * 60 * 1000;

const RETURN_PATH_MAX_LENGTH = 2000;

/** What the reason box sends, beside the reason every audited door takes. */
export const viewDashboardShape = {
  facet: dashboardKindSchema,
  /** The page asked for first; one outside this dashboard is dropped, and its home opens. */
  returnTo: z.string().max(RETURN_PATH_MAX_LENGTH).optional(),
};

const KIND_PARAM = "viewDashboard";
const RETURN_PARAM = "returnTo";

const dashboardBase = (kind: DashboardKind, profileId: string) =>
  `/dashboard/${kind}/${profileId}`;

export const dashboardHomeHref = (kind: DashboardKind, profileId: string) =>
  `${dashboardBase(kind, profileId)}/home`;

/** `raw` as a path of this site under this one dashboard, or null. An encoded slash is refused, never decoded, and so is a path the door would find too long. */
export function pathUnderDashboard(
  raw: string | null | undefined,
  kind: DashboardKind,
  profileId: string,
): string | null {
  const safe = safeSameOriginPath(raw);
  if (!safe || safe.length > RETURN_PATH_MAX_LENGTH) return null;
  const pathname = safe.split(/[?#]/, 1)[0];
  const base = dashboardBase(kind, profileId);
  if (/%2f|%5c/i.test(pathname)) return null;
  return pathname === base || pathname.startsWith(`${base}/`) ? safe : null;
}

/** The person's page in the operator's own tree, with the reason box open for the page they asked for. */
export function dashboardReasonHref(input: {
  role: string | null | undefined;
  ownerUserId: string;
  kind: DashboardKind;
  profileId: string;
  askedFor: string | null | undefined;
}): string {
  const { role, ownerUserId, kind, profileId, askedFor } = input;
  const params = new URLSearchParams({ [KIND_PARAM]: kind });
  const returnTo = pathUnderDashboard(askedFor, kind, profileId);
  if (returnTo) params.set(RETURN_PARAM, returnTo);
  const tree = role === "ADMIN" ? "admin" : "staff";
  return `/dashboard/${tree}/users/${ownerUserId}?${params}`;
}

/** What the person's page is asked to open: which dashboard, and where in it. The door checks `returnTo` again. */
export function readDashboardViewRequest(
  params: Pick<URLSearchParams, "get">,
): { kind: DashboardKind; returnTo?: string } | null {
  const kind = dashboardKindSchema.safeParse(params.get(KIND_PARAM));
  if (!kind.success) return null;
  const returnTo = params.get(RETURN_PARAM);
  return {
    kind: kind.data,
    returnTo:
      returnTo && returnTo.length <= RETURN_PATH_MAX_LENGTH
        ? returnTo
        : undefined,
  };
}
