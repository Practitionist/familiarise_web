import Image from "next/image";

import { cn } from "@/utils/tailwind";

/** The logo in a frame; with none, the name's first letters, so a row keeps its shape. */
export function OrgLogo({
  name,
  logo,
  className,
}: Readonly<{ name: string; logo: string | null; className?: string }>) {
  const frame = cn("shrink-0 overflow-hidden rounded-[14px]", className);
  if (logo) {
    return (
      <span className={cn(frame, "relative border border-zinc-200 bg-white")}>
        <Image src={logo} alt="" fill sizes="80px" className="object-contain" />
      </span>
    );
  }
  const initials = name
    .split(/\s+/)
    .filter((word) => /^\p{Lu}/u.test(word))
    .slice(0, 2)
    .map((word) => word[0])
    .join("");
  return (
    <span
      aria-hidden="true"
      className={cn(
        frame,
        "grid place-items-center bg-page-soft font-headline font-extrabold tracking-[-0.04em] text-page-deep",
      )}
    >
      {initials || name.slice(0, 1).toUpperCase()}
    </span>
  );
}
