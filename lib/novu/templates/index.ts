import type {
  CreateWorkflowDto,
  WorkflowPreferencesDto,
} from "@novu/api/models/components";
import { B2C_TEMPLATES } from "./b2c";
import { ORG_TEMPLATES } from "./org";
import {
  EVENT_FAMILY,
  FAMILIES,
  familyOf,
  type Family,
  type FamilyId,
} from "./families";
import {
  NOVU_CATEGORY,
  type NovuWorkflowId,
  type WorkflowTemplate,
} from "./types";
import {
  appointmentItemHref,
  orgRequestHref,
  requestItemHref,
} from "../resolve-href";

export type {
  InAppTemplate,
  PreferenceCategory,
  WorkflowTemplate,
} from "./types";
export {
  EVENT_FAMILY,
  FAMILIES,
  RETIRED_FAMILY_IDS,
  familyOf,
} from "./families";
export type { Family, FamilyId } from "./families";

export const NOVU_WORKFLOW_TEMPLATES: readonly WorkflowTemplate[] = [
  ...B2C_TEMPLATES,
  ...ORG_TEMPLATES,
];

export function templateFor(
  workflowId: NovuWorkflowId,
): WorkflowTemplate | undefined {
  return NOVU_WORKFLOW_TEMPLATES.find((t) => t.workflowId === workflowId);
}

export function templatesInFamily(id: FamilyId): WorkflowTemplate[] {
  return NOVU_WORKFLOW_TEMPLATES.filter((t) => familyOf(t.workflowId) === id);
}

/** The step name is the key the sync uses to match the live step. */
export const IN_APP_STEP_NAME = "In-app";

/** The one payload field every family's redirect reads. */
export const HREF_FIELD = "href";

/**
 * Where a bell with no destination of its own opens: the viewer's dashboard
 * home. Novu fails the in-app step when the redirect url renders empty.
 */
export const FALLBACK_HREF = "/dashboard/go/auto";

/**
 * Postgres owns notification preferences and gates every bell before the
 * trigger, so a family is always on and subscribers cannot mute it in Novu.
 */
export const FAMILY_PREFERENCES: WorkflowPreferencesDto = {
  all: { enabled: true, readOnly: true },
  channels: { in_app: { enabled: true } },
};

/** Booking lifecycle bells open the booking itself, and the page of it named here. */
const APPOINTMENT_ITEM_PAGES: Partial<
  Record<NovuWorkflowId, "" | "/recordings">
> = {
  "appointment-booked": "",
  "appointment-partially-scheduled": "",
  "appointment-cancelled": "",
  "appointment-rescheduled": "",
  "appointment-reminder": "",
  "session-host-live": "",
  "appointment-completed": "",
  "recording-available": "/recordings",
  "class-session-cancelled": "",
};

const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/** The inbox tab a request bell's row sits on. */
function requestKind(
  payload: Record<string, unknown>,
): "consultation" | "subscription" {
  const type = String(
    payload.appointmentTypeCode ?? payload.appointmentType ?? "",
  ).toUpperCase();
  return type === "MENTORSHIP" || type === "SUBSCRIPTION"
    ? "subscription"
    : "consultation";
}

/** The one item a bell opens for every recipient, or null to keep its list link. */
function itemHref(
  event: NovuWorkflowId,
  payload: Record<string, unknown>,
): string | null {
  const page = APPOINTMENT_ITEM_PAGES[event];
  // A removed seat's holder can no longer open the booking; its own link (the case page) stands.
  if (page !== undefined && payload.seatRemoved === true) return null;
  if (page !== undefined && nonEmpty(payload.appointmentId)) {
    return appointmentItemHref(payload.appointmentId, page);
  }
  if (event !== "new-booking-request" || !nonEmpty(payload.requestId)) {
    return null;
  }
  if (payload.scope === "personal") return requestItemHref(payload.requestId);
  // An organisation's requests have no item page: its inbox opens on the row.
  return nonEmpty(payload.organizationId)
    ? orgRequestHref(
        payload.organizationId,
        payload.requestId,
        requestKind(payload),
      )
    : null;
}

/**
 * What actually goes over the wire: the family as the workflow, the event
 * as a payload field the template branches on, and the event's destination
 * (its item, else its redirect field) copied into `href` because a redirect
 * cannot branch (types.ts). Every trigger helper calls this and nothing else
 * knows the families exist.
 */
export function toWire<T extends Record<string, unknown>>(
  event: NovuWorkflowId,
  payload: T,
): { workflowId: FamilyId; payload: T & { event: string; href: string } } {
  const family = EVENT_FAMILY[event];
  if (!family) {
    throw new Error(`Novu: "${event}" has no workflow family`);
  }
  const field = templateFor(event)?.inApp.redirect;
  const destination =
    itemHref(event, payload) ?? (field ? payload[field] : undefined);
  return {
    workflowId: family,
    payload: {
      ...payload,
      event,
      [HREF_FIELD]:
        typeof destination === "string" && destination
          ? destination
          : FALLBACK_HREF,
    },
  };
}

/**
 * One Liquid `case` over `payload.event`, on a single line so no branch
 * leaks whitespace into the rendered text.
 */
function caseOverEvents(
  templates: WorkflowTemplate[],
  pick: (t: WorkflowTemplate) => string | undefined,
): string {
  const branches = templates
    .map((t) => [t.workflowId, pick(t)] as const)
    .filter(([, text]) => !!text)
    .map(([event, text]) => `{% when '${event}' %}${text}`)
    .join("");
  return branches ? `{% case payload.event %}${branches}{% endcase %}` : "";
}

/**
 * The exact document the sync writes for a family. Tags carry the category
 * so the Inbox can filter on it. Payload validation is off and no
 * `payloadSchema` is sent: the app's types are the schema, and a strict one
 * rejected a valid trigger once (#1442).
 */
export function toFamilyDto(family: Family): CreateWorkflowDto {
  const members = templatesInFamily(family.id);
  if (members.length === 0) {
    throw new Error(`Novu family "${family.id}" has no events`);
  }
  const subject = caseOverEvents(members, (t) => t.inApp.subject);
  // One variable, not a `case`: Novu's IN_APP_REDIRECT_URL_REGEX admits a
  // url that starts with `{{…}}`, `http(s)://` or `/` and nothing else, and
  // fails the step when it renders empty, so `toWire` always sets `href`.
  const redirectUrl = members.some((t) => t.inApp.redirect)
    ? `{{payload.${HREF_FIELD}}}`
    : "";
  return {
    workflowId: family.id,
    name: family.name,
    // Novu caps a description at 256 characters; org-billing's ten events
    // overflowed it on the first sync. The events are listed in families.ts.
    description: `${family.description} ${members.length} events; see lib/novu/templates/families.ts.`,
    tags: family.category ? [NOVU_CATEGORY[family.category]] : [],
    active: true,
    validatePayload: false,
    source: "dashboard",
    preferences: { user: FAMILY_PREFERENCES, workflow: FAMILY_PREFERENCES },
    steps: [
      {
        name: IN_APP_STEP_NAME,
        type: "in_app",
        controlValues: {
          ...(subject ? { subject } : {}),
          body: caseOverEvents(members, (t) => t.inApp.body),
          ...(redirectUrl
            ? { redirect: { url: redirectUrl, target: "_self" } }
            : {}),
        },
      },
    ],
  };
}

export function allFamilyDtos(): CreateWorkflowDto[] {
  return FAMILIES.map(toFamilyDto);
}
