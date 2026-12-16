"use client";

import {
  ArrowRightLeft,
  Ban,
  Calendar,
  Check,
  ChevronsRight,
  Clock,
  Hourglass,
  Lock,
  Minus,
  TriangleAlert,
  User,
  Users,
} from "lucide-react";

import type { SlotStatusIconName } from "@/lib/scheduling/interval-status-tokens";
import { cn } from "@/utils/tailwind";

const ICONS = {
  lock: Lock,
  person: User,
  people: Users,
  check: Check,
  move: ArrowRightLeft,
  hourglass: Hourglass,
  warning: TriangleAlert,
  clock: Clock,
  chevrons: ChevronsRight,
  ban: Ban,
  calendar: Calendar,
  minus: Minus,
} as const satisfies Record<SlotStatusIconName, unknown>;

/** The glyph that tells a state apart without its colour; always decorative. */
export function SlotStatusIcon({
  name,
  className,
}: Readonly<{ name: SlotStatusIconName | undefined; className?: string }>) {
  if (!name) return null;
  const Icon = ICONS[name];
  return (
    <Icon
      aria-hidden="true"
      focusable="false"
      data-slot-icon={name}
      className={cn("h-2.5 w-2.5 shrink-0", className)}
    />
  );
}
