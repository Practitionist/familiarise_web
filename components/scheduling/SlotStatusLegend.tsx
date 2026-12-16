"use client";

/**
 * The key for every time grid, driven off SLOT_STATUS_TOKENS so a new state
 * cannot be painted without appearing here. Each swatch repeats the cell's
 * pattern and glyph, so the key works without colour too. The not-available
 * reasons share one look, so they sit together under one heading.
 */

import { useId } from "react";

import { SlotStatusIcon } from "@/components/scheduling/SlotStatusIcon";
import {
  NOT_AVAILABLE_LABEL,
  NOT_AVAILABLE_REASON_KEYS,
  REQUESTED_OUTLINE,
  SLOT_STATUS_TOKENS,
  type SlotStatusKey,
} from "@/lib/scheduling/interval-status-tokens";
import { cn } from "@/utils/tailwind";

interface SlotStatusLegendProps {
  keys: SlotStatusKey[];
  className?: string;
  /**
   * Live cell counts per state for the painted week, shown as a suffix
   * ("Open · 12"); absent while loading.
   */
  counts?: ReadonlyMap<SlotStatusKey, number>;
  /** Adds the "Requested" outline row (allocate grid only). */
  showRequested?: boolean;
}

const LIST_CLASS = "flex flex-wrap items-center gap-x-3 gap-y-1.5";
const ITEM_CLASS = "flex items-center gap-1.5 text-xs text-muted-foreground";

function halfHours(count: number): string {
  return `${count} half-hour${count === 1 ? "" : "s"} this week`;
}

function LegendItem({
  statusKey,
  count,
}: Readonly<{ statusKey: SlotStatusKey; count: number | undefined }>) {
  const token = SLOT_STATUS_TOKENS[statusKey];
  return (
    <li className={ITEM_CLASS} title={token.hint}>
      <span
        aria-hidden="true"
        data-legend-swatch={statusKey}
        className={cn(
          "flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border",
          token.swatchClassName,
          token.text,
        )}
      >
        <SlotStatusIcon name={token.icon} className="h-2 w-2" />
      </span>
      <span aria-hidden>
        {count === undefined ? token.label : `${token.label} · ${count}`}
      </span>
      <span className="sr-only">
        {`${token.label}: ${token.hint}${count === undefined ? "" : `, ${halfHours(count)}`}`}
      </span>
    </li>
  );
}

export function SlotStatusLegend({
  keys,
  className,
  counts,
  showRequested = false,
}: Readonly<SlotStatusLegendProps>) {
  const reasonsHeadingId = useId();
  const reasons = keys.filter((key) => NOT_AVAILABLE_REASON_KEYS.includes(key));
  const states = keys.filter((key) => !NOT_AVAILABLE_REASON_KEYS.includes(key));
  return (
    <ul
      className={cn(LIST_CLASS, className)}
      aria-label="What the colours and patterns mean"
    >
      {states.map((key) => (
        <LegendItem key={key} statusKey={key} count={counts?.get(key)} />
      ))}
      {showRequested && (
        <li className={ITEM_CLASS} title={REQUESTED_OUTLINE.hint}>
          <span
            aria-hidden="true"
            className={cn(
              "h-3.5 w-3.5 shrink-0 rounded-sm",
              REQUESTED_OUTLINE.swatchClassName,
            )}
          />
          <span aria-hidden>{REQUESTED_OUTLINE.label}</span>
          <span className="sr-only">
            {`${REQUESTED_OUTLINE.label}: ${REQUESTED_OUTLINE.hint}`}
          </span>
        </li>
      )}
      {reasons.length > 0 && (
        <li className="basis-full space-y-1.5">
          <p
            id={reasonsHeadingId}
            className="text-xs font-medium text-foreground"
          >
            {NOT_AVAILABLE_LABEL}
          </p>
          <ul aria-labelledby={reasonsHeadingId} className={LIST_CLASS}>
            {reasons.map((key) => (
              <LegendItem key={key} statusKey={key} count={counts?.get(key)} />
            ))}
          </ul>
        </li>
      )}
    </ul>
  );
}
