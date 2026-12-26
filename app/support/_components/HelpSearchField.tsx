import { Search, X } from "lucide-react";
import type { ComponentPropsWithoutRef } from "react";

import { FOCUS } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

export function HelpSearchField({
  className,
  onClear,
  ...input
}: Readonly<
  ComponentPropsWithoutRef<"input"> & {
    /** Shows a clear button while there is something to clear. */
    onClear?: () => void;
  }
>) {
  return (
    <div className={cn("relative max-w-[44rem]", className)}>
      <Search
        aria-hidden
        className="pointer-events-none absolute left-5 top-1/2 h-5 w-5 -translate-y-1/2"
      />
      <input
        type="text"
        aria-label="Search the help centre"
        placeholder="Type a few words"
        className={cn(
          "h-14 w-full rounded-2xl border-2 border-page-deep bg-white pl-[3.25rem] pr-14 text-base placeholder:text-zinc-600",
          FOCUS,
        )}
        {...input}
      />
      {onClear && (
        <button
          type="button"
          aria-label="Clear the search"
          onClick={onClear}
          className={cn(
            "absolute right-2 top-1/2 grid h-11 w-11 -translate-y-1/2 place-items-center rounded-xl",
            FOCUS,
          )}
        >
          <X aria-hidden className="h-5 w-5" />
        </button>
      )}
    </div>
  );
}
