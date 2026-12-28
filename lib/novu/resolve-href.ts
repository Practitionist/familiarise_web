import { getAppUrl } from "@/lib/url";
import { goHref } from "@/lib/dashboard/go";

/**
 * Where a notification should land.
 *
 * ADR 19 puts org-hosted work in the organization dashboard and B2C work in the
 * personal ones. Notification deep-links did not follow: booking requests
 * hardcoded `/dashboard/expert/<id>/requests` even for org-hosted plans, and
 * everything else sent a bare `/dashboard`, which the router bounces to the
 * recipient's personal tree regardless of who owns the session. A member
 * clicking an org-session notification was dropped into their personal
 * dashboard, where the item is filtered out by design.
 *
 * There is a constraint that shapes all of this: several workflows trigger once
 * for MANY recipients with a single payload, so one href has to be right for
 * every one of them.
 *
 *   - Org-hosted work → the org route. Correct for every participant, because
 *     the LEARNER who attended and the EXPERT who delivered both reach the same
 *     `/dashboard/organization/<id>/…` page.
 *   - B2C work → `/dashboard/go/auto/<surface>` (#1527). Deliberately NOT a
 *     guessed personal route: the expert and the learner have different
 *     dashboards, and the go resolver picks each viewer's own side of the
 *     surface. A bare `/dashboard` only reached the viewer's role home, so a
 *     dual-role user landed on the wrong side.
 *
 * Use {@link personalHref} instead when a trigger has exactly one recipient and
 * their side is known — a precise link beats a router bounce.
 */

type Surface =
  "appointments" | "requests" | "recordings" | "earnings" | "documents";

/** Recordings and documents are Library tabs for learners and org members. */
function libraryAwarePath(surface: Surface): string {
  return surface === "recordings" || surface === "documents"
    ? `library?tab=${surface}`
    : surface;
}

/** The buyer's own bookings: `auto` would open a buyer who is also an expert on their hosted side. */
export function buyerBookingsHref(organizationId: string | null): string {
  return organizationId
    ? notificationHref(organizationId, "appointments")
    : `${getAppUrl()}${goHref("client", "appointments")}`;
}

/**
 * Multi-recipient safe. `organizationId` null means B2C.
 */
export function notificationHref(
  organizationId: string | null | undefined,
  surface: Surface,
): string {
  const base = getAppUrl();
  if (!organizationId) {
    // The go resolver picks the viewer's own dashboard. One payload, N
    // recipients, possibly on different sides.
    return `${base}/dashboard/go/auto/${libraryAwarePath(surface)}`;
  }
  return `${base}/dashboard/organization/${organizationId}/${libraryAwarePath(surface)}`;
}

/** One booking's recordings, multi-recipient safe: each viewer opens them on their own side, an organisation member in its tree. */
export function appointmentRecordingsHref(appointmentId: string): string {
  return appointmentItemHref(appointmentId, "/recordings");
}

/**
 * One booking, multi-recipient safe, org-funded included: the go resolver
 * sends a member of the booking's organisation to its organisation view and
 * everyone else to their own side, so one payload is right for all of them.
 */
export function appointmentItemHref(
  appointmentId: string,
  page: "" | "/recordings" = "",
): string {
  return `${getAppUrl()}/dashboard/go/auto/appointments/${encodeURIComponent(appointmentId)}${page}`;
}

/**
 * The link fields of a booking notice, for its bell and its email alike. `openable` is the
 * booking when every recipient can still open it, and null when one cannot: a request with
 * no booking, or a seat that has ended or is being refunded. `list` is then the link.
 */
export function bookingNoticeLink(
  openable: string | null,
  list: string,
): { appointmentId?: string; dashboardUrl: string } {
  return openable
    ? { appointmentId: openable, dashboardUrl: appointmentItemHref(openable) }
    : { dashboardUrl: list };
}

/** One booking request in the expert's inbox; the expert side only. */
export function requestItemHref(requestId: string): string {
  return `${getAppUrl()}/dashboard/go/auto/requests/${encodeURIComponent(requestId)}`;
}

/** One request in an organisation's inbox, which has no item page: the list opens on the row. */
export function orgRequestHref(
  organizationId: string,
  requestId: string,
  type: "consultation" | "mentorship",
): string {
  const query = new URLSearchParams({ type, focus: requestId });
  return `${getAppUrl()}/dashboard/organization/${organizationId}/requests?${query}`;
}

/** An organisation's bookings nobody has put times on ("No time yet"), for the members who oversee them. */
export function orgUnscheduledHref(organizationId: string): string {
  return `${getAppUrl()}/dashboard/organization/${organizationId}/appointments?tab=unscheduled`;
}

/**
 * Single-recipient variant: when the trigger targets exactly one person and we
 * know which personal dashboard is theirs, link straight to it.
 */
export function personalHref(
  kind: "expert" | "learner",
  profileId: string,
  surface: Surface,
): string {
  const path = kind === "learner" ? libraryAwarePath(surface) : surface;
  return `${getAppUrl()}/dashboard/${kind}/${profileId}/${path}`;
}

/**
 * Convenience for the common case: one recipient whose side is known, but the
 * work may be org-hosted. Falls back to the org route when it is.
 */
export function scopedHref(args: {
  organizationId: string | null | undefined;
  surface: Surface;
  personal?: { kind: "expert" | "learner"; profileId: string };
}): string {
  if (args.organizationId) {
    return notificationHref(args.organizationId, args.surface);
  }
  if (args.personal) {
    return personalHref(
      args.personal.kind,
      args.personal.profileId,
      args.surface,
    );
  }
  return notificationHref(null, args.surface);
}

/**
 * #1527 — a support request's own page, for the requester's notifications. An
 * org-attributed case opens in that org's dashboard (the requester is a
 * member); B2C goes through the go resolver, which picks the viewer's side.
 */
export function supportRequestHref(
  caseKey: string,
  _organizationId?: string | null,
): string {
  return `${getAppUrl()}/dashboard/support/${caseKey}`;
}
