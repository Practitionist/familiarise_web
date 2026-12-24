import Image from "next/image";
import type { ReactNode } from "react";

import { cn } from "@/utils/tailwind";

import { CtaLink } from "./CtaLink";
import { LEAD, WRAP } from "./Section";
import type { Cta } from "./types";

export function Hero({
  title,
  subtitle,
  note,
  cta,
  ctaClassName,
}: Readonly<{
  title: string;
  subtitle: string;
  note?: ReactNode;
  cta: Cta;
  ctaClassName?: string;
}>) {
  return (
    <header className={cn(WRAP, "pb-10 pt-8 md:pt-12")}>
      <h1 className="max-w-[10.5em] text-balance font-headline text-[clamp(2.75rem,7.2vw,10rem)] font-extrabold leading-none tracking-[-0.045em]">
        {title}
      </h1>
      <div className="mt-7 grid items-end gap-8 md:grid-cols-[minmax(0,1fr)_auto]">
        <div>
          <p className={LEAD}>{subtitle}</p>
          {note && <div className="mt-3 text-[0.9375rem]">{note}</div>}
        </div>
        <CtaLink cta={cta} className={ctaClassName} />
      </div>
    </header>
  );
}

/** The coloured band under a hero that holds the page's main picture or demo. */
export function Stage({
  tone = "deep",
  photo,
  caption,
  children,
}: Readonly<{
  tone?: "deep" | "soft";
  /** A photo behind the content, tinted with the page's deep colour. */
  photo?: string;
  caption?: string;
  children: ReactNode;
}>) {
  return (
    <>
      <div
        className={cn(
          "relative isolate overflow-hidden py-[clamp(1.75rem,5vw,4.75rem)]",
          tone === "deep" ? "bg-page-deep" : "bg-page-soft",
        )}
      >
        {photo && (
          <Image
            src={photo}
            alt=""
            fill
            sizes="100vw"
            className="-z-10 object-cover opacity-75"
          />
        )}
        <div className={cn(WRAP, "grid place-items-center")}>{children}</div>
      </div>
      {caption && (
        <p className="px-5 py-3 text-center text-sm text-zinc-600">{caption}</p>
      )}
    </>
  );
}

/** A real screen of the product, shown as the page's main picture. */
export function Screen({
  src,
  alt,
  width,
  height,
  priority,
  className,
}: Readonly<{
  src: string;
  alt: string;
  width: number;
  height: number;
  priority?: boolean;
  className?: string;
}>) {
  return (
    <Image
      src={src}
      alt={alt}
      width={width}
      height={height}
      priority={priority}
      sizes="(min-width: 1500px) 1400px, 94vw"
      className={cn(
        "h-auto w-full max-w-[1400px] rounded-[18px] shadow-[0_30px_80px_rgba(0,0,0,0.45)]",
        className,
      )}
    />
  );
}
