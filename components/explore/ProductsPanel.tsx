import Link from "next/link";
import type { ReactNode } from "react";

export const PANEL_BUTTON =
  "inline-flex min-h-12 items-center rounded-xl bg-page-deep px-5 py-2.5 font-bold text-white focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep";
export const PANEL_LINK =
  "inline-flex min-h-11 items-center font-bold underline underline-offset-[5px] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep";

/** What stands where the covers would, when there are none to show. */
export function ProductsPanel({
  title,
  text,
  children,
}: Readonly<{ title: string; text: string; children: ReactNode }>) {
  return (
    <div className="rounded-[20px] bg-page-soft px-7 py-12">
      <h2 className="mb-2 font-headline text-[clamp(1.625rem,3vw,2.375rem)] font-extrabold leading-tight tracking-[-0.03em]">
        {title}
      </h2>
      <p>{text}</p>
      <div className="mt-5 flex flex-wrap items-center gap-4">{children}</div>
    </div>
  );
}

export function NoProductsYet() {
  return (
    <ProductsPanel
      title="No digital products yet"
      text="Guides, templates and packs show up here once experts publish them. Until then, you can ask an expert directly."
    >
      <Link href="/explore/experts" className={PANEL_BUTTON}>
        Find an expert
      </Link>
      <Link href="/become-an-expert" className={PANEL_LINK}>
        Become an expert
      </Link>
    </ProductsPanel>
  );
}
