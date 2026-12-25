import Link from "next/link";
import type { ReactNode } from "react";

export const PANEL_BUTTON =
  "inline-flex min-h-12 items-center rounded-xl bg-page-deep px-5 py-2.5 font-bold text-white focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep";
export const PANEL_LINK =
  "inline-flex min-h-11 items-center font-bold underline underline-offset-[5px] focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep";

/** What stands where a list would, when there is nothing to list. */
export function WarmPanel({
  title,
  text,
  level: Heading = "h2",
  children,
}: Readonly<{
  title: string;
  text: string;
  level?: "h2" | "h3";
  children: ReactNode;
}>) {
  return (
    <div className="rounded-[20px] bg-page-soft px-7 py-12">
      <Heading className="mb-2 font-headline text-[clamp(1.625rem,3vw,2.375rem)] font-extrabold leading-tight tracking-[-0.03em]">
        {title}
      </Heading>
      <p>{text}</p>
      <div className="mt-5 flex flex-wrap items-center gap-4">{children}</div>
    </div>
  );
}

export function NoProducts() {
  return (
    <WarmPanel
      title="Ask the person who’d write the guide"
      text="Talk your question through one to one. And if you have a guide, a template or a video worth sharing, you can sell it here."
    >
      <Link href="/explore/experts" className={PANEL_BUTTON}>
        Find an expert
      </Link>
      <Link href="/become-an-expert" className={PANEL_LINK}>
        Become an expert
      </Link>
    </WarmPanel>
  );
}

export function NoPrograms({ kind }: Readonly<{ kind: string }>) {
  return (
    <WarmPanel
      level="h3"
      title={`No ${kind} to book right now`}
      text="You can still talk something through one to one, or teach a class or webinar yourself."
    >
      <Link href="/explore/experts" className={PANEL_BUTTON}>
        Find an expert for a one-to-one call
      </Link>
      <Link href="/become-an-expert" className={PANEL_LINK}>
        Teach a class or webinar
      </Link>
    </WarmPanel>
  );
}
