"use client";

import { Info } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

/**
 * The "Key" button: the status legend in a popover, so it costs the grid no
 * height. A click or Enter opens it and moves focus into it; tabbing onto the
 * button shows it while focus stays on the button. Escape, a press outside and
 * focus moving on close it.
 */
export function SlotKeyButton({ children }: Readonly<{ children: ReactNode }>) {
  const [open, setOpen] = useState(false);
  // Shown by focus alone: the next press keeps it open and moves focus in.
  const [peeking, setPeeking] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setPeeking(false);
      }}
    >
      <PopoverTrigger
        asChild
        // The Tab key is released on the element it moved focus to, so this is
        // keyboard focus arriving: never a pointer press, nor focus handed back
        // by the closing popover.
        onKeyUp={(event) => {
          if (event.key !== "Tab" || open) return;
          setOpen(true);
          setPeeking(true);
        }}
        onClick={(event) => {
          // This handler owns the toggle, so a press while peeking keeps the key open.
          event.preventDefault();
          if (open && peeking) contentRef.current?.focus();
          else setOpen(!open);
          setPeeking(false);
        }}
      >
        <Button variant="outline" size="sm">
          <Info aria-hidden className="mr-1.5 h-4 w-4" />
          Key
        </Button>
      </PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        align="end"
        aria-label="What the colours mean"
        className="w-80 space-y-2 p-3"
        onOpenAutoFocus={(event) => {
          if (peeking) event.preventDefault();
        }}
      >
        <p className="text-xs font-semibold text-foreground">Shown this week</p>
        {children}
      </PopoverContent>
    </Popover>
  );
}
