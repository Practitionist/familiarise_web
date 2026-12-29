"use client";

import { useEffect, useId, useState, type ReactNode } from "react";

import { PanelRow } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import { cn } from "@/utils/tailwind";

/**
 * One row of an account panel and the editor it opens. The editor is mounted on
 * first opening and then only hidden, so closing the row keeps what was typed.
 */
export function AccountRow({
  id,
  title,
  detail,
  action,
  destructive = false,
  open,
  onOpenChange,
  children,
}: Readonly<{
  /** An in-page anchor; arriving on it opens the row. */
  id?: string;
  title: string;
  detail: ReactNode;
  action: string;
  destructive?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}>) {
  const regionId = useId();
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);

  useEffect(() => {
    if (!id) return;
    const arrive = () => {
      if (window.location.hash !== `#${id}`) return;
      onOpenChange(true);
      document.getElementById(id)?.scrollIntoView();
    };
    arrive();
    window.addEventListener("hashchange", arrive);
    return () => window.removeEventListener("hashchange", arrive);
  }, [id, onOpenChange]);

  return (
    <li id={id} className="scroll-mt-24">
      <ul>
        <PanelRow
          title={title}
          detail={detail}
          actions={
            <Button
              type="button"
              variant="ghost"
              className={cn(
                "h-10",
                destructive && "text-red-700 hover:text-red-700",
              )}
              aria-expanded={open}
              aria-controls={mounted ? regionId : undefined}
              aria-label={`${open ? "Close" : action}: ${title}`}
              onClick={() => onOpenChange(!open)}
            >
              {open ? "Close" : action}
            </Button>
          }
        />
      </ul>
      {mounted && (
        <div
          id={regionId}
          hidden={!open}
          className="border-t border-border px-4 py-4 sm:px-5"
        >
          {children}
        </div>
      )}
    </li>
  );
}
