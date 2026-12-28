"use client";

import { X } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";

import { cn } from "@/utils/tailwind";

import { FOCUS } from "./ui";

/**
 * Chat, questions, people or more, beside the picture and never over it. Focus
 * moves in when it opens and goes back to what opened it when it closes.
 */
export function SidePanel({
  title,
  onClose,
  children,
}: Readonly<{ title: string; onClose: () => void; children: ReactNode }>) {
  const ref = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const panel = ref.current;
    const opener = document.activeElement;
    panel?.focus();
    return () => {
      const held =
        document.activeElement === document.body ||
        panel?.contains(document.activeElement);
      if (held && opener instanceof HTMLElement) opener.focus();
    };
  }, []);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      const inside =
        event.target instanceof Node && ref.current?.contains(event.target);
      // A dialog opened from the panel closes first and keeps the panel.
      if (event.key === "Escape" && inside && !event.defaultPrevented) {
        onClose();
      }
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  return (
    <section
      ref={ref}
      aria-label={title}
      tabIndex={-1}
      className={cn(
        "rm-panel flex min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl",
        FOCUS,
      )}
    >
      <div className="flex min-h-14 items-center justify-between border-b border-white/15 pl-4 pr-2 landscape-compact:min-h-11">
        <h2 className="text-lg font-bold">{title}</h2>
        <button
          type="button"
          aria-label={`Close ${title}`}
          onClick={onClose}
          className={cn("grid h-11 w-11 place-items-center rounded-xl", FOCUS)}
        >
          <X aria-hidden className="h-5 w-5" />
        </button>
      </div>
      {children}
    </section>
  );
}
