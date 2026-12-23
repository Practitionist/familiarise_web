import type { ReactNode } from "react";
import type { AppointmentVM, OccurrenceVM } from "./view-model";

/**
 * Role adapter contract for the shared appointments surface. The shell/list
 * components are role-agnostic; everything role-specific (what Join does,
 * which dialogs exist, where "View details" goes) comes through this
 * interface, implemented once per dashboard next to its page client.
 */

export type PrimaryActionKind =
  "join" | "pay" | "schedule" | "complete-booking" | "view";

export interface PrimaryAction {
  kind: PrimaryActionKind;
  label: string;
  onClick?: (targetOccurrence?: OccurrenceVM) => void;
  /** Navigation-style actions (pay-now URL, details route) use href instead. */
  href?: string;
  disabled?: boolean;
  busy?: boolean;
}

/** A chat the detail page opens in its side sheet; `messagesHref` is the full Messages deep link. */
export type AppointmentChatTarget = { title: string; messagesHref: string } & (
  | { kind: "dm"; counterpartyUserId: string; appointmentId: string }
  | { kind: "event"; eventType: "webinar" | "class"; eventId: string }
);

export interface OverflowItem {
  key: string;
  label: string;
  onClick: () => void;
  /**
   * Prefetchable internal href for page navigations (reschedule/review).
   * Renderers that can host a link (RowOverflowMenu) prefer this over
   * onClick; button-only renderers keep using onClick as the fallback.
   */
  href?: string;
  destructive?: boolean;
  disabled?: boolean;
  /** Why it is disabled, shown with it. */
  blockedBecause?: string;
  /** Set on chat actions: the detail page opens this in a sheet instead of navigating. */
  chat?: AppointmentChatTarget;
}

export interface AppointmentActionAdapter {
  role: "consultee" | "consultant";
  /** Detail-page route for the row, or null when none exists (Sheet-only rows). */
  detailHref(vm: AppointmentVM): string | null;
  /** The single context-aware button rendered inline on the row. */
  primaryAction(vm: AppointmentVM): PrimaryAction;
  /** Extra actions behind the row's ⋯ menu (reschedule/cancel/report/…). */
  overflowItems(vm: AppointmentVM): OverflowItem[];
  /** Adapter-owned dialogs, keyed off the adapter's active row rather than one
   *  instance per row. Mounted by whichever component renders the actions that
   *  open them — AppointmentsShell for the list, AppointmentDetailClient for
   *  the detail page. Callers of those do NOT mount it themselves. */
  renderDialogs(): ReactNode;
  /** Set by `readOnlyAdapter`: surfaces outside the adapter (the reschedule
   *  proposal card) hide their actions too. */
  readOnly?: boolean;
}

/** The list's link to a sold class's move; the class's own page has the control itself. */
export const SERIES_MOVE_KEY = "series-move";

/** An action the viewer may take but not now: greyed, with its reason. */
export function blockedItem(
  key: string,
  label: string,
  { blockedBecause }: { blockedBecause: string | null },
): OverflowItem {
  return {
    key,
    label,
    disabled: true,
    blockedBecause: blockedBecause ?? undefined,
    onClick: () => undefined,
  };
}

/** What changes a booking comes before what ends it, on the row, the quick view and the page. */
export function destructiveLast(items: OverflowItem[]): OverflowItem[] {
  return [
    ...items.filter((item) => !item.destructive),
    ...items.filter((item) => item.destructive),
  ];
}

/**
 * #1527 decision 6 — a SUSPENDED org member sees their booked session and can
 * join it, nothing else: no overflow actions, and any primary action other
 * than Join/View is shown disabled.
 */
export function readOnlyAdapter(
  adapter: AppointmentActionAdapter,
): AppointmentActionAdapter {
  return {
    ...adapter,
    primaryAction: (vm) => {
      const action = adapter.primaryAction(vm);
      return action.kind === "join" || action.kind === "view"
        ? action
        : { ...action, onClick: undefined, href: undefined, disabled: true };
    },
    overflowItems: () => [],
    readOnly: true,
  };
}
