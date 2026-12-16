/**
 * One status vocabulary for every time grid: the dashboard heat map, the
 * mobile day list and the legend all read this table.
 *
 * A state's colour comes from its family (`slot-palette.ts`): green is
 * bookable, ink is yours, amber is in flux, red is act now, neutral is not
 * available. Each state also carries a non-colour cue (a glyph, a border style
 * or a pattern), so no two states are told apart by hue alone. Cells and
 * legend swatches derive from the same `fill`/`border`/`pattern`, so a swatch
 * can never document a paint the grid does not use.
 */

import { MAX_BOOKING_HORIZON_DAYS } from "@/lib/booking/lead-time";
import type { SlotFamily } from "@/lib/scheduling/slot-palette";
import { cn } from "@/utils/tailwind";

export type SlotStatusKey =
  | "available"
  | "selected"
  | "thisEvent"
  | "fullyBooked"
  | "needsAttention"
  | "onHold"
  | "partiallyBooked"
  | "rescheduling"
  | "justTaken"
  | "tooSoon"
  | "beyondHorizon"
  | "limitReached"
  | "outsidePeriod"
  | "outsideCoHostHours"
  | "past"
  | "unavailable"
  | "notAvailable";

/** The glyph a state draws at the start of its run; rendered by `SlotStatusIcon`. */
export type SlotStatusIconName =
  | "lock"
  | "person"
  | "people"
  | "check"
  | "move"
  | "hourglass"
  | "warning"
  | "clock"
  | "chevrons"
  | "ban"
  | "calendar"
  | "minus";

/** Diagonal hatch for "partly taken". */
const HATCH_FLUX =
  "bg-[repeating-linear-gradient(45deg,rgb(var(--slot-flux-border))_0_1.5px,transparent_1.5px_6px)]";
/** One diagonal rule across the cell: the strike-through of "just taken". */
const STRIKE_ALERT =
  "bg-[linear-gradient(to_top_right,transparent_calc(50%-1px),rgb(var(--slot-alert-border))_calc(50%-1px),rgb(var(--slot-alert-border))_calc(50%+1px),transparent_calc(50%+1px))]";

/** A family's utilities, written out because Tailwind only emits a class it has read. */
interface FamilyPaint {
  fill: string;
  border: string;
  text: string;
  /** Set for the families a pickable state uses. */
  hover?: string;
}

const FAMILY_PAINT: Record<SlotFamily, FamilyPaint> = {
  open: {
    fill: "bg-slot-open-fill",
    border: "border-slot-open-border",
    text: "text-slot-open-text",
    hover: "hover:bg-slot-open-fill/80",
  },
  flux: {
    fill: "bg-slot-flux-fill",
    border: "border-slot-flux-border",
    text: "text-slot-flux-text",
  },
  alert: {
    fill: "bg-slot-alert-fill",
    border: "border-slot-alert-border",
    text: "text-slot-alert-text",
  },
  booked: {
    fill: "bg-slot-booked-fill",
    border: "border-slot-booked-border",
    text: "text-slot-booked-text",
  },
  notAvailable: {
    fill: "bg-slot-not-available-fill",
    border: "border-slot-not-available-border",
    text: "text-slot-not-available-text",
  },
  past: {
    fill: "bg-slot-past-fill",
    border: "border-transparent",
    text: "text-slot-past-text",
  },
  picked: {
    fill: "bg-slot-picked-fill",
    border: "border-slot-picked-border",
    text: "text-slot-picked-text",
    hover: "hover:bg-slot-picked-fill/90",
  },
  thisBooking: {
    fill: "bg-slot-this-booking-fill",
    border: "border-slot-this-booking-border",
    text: "text-slot-this-booking-text",
    hover: "hover:bg-slot-this-booking-border/10",
  },
};

/** Closed time paints nothing; the grid hatches the canvas under it. */
const CLOSED_PAINT = {
  fill: "bg-transparent",
  border: "border-transparent",
  text: "text-muted-foreground",
} as const;

