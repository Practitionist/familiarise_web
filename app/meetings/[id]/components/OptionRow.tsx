"use client";

import { Check } from "lucide-react";

import { cn } from "@/utils/tailwind";

import { FOCUS } from "./ui";

/** A ruled row in the More panel: a choice with a tick, or something to open. */
export function OptionRow({
  label,
  hint,
  chosen,
  onClick,
  expanded,
}: Readonly<{
  label: string;
  hint?: string;
  chosen?: boolean;
  onClick: () => void;
  expanded?: boolean;
}>) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={chosen}
      aria-expanded={expanded}
      className={cn(
        "flex min-h-11 w-full items-center justify-between gap-4 rounded-lg border-b border-white/15 py-2 text-left",
        FOCUS,
      )}
    >
      <span>
        <span className="font-semibold">{label}</span>
        {hint && <span className="block text-sm text-zinc-300">{hint}</span>}
      </span>
      {chosen && <Check aria-hidden className="h-5 w-5 shrink-0" />}
    </button>
  );
}
