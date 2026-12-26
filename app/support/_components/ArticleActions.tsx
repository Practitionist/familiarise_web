"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

import { FOCUS } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";
import {
  articleToMarkdown,
  type SupportArticle,
} from "../_data/support-content";

/** Copies the guide as markdown, to paste into a message or an assistant. */
export function ArticleActions({ article }: { article: SupportArticle }) {
  const [copied, setCopied] = useState(false);
  // Repeated copies replace the pending reset instead of racing it, and the
  // timer never outlives the component.
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    [],
  );

  async function copy() {
    if (resetTimer.current) clearTimeout(resetTimer.current);
    try {
      await navigator.clipboard.writeText(articleToMarkdown(article));
      setCopied(true);
      resetTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <button
      type="button"
      onClick={copy}
      className={cn(
        "inline-flex min-h-11 items-center gap-2 font-semibold underline underline-offset-4",
        FOCUS,
      )}
    >
      {copied ? (
        <Check className="h-4 w-4" aria-hidden />
      ) : (
        <Copy className="h-4 w-4" aria-hidden />
      )}
      <span role="status">{copied ? "Copied" : "Copy this guide as text"}</span>
    </button>
  );
}
