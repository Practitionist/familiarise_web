import type { ReactNode } from "react";

import type { AuthErrorCopy } from "@/lib/labels/auth-errors";
import { cn } from "@/utils/tailwind";

const TONES = {
  bad: "border-red-300 bg-red-50 text-red-950",
  warn: "border-amber-300 bg-amber-50 text-amber-950",
  info: "border-zinc-300 bg-zinc-50 text-zinc-950",
  good: "border-emerald-300 bg-emerald-50 text-emerald-950",
} as const;

/** A message that stays on the page: what happened, then what to do. */
export function AuthNotice({
  tone = "bad",
  title,
  children,
  action,
}: Readonly<{
  tone?: keyof typeof TONES;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
}>) {
  return (
    <div
      role={tone === "bad" || tone === "warn" ? "alert" : "status"}
      className={cn(
        "break-words rounded-2xl border p-4 text-[0.9375rem] leading-relaxed",
        TONES[tone],
      )}
    >
      {title && <p className="font-bold">{title}</p>}
      {children && <div>{children}</div>}
      {action}
    </div>
  );
}

/** A refusal shown under its field, where the title has no box of its own. */
export function failureSentence(
  copy: Pick<AuthErrorCopy, "title" | "description">,
): string {
  return copy.title ? `${copy.title}. ${copy.description}` : copy.description;
}
