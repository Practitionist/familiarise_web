import type { DigitalProductCategory } from "@prisma/client";
import Image from "next/image";
import type { CSSProperties } from "react";

import { DIGITAL_PRODUCT_CATEGORY_LABEL } from "@/lib/digital-products/constants";
import { cn } from "@/utils/tailwind";

/** A drawn cover per category, for a product with none uploaded. */
const STYLES: Record<
  DigitalProductCategory,
  { box: CSSProperties; title?: string }
> = {
  DOCUMENT: { box: { background: "#ffd93b", color: "#1c1a17" } },
  TEMPLATE: {
    box: {
      background:
        "#1c1a17 repeating-linear-gradient(0deg, transparent 0 27px, #ffffff1f 27px 28px)",
      color: "#fff",
    },
    title: "text-[#ffe27a]",
  },
  ARCHIVE: {
    box: { background: "#0d2b22", color: "#8ff0bd" },
    title: "font-mono text-[10cqw]",
  },
  IMAGE: {
    box: {
      background:
        "linear-gradient(90deg, transparent 44px, #c9372c66 44px 46px, transparent 46px), #f3eee1",
      color: "#1c1a17",
      border: "1.5px solid #bcb29a",
    },
    title: "italic",
  },
  AUDIO: {
    box: {
      background:
        "repeating-radial-gradient(circle at 100% 0, #14264f 0 16px, #1f3a75 16px 32px)",
      color: "#fff",
    },
    title: "bg-[#14264f] p-2",
  },
  VIDEO: { box: { background: "#8c1c13", color: "#fff" } },
};

export function ProductCover({
  title,
  category,
  seller,
  imagePath,
  compact = false,
  sizes = "(min-width: 1280px) 20vw, (min-width: 768px) 33vw, 50vw",
}: Readonly<{
  title: string;
  category: DigitalProductCategory;
  seller: string;
  imagePath: string | null;
  sizes?: string;
  /** A small tile for a list row: the colour and category, no drawn title. */
  compact?: boolean;
}>) {
  const shape =
    "relative aspect-[4/5] w-full overflow-hidden rounded-[6px_18px_18px_6px] shadow-[inset_8px_0_0_#00000026,0_16px_30px_-18px_#0007] transition-transform duration-200 motion-safe:group-hover:-translate-y-1.5";
  if (imagePath) {
    return (
      <div
        className={cn(
          compact
            ? "relative aspect-[4/5] w-full overflow-hidden rounded-md"
            : shape,
          "bg-page-soft",
        )}
      >
        <Image
          src={imagePath}
          alt=""
          fill
          sizes={sizes}
          className="object-cover"
        />
      </div>
    );
  }
  const style = STYLES[category];
  if (compact) {
    return (
      <div
        aria-hidden="true"
        className="flex aspect-[4/5] w-full items-center justify-center overflow-hidden rounded-md text-[10px] font-bold uppercase"
        style={style.box}
      >
        {DIGITAL_PRODUCT_CATEGORY_LABEL[category].slice(0, 3)}
      </div>
    );
  }
  return (
    <div
      aria-hidden="true"
      className={cn(
        shape,
        "flex flex-col justify-between gap-2 py-4 pl-[18px] pr-2.5 [container-type:inline-size] md:py-5 md:pl-6 md:pr-5",
      )}
      style={style.box}
    >
      <span className="text-xs font-bold md:text-sm">
        {DIGITAL_PRODUCT_CATEGORY_LABEL[category]}
      </span>
      {category === "VIDEO" && (
        <span className="mb-auto text-[36cqw] leading-none text-[#ffb4a8]">
          ▶
        </span>
      )}
      <span
        className={cn(
          "line-clamp-5 break-words font-headline text-[13cqw] font-extrabold leading-none tracking-[-0.04em]",
          style.title,
        )}
      >
        {title}
      </span>
      <span className="truncate text-xs font-bold md:text-sm">{seller}</span>
    </div>
  );
}
