import { OUTLINE, PRIMARY } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

export const AUTH_H1 =
  "text-balance font-headline text-[clamp(2rem,3.6vw,3.75rem)] font-extrabold leading-[1.05] tracking-[-0.04em]";
export const AUTH_H2 =
  "font-headline text-[1.375rem] font-extrabold leading-tight tracking-[-0.025em]";
export const AUTH_LABEL = "text-base font-bold leading-snug";
export const AUTH_FIELD =
  "h-12 rounded-xl border-zinc-300 bg-white text-base shadow-none sm:text-base";
export const AUTH_CODE_FIELD =
  "h-14 text-center font-headline text-2xl font-extrabold tracking-[0.3em] sm:text-2xl";
export const AUTH_HINT = "text-[0.9375rem] text-zinc-600";
export const AUTH_FIELD_ERROR = "text-[0.9375rem] font-medium text-red-700";
export const AUTH_PRIMARY = cn(PRIMARY, "w-full");
export const AUTH_OUTLINE = cn(OUTLINE, "w-full border-zinc-300");
export const AUTH_LINK =
  "inline-flex min-h-11 items-center text-left font-bold underline underline-offset-4 hover:opacity-75 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-zinc-950 disabled:opacity-60";
/** A link inside a sentence, where a 44px box would break the line. */
export const AUTH_INLINE_LINK =
  "font-semibold text-zinc-950 underline underline-offset-4 hover:opacity-75";
