import Link from "next/link";
import type { ReactNode } from "react";

import { FOCUS, TEXT_LINK } from "./styles";

export const PANEL_BUTTON = `inline-flex min-h-12 items-center rounded-xl bg-page-deep px-5 py-2.5 font-bold text-white ${FOCUS}`;

/** What stands where the list would, when there is no list to show. */
export function WarmPanel({
  title,
  text,
  children,
}: Readonly<{ title: string; text: string; children: ReactNode }>) {
  return (
    <div className="rounded-[20px] bg-page-soft px-7 py-12">
      <h3 className="mb-2 font-headline text-[clamp(1.625rem,3vw,2.375rem)] font-extrabold leading-tight tracking-[-0.03em]">
        {title}
      </h3>
      <p>{text}</p>
      <div className="mt-5 flex flex-wrap items-center gap-4">{children}</div>
    </div>
  );
}

export function NoPrograms({ kind }: Readonly<{ kind: string }>) {
  return (
    <WarmPanel
      title={`No ${kind} to book right now`}
      text="You can still talk something through one to one, or teach a class or webinar yourself."
    >
      <Link href="/explore/experts" className={PANEL_BUTTON}>
        Find an expert for a one-to-one call
      </Link>
      <Link href="/become-an-expert" className={TEXT_LINK}>
        Teach a class or webinar
      </Link>
    </WarmPanel>
  );
}
