/**
 * `/dashboard/go/<facet>/<path>` — a deep link that names a surface but not
 * the viewer's own profile id (#1527 §6). B2C notifications send one payload
 * to several people, so `auto` resolves by the viewer's side of the record.
 * Pure; the page does the one read (`appointments/<id>` participation).
 */

import type { LibraryTab } from "./library-tabs";

export type GoFacet = "expert" | "client" | "auto" | "library";

export interface GoViewer {
  role: string | null | undefined;
  expertProfileId?: string | null;
  learnerProfileId?: string | null;
  orgWorkspaceProfileId?: string | null;
  /** ACTIVE memberships (session). */
  organizationIds?: readonly string[];
}

/** The viewer's side of one appointment; null when unknown or not a party. */
export interface GoParticipation {
  asConsultant: boolean;
  asConsultee: boolean;
  /** The appointment's organisation; its active members open the booking there. */
  organizationId: string | null;
}

export const GO_FALLBACK = "/dashboard";

/**
 * `/dashboard/go/<facet>[/<path>]` — builds a deep link without hand-spelling
 * the segments at each call site (#1527 deep-link sweep). Omit `path` for the
 * facet's own home.
 */
export function goHref(facet: GoFacet, path?: string): string {
  return path ? `/dashboard/go/${facet}/${path}` : `/dashboard/go/${facet}`;
}

/** The viewer's buyer Library, optionally opened on one tab. */
export function goLibraryHref(tab?: LibraryTab): string {
  return tab ? `${goHref("library")}?tab=${tab}` : goHref("library");
}

const SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/;

/** Path segments that are safe to splice into a dashboard URL, or null. */
export function sanitizeGoPath(
  path: readonly string[] | undefined,
): string[] | null {
  const segments = path ?? [];
  return segments.every((s) => SAFE_SEGMENT.test(s)) ? [...segments] : null;
}

/** `appointments/<id>[/…]` → the id, else null. */
export function goAppointmentId(path: readonly string[]): string | null {
  return path[0] === "appointments" && path[1] ? path[1] : null;
}

function join(base: string, path: readonly string[]): string {
  return path.length > 0 ? `${base}/${path.join("/")}` : `${base}/home`;
}

function expertHref(viewer: GoViewer, path: readonly string[]): string | null {
  return viewer.expertProfileId
    ? join(`/dashboard/consultant/${viewer.expertProfileId}`, path)
    : null;
}

function clientHref(viewer: GoViewer, path: readonly string[]): string | null {
  return viewer.learnerProfileId
    ? join(`/dashboard/consultee/${viewer.learnerProfileId}`, path)
    : null;
}

// Surfaces that exist in only one personal tree: never send a viewer to the
// side that would 404.
const EXPERT_ONLY = new Set([
  "requests",
  "earnings",
  "availability",
  "collaborations",
  "sell",
  "offerings",
  "products",
  "reviews",
]);
const CLIENT_ONLY = new Set(["payments"]);
/** The pages one booking has in the organisation tree. */
const ORG_APPOINTMENT_PAGES = new Set(["recordings", "documents"]);

/** The workspace for its own pages, else expert before learner (the personasOf() order). */
function homeFirst(viewer: GoViewer, path: readonly string[]): string | null {
  if (
    viewer.role === "ORG_OPERATOR" &&
    viewer.orgWorkspaceProfileId &&
    (!path[0] ||
      ["home", "support", "settings", "activity", "billing"].includes(path[0]))
  )
    return join(
      `/dashboard/org-workspace/${viewer.orgWorkspaceProfileId}`,
      path,
    );
  // Purchases are keyed by user and attended sessions live on the learner
  // side, so the learner Library leads whenever the viewer has one.
  if (path[0] === "library") {
    return clientHref(viewer, path) ?? expertHref(viewer, path);
  }
  if (EXPERT_ONLY.has(path[0] ?? "")) return expertHref(viewer, path);
  if (CLIENT_ONLY.has(path[0] ?? "")) return clientHref(viewer, path);
  return expertHref(viewer, path) ?? clientHref(viewer, path);
}

export function resolveGoHref(
  facet: string,
  rawPath: readonly string[] | undefined,
  viewer: GoViewer,
  participation: GoParticipation | null = null,
): string {
  const path = sanitizeGoPath(rawPath);
  if (!path) return GO_FALLBACK;

  if (facet === "expert") return expertHref(viewer, path) ?? GO_FALLBACK;
  if (facet === "client") return clientHref(viewer, path) ?? GO_FALLBACK;
  if (facet === "library") {
    return path.length === 0
      ? (homeFirst(viewer, ["library"]) ?? GO_FALLBACK)
      : GO_FALLBACK;
  }
  if (facet !== "auto") return GO_FALLBACK;

  const appointmentId = goAppointmentId(path);
  if (appointmentId && participation) {
    // An active member of the booking's organisation opens it there; the org
    // page then picks attendee, deliverer or operator, or refuses.
    const orgId = participation.organizationId;
    if (orgId && (viewer.organizationIds ?? []).includes(orgId)) {
      const base = `/dashboard/organization/${orgId}/appointments/${appointmentId}`;
      const page = path[2];
      return page && ORG_APPOINTMENT_PAGES.has(page) ? `${base}/${page}` : base;
    }
    if (participation.asConsultant) {
      const href = expertHref(viewer, path);
      if (href) return href;
    }
    if (participation.asConsultee) {
      const href = clientHref(viewer, path);
      if (href) return href;
    }
  }
  return homeFirst(viewer, path) ?? GO_FALLBACK;
}
