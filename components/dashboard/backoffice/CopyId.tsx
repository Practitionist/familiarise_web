"use client";

import { Check, Copy, ExternalLink } from "lucide-react";
import { useEffect, useState, type MouseEvent } from "react";

import { cn } from "@/utils/tailwind";

const COPIED_MS = 1500;

/**
 * An id, reference, email or phone on one line with a copy button, so the
 * operator never retypes it. It never wraps: where its container is narrower
 * than the value it ends in an ellipsis, and the hover title and the copy
 * button still carry the whole value. `href` adds a link out to the vendor's
 * page for the same id.
 */
export function CopyId({
  value,
  label,
  href,
  hrefLabel,
  className,
}: Readonly<{
  value: string;
  /** What the value is ("Payment ID"): names the copy button, not shown. */
  label?: string;
  href?: string;
  hrefLabel?: string;
  className?: string;
}>) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = (event: MouseEvent<HTMLButtonElement>) => {
    // A row that opens on click must not open when its id is copied.
    event.stopPropagation();
    navigator.clipboard?.writeText(value).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };
  const name = label ?? "ID";

  return (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1.5",
        className,
      )}
      data-copyable=""
    >
      <span
        title={value}
        className="min-w-0 select-all truncate font-mono text-xs text-foreground"
      >
        {value}
      </span>
      <button
        type="button"
        onClick={copy}
        aria-label={copied ? `${name} copied` : `Copy ${name}`}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {copied ? (
          <Check className="h-3.5 w-3.5" aria-hidden />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden />
        )}
      </button>
      <output className="sr-only">{copied ? `${name} copied` : ""}</output>
      {href && (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => event.stopPropagation()}
          className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        >
          {hrefLabel ?? "Open"}
          <ExternalLink className="h-3 w-3" aria-hidden />
        </a>
      )}
    </span>
  );
}