/** The hand-authored half of a token: what a state means and how it is told apart. */
interface SlotStatusPaint {
  label: string;
  hint: string;
  /** Where the colours come from; null paints nothing. */
  family: SlotFamily | null;
  /** The non-colour cue shared by cell and swatch: a texture, or a border style or width. */
  pattern?: string;
  /** A glyph drawn at the start of each run of the state (and in its swatch). */
  icon?: SlotStatusIconName;
  /** Extra text decoration for the cell label. */
  decoration?: string;
  /** Whether a click on the cell can change the selection. */
  interactive: boolean;
  /**
   * WCAG 1.4.11 exempts inactive, purely decorative areas. Only the flat
   * "outside availability" and "already gone" states use it.
   */
  contrastExempt?: true;
}

export interface SlotStatusToken {
  /** Shown in the legend, cell tooltips and the cell's accessible name. */
  label: string;
  /** What the state means, for the legend's title and screen readers. */
  hint: string;
  family: SlotFamily | null;
  fill: string;
  border: string;
  text: string;
  pattern?: string;
  icon?: SlotStatusIconName;
  interactive: boolean;
  contrastExempt?: true;
  /** Cell classes; the colours follow the theme through the palette's variables. */
  className: string;
  /** Legend swatch: the cell's own fill, border and pattern. */
  swatchClassName: string;
}

const SLOT_STATUS_PAINT: Record<SlotStatusKey, SlotStatusPaint> = {
  available: {
    label: "Open",
    hint: "Open to book.",
    family: "open",
    interactive: true,
  },
  selected: {
    label: "Picked",
    hint: "You have picked this time.",
    family: "picked",
    icon: "check",
    interactive: true,
  },
  thisEvent: {
    label: "This booking",
    hint: "Belongs to the booking you are working on.",
    family: "thisBooking",
    pattern: "border-2",
    icon: "person",
    interactive: true,
  },
  fullyBooked: {
    label: "Booked",
    hint: "Already taken.",
    family: "booked",
    icon: "lock",
    interactive: false,
  },
  needsAttention: {
    label: "Needs attention",
    hint: "A booked session outside the published hours.",
    family: "alert",
    icon: "warning",
    interactive: false,
  },
  onHold: {
    label: "On hold",
    hint: "Held for a booking that is not confirmed yet: a checkout in progress, a request awaiting an answer or payment, or an unpaid trial.",
    family: "flux",
    icon: "hourglass",
    interactive: false,
  },
  partiallyBooked: {
    label: "Partly taken",
    hint: "Part of this half-hour is taken — choose another time.",
    family: "flux",
    pattern: HATCH_FLUX,
    interactive: false,
  },
  rescheduling: {
    label: "Being moved",
    hint: "Released by a reschedule and waiting for a new time.",
    family: "flux",
    pattern: "border-dashed",
    icon: "move",
    interactive: false,
  },
  justTaken: {
    label: "Just taken",
    hint: "Someone booked this a moment ago.",
    family: "alert",
    pattern: STRIKE_ALERT,
    decoration: "line-through",
    interactive: false,
  },
  tooSoon: {
    label: "Too soon",
    hint: "Too close to its start for this booking — pick a later time.",
    family: "notAvailable",
    icon: "clock",
    interactive: false,
  },
  beyondHorizon: {
    label: "Too far ahead",
    hint: `Bookings open up to ${MAX_BOOKING_HORIZON_DAYS} days ahead.`,
    family: "notAvailable",
    icon: "chevrons",
    interactive: false,
  },
  limitReached: {
    label: "Limit reached",
    hint: "This plan's sessions for that week or day are already used.",
    family: "notAvailable",
    icon: "ban",
    interactive: false,
  },
  outsidePeriod: {
    label: "Outside this booking's dates",
    hint: "Inside the published hours but outside this booking's dates.",
    family: "notAvailable",
    icon: "calendar",
    interactive: false,
  },
  outsideCoHostHours: {
    label: "Outside a co-host's hours",
    hint: "Free for the host, but a co-host's available hours don't cover this time.",
    family: "notAvailable",
    icon: "people",
    interactive: false,
  },
  past: {
    label: "Past",
    hint: "Already gone; shown so the day reads whole.",
    family: "past",
    interactive: false,
    contrastExempt: true,
  },
  unavailable: {
    label: "Closed",
    hint: "Outside the published hours.",
    family: null,
    interactive: false,
    contrastExempt: true,
  },
  // A look, never a resolved state: what a learner's grid paints for every
  // reason a time cannot be picked (`paintKeyFor`).
  notAvailable: {
    label: "Not available",
    hint: "This time can't be picked.",
    family: "notAvailable",
    icon: "minus",
    interactive: false,
  },
};

