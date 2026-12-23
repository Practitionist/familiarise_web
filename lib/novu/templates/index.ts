import type {
  CreateWorkflowDto,
  WorkflowPreferencesDto,
} from "@novu/api/models/components";
import { B2C_TEMPLATES } from "./b2c";
import { ORG_TEMPLATES } from "./org";
import {
  FAMILIES,
  WIRE_WORKFLOWS,
  familyOf,
  wireWorkflowOf,
  type FamilyId,
  type WireWorkflow,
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
  WIRE_WORKFLOWS,
  familyOf,
  wireWorkflowOf,
} from "./families";
export type { Family, FamilyId, WireWorkflow } from "./families";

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

/** The one payload field every workflow's redirect reads. */
export const HREF_FIELD = "href";

/**
 * Where a bell with no destination of its own opens: the viewer's dashboard
 * home. Novu fails the in-app step when the redirect url renders empty.
 */
export const FALLBACK_HREF = "/dashboard/go/auto";

/**
 * Postgres owns notification preferences and gates every bell before the
 * trigger, so a workflow is always on and subscribers cannot mute it in Novu.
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
 * What actually goes over the wire: the event's Novu workflow, the event as a
 * payload field the template branches on, and the event's destination (its
 * item, else its redirect field) copied into `href` because a redirect cannot
 * branch (types.ts). Every trigger helper calls this and nothing else knows
 * how events are grouped.
 */
export function toWire<T extends Record<string, unknown>>(
  event: NovuWorkflowId,
  payload: T,
): { workflowId: string; payload: T & { event: string; href: string } } {
  const workflow = wireWorkflowOf(event);
  const field = templateFor(event)?.inApp.redirect;
  const destination =
    itemHref(event, payload) ?? (field ? payload[field] : undefined);
  return {
    workflowId: workflow.id,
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
 * The exact document the sync writes for a workflow. Tags carry the category of
 * each of its families so the Inbox can filter on any. Payload validation is
 * off and no `payloadSchema` is sent: the app's types are the schema, and a
 * strict one rejected a valid trigger once.
 */
export function toWorkflowDto(workflow: WireWorkflow): CreateWorkflowDto {
  const members = workflow.families.flatMap((id) => templatesInFamily(id));
  if (members.length === 0) {
    throw new Error(`Novu workflow "${workflow.id}" has no events`);
  }
  const subject = caseOverEvents(members, (t) => t.inApp.subject);
  // One variable, not a `case`: Novu's IN_APP_REDIRECT_URL_REGEX admits a
  // url that starts with `{{…}}`, `http(s)://` or `/` and nothing else, and
  // fails the step when it renders empty, so `toWire` always sets `href`.
  const redirectUrl = members.some((t) => t.inApp.redirect)
    ? `{{payload.${HREF_FIELD}}}`
    : "";
  const categories = new Set(
    FAMILIES.filter((f) => workflow.families.includes(f.id)).flatMap((f) =>
      f.category ? [NOVU_CATEGORY[f.category]] : [],
    ),
  );
  return {
    workflowId: workflow.id,
    name: workflow.name,
    // Novu caps a description at 256 characters; org-billing's ten events
    // overflowed it on the first sync. The events are listed in families.ts.
    description: `${workflow.description} ${members.length} events; see lib/novu/templates/families.ts.`,
    tags: Array.from(categories),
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

export function allWorkflowDtos(): CreateWorkflowDto[] {
  return WIRE_WORKFLOWS.map(toWorkflowDto);
}
