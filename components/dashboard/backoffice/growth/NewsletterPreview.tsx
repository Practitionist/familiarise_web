"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/utils/tailwind";

import { postBroadcast, renderedMessageSchema } from "./newsletter-requests";

const SETTLE_MS = 400;

type PreviewWidth = "desktop" | "narrow";
const WIDTHS: { value: PreviewWidth; label: string }[] = [
  { value: "desktop", label: "Desktop" },
  { value: "narrow", label: "Narrow" },
];

/** `value` once it has stopped changing for `delayMs`. */
function useSettled(value: string, delayMs: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

/**
 * The message as a recipient gets it, footer included, rendered by the route
 * the send uses. It is shown only in a frame that can run no script and reach
 * nothing of this page.
 */
export function NewsletterPreview({
  subject,
  htmlBody,
}: Readonly<{ subject: string; htmlBody: string }>) {
  const [width, setWidth] = useState<PreviewWidth>("desktop");
  const body = useSettled(htmlBody, SETTLE_MS);
  const hasBody = body.trim() !== "";
  const rendered = useQuery({
    queryKey: ["admin-newsletter-render", body],
    queryFn: () =>
      postBroadcast({ mode: "render", htmlBody: body }, renderedMessageSchema),
    enabled: hasBody,
    placeholderData: keepPreviousData,
  });

  return (
    <section aria-label="Preview" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">Preview</p>
        <div className="flex gap-1">
          {WIDTHS.map((option) => (
            <Button
              key={option.value}
              type="button"
              size="sm"
              variant={width === option.value ? "secondary" : "ghost"}
              aria-pressed={width === option.value}
              onClick={() => setWidth(option.value)}
            >
              {option.label}
            </Button>
          ))}
        </div>
      </div>
      <p className="truncate text-sm text-muted-foreground">
        Subject: {subject.trim() || "(none yet)"}
      </p>
      {rendered.isError && (
        <p role="alert" className="text-sm text-destructive">
          The preview could not load.
        </p>
      )}
      {hasBody && rendered.data ? (
        <iframe
          title="Newsletter preview"
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={rendered.data.html}
          className={cn(
            "h-96 w-full rounded-md border border-border bg-background",
            width === "narrow" && "max-w-sm",
          )}
        />
      ) : (
        <p className="rounded-md border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          {hasBody
            ? "Rendering the preview…"
            : "Write the body to see it here."}
        </p>
      )}
    </section>
  );
}