export const SLOT_STATUS_KEYS = Object.keys(
  SLOT_STATUS_PAINT,
) as SlotStatusKey[];

export const SLOT_STATUS_TOKENS = Object.fromEntries(
  SLOT_STATUS_KEYS.map((key) => {
    const paint = SLOT_STATUS_PAINT[key];
    const colours = paint.family ? FAMILY_PAINT[paint.family] : CLOSED_PAINT;
    const hover =
      paint.interactive && paint.family
        ? FAMILY_PAINT[paint.family].hover
        : undefined;
    const token: SlotStatusToken = {
      label: paint.label,
      hint: paint.hint,
      family: paint.family,
      fill: colours.fill,
      border: colours.border,
      text: colours.text,
      pattern: paint.pattern,
      icon: paint.icon,
      interactive: paint.interactive,
      contrastExempt: paint.contrastExempt,
      className: [
        colours.fill,
        colours.text,
        colours.border,
        hover,
        paint.pattern,
        paint.decoration,
      ]
        .filter(Boolean)
        .join(" "),
      // No text colour and no hover: a swatch is a 14px block, not a control.
      swatchClassName: [colours.fill, colours.border, paint.pattern]
        .filter(Boolean)
        .join(" "),
    };
    return [key, token];
  }),
) as Record<SlotStatusKey, SlotStatusToken>;

/**
 * The reasons a published, unbooked time cannot be picked. They share one
 * look and differ by glyph and words; the legend lists them under one heading.
 */
export const NOT_AVAILABLE_REASON_KEYS: readonly SlotStatusKey[] = [
  "tooSoon",
  "beyondHorizon",
  "limitReached",
  "outsidePeriod",
  "outsideCoHostHours",
];

/** The legend's heading over `NOT_AVAILABLE_REASON_KEYS`, and the learner's one look. */
export const NOT_AVAILABLE_LABEL = SLOT_STATUS_TOKENS.notAvailable.label;

/** Who a grid is drawn for: a host sees every state apart, a learner picking times a near-binary grid. */
export type SlotAudience = "host" | "learner";

/** A surface is a host's when it says so, else when it allocates; the legend and the paint both read this. */
export function slotAudienceFor(
  hostSurface: boolean | undefined,
  mode: "view" | "select" | "allocate",
): SlotAudience {
  return (hostSurface ?? mode === "allocate") ? "host" : "learner";
}

/** The states a learner's grid keeps apart; every other state is a reason a time cannot be picked. */
const LEARNER_PAINTED_KEYS: ReadonlySet<SlotStatusKey> = new Set<SlotStatusKey>(
  [
    "available",
    "selected",
    "justTaken",
    "thisEvent",
    "past",
    "unavailable",
    "notAvailable",
  ],
);

/**
 * The state a cell paints as. Paint only: the cell keeps its own state for its
 * name, its tooltip and what a click does.
 */
export function paintKeyFor(
  key: SlotStatusKey,
  audience: SlotAudience,
): SlotStatusKey {
  if (audience === "host" || LEARNER_PAINTED_KEYS.has(key)) return key;
  return "notAvailable";
}

/** Time a booking wholly occupies, whichever of its states it paints. */
export function isOccupiedStatusKey(key: SlotStatusKey): boolean {
  return key === "fullyBooked" || key === "needsAttention" || key === "onHold";
}

/** The free state: a click may place a session on it. */
export function isFreeStatusKey(key: SlotStatusKey): boolean {
  return key === "available";
}

/** The cell's name for "outsideCoHostHours": the co-host's first name when exactly one is known. */
export function outsideCoHostHoursLabel(firstNames: readonly string[]): string {
  return firstNames.length === 1
    ? `Outside ${firstNames[0]}'s hours`
    : SLOT_STATUS_PAINT.outsideCoHostHours.label;
}

/**
 * An outline drawn OVER a cell's own state: the consultee's requested times
 * on the allocate grid. Not a status, so it never replaces the fill.
 */
export const REQUESTED_OUTLINE = {
  label: "Requested",
  hint: "A time the client asked for.",
  className: "ring-2 ring-inset ring-slot-this-booking-border",
  swatchClassName:
    "border-2 border-slot-this-booking-border bg-slot-this-booking-fill",
} as const;

/** The "N fit" count's text: the open family's tone that clears 4.5:1 on every header tint, in both themes. */
export const FIT_COUNT_TEXT_CLASS = "text-slot-open-text";

/**
 * Everything a cell needs except its state. Width only, no border colour:
 * Tailwind resolves two same-specificity colour utilities by stylesheet
 * order, so a colour here would silently beat the token's.
 */
export const SLOT_CELL_BASE_CLASS =
  "h-7 w-full relative transition-colors duration-75 ease-in-out border rounded-sm text-[10px] leading-tight px-1 py-0 disabled:pointer-events-none";

/** The full class string for one grid cell; callers pass a state, never a colour. */
export function slotCellClassName(
  key: SlotStatusKey,
  options?: { className?: string },
): string {
  const token = SLOT_STATUS_TOKENS[key];
  return cn(
    SLOT_CELL_BASE_CLASS,
    token.className,
    token.interactive ? "cursor-pointer" : "cursor-not-allowed",
    options?.className,
  );
}

/** The booleans a cell resolves through, in the precedence they apply. */
export interface SlotVisualFlags {
  isSelected: boolean;
  /** Selected, but the latest poll says someone else now holds it. */
  isJustTaken?: boolean;
  isThisEventSlot: boolean;
  isRescheduling: boolean;
  isBookedForDisplay: boolean;
  /** Booked, but no published window covers the session. */
  isNeedsAttention?: boolean;
  /** Booked only by a hold: a booking that is not confirmed yet. */
  isOnHold?: boolean;
  isPartiallyBooked: boolean;
  isAvailable: boolean;
  /** Published, but outside the booking's scheduling period. */
  isOutsidePeriod?: boolean;
  /** Inside the minimum notice before a session can start. */
  isTooSoon?: boolean;
  /** Later than a 1:1 booking may be placed. */
  isBeyondHorizon?: boolean;
  /** The plan's weekly or per-day limit is used up. */
  isLimitReached?: boolean;
  /** Free, but an accepted co-host has not published it. */
  isOutsideCoHostHours?: boolean;
  isInPast: boolean;
}

/**
 * Which token a cell paints from — the one place that decision is made.
 * "Just taken" outranks "Picked" so a conflicted pick is visible for the
 * render before it is dropped; gone outranks every not-bookable reason.
 * "Needs attention" and "On hold" are kinds of booked time, so they only
 * refine a booked cell: attention over hold over booked.
 */
export function resolveSlotStatusKey(flags: SlotVisualFlags): SlotStatusKey {
  if (flags.isJustTaken) return "justTaken";
  if (flags.isSelected) return "selected";
  if (flags.isThisEventSlot) return "thisEvent";
  if (flags.isRescheduling) return "rescheduling";
  if (flags.isBookedForDisplay) {
    if (flags.isNeedsAttention) return "needsAttention";
    if (flags.isOnHold) return "onHold";
    return "fullyBooked";
  }
  if (flags.isPartiallyBooked) return "partiallyBooked";
  if (!flags.isAvailable) return "unavailable";
  if (flags.isInPast) return "past";
  if (flags.isOutsidePeriod) return "outsidePeriod";
  if (flags.isTooSoon) return "tooSoon";
  if (flags.isBeyondHorizon) return "beyondHorizon";
  if (flags.isLimitReached) return "limitReached";
  if (flags.isOutsideCoHostHours) return "outsideCoHostHours";
  return "available";
}

/** The looks a learner's grid paints, in legend order. */
export const BUYER_LEGEND_KEYS: SlotStatusKey[] = [
  "available",
  "selected",
  "justTaken",
  "notAvailable",
];

/** Everything the dashboard grid can show, in legend order. */
export const CONSULTANT_LEGEND_KEYS: SlotStatusKey[] = [
  "available",
  "selected",
  "justTaken",
  "thisEvent",
  "fullyBooked",
  "needsAttention",
  "onHold",
  "partiallyBooked",
  "rescheduling",
  ...NOT_AVAILABLE_REASON_KEYS,
  "past",
];

/**
 * The legend trimmed to the states the grid painted this render, in
 * `order`'s sequence. `null` (nothing painted yet) keeps the full set so the
 * legend does not flash empty on first load.
 */
export function legendKeysFor(
  order: readonly SlotStatusKey[],
  painted: ReadonlySet<SlotStatusKey> | null,
): SlotStatusKey[] {
  if (painted === null) return [...order];
  return order.filter((key) => painted.has(key));
}
