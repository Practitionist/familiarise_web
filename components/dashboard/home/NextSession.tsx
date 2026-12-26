import Link from "next/link";
import type { ReactNode } from "react";
import { Video } from "lucide-react";

import { CounterpartAvatar } from "@/components/appointments/CounterpartAvatar";
import { Button } from "@/components/ui/button";
import type { PersonVM } from "@/lib/appointments/view-model";

export interface NextSessionProps {
  /** How long until it starts: "in 25 min", "tomorrow", or "in progress". */
  away: string;
  /** Day and time, set large. */
  when: string;
  title: string;
  person: PersonVM;
  /** The line under the title: who it is with and until when. */
  detail: ReactNode;
  /** Small chips beside the title, e.g. a co-host role. */
  badges?: ReactNode;
  openHref: string;
  /** Present only while the viewer may join. */
  onJoin?: () => void;
  /** The room is being opened after a press of Join. */
  joining?: boolean;
  /** Said instead of the Join button, e.g. when joining opens. */
  joinNote?: string;
  /** Extra buttons after the two standard ones. */
  extraActions?: ReactNode;
}

/** The one black block of a Home: the session the viewer has next. */
export function NextSession({
  away,
  when,
  title,
  person,
  detail,
  badges,
  openHref,
  onJoin,
  joining,
  joinNote,
  extraActions,
}: Readonly<NextSessionProps>) {
  const ring =
    "focus-visible:ring-2 focus-visible:ring-background focus-visible:ring-offset-2 focus-visible:ring-offset-foreground";
  return (
    <section
      aria-label="Next session"
      className="flex flex-col gap-5 rounded-xl bg-foreground p-5 text-background sm:p-6 lg:flex-row lg:items-end lg:justify-between"
    >
      <div className="min-w-0">
        <h2 className="text-sm font-normal text-background/70">
          Next session, {away}
        </h2>
        <p className="mt-1 break-words text-3xl font-semibold tracking-tight tabular-nums sm:text-4xl">
          {when}
        </p>
        <div className="mt-4 flex items-center gap-3">
          <CounterpartAvatar
            counterpart={person}
            className="h-10 w-10 shrink-0"
            fallbackClassName="bg-background/15 text-background text-sm"
          />
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-2 font-medium">
              <span className="break-words">{title}</span>
              {badges}
            </p>
            <p className="break-words text-sm text-background/70">{detail}</p>
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 lg:shrink-0 lg:justify-end">
        {onJoin && (
          <Button
            type="button"
            onClick={onJoin}
            disabled={joining}
            className={`min-h-10 gap-2 bg-background px-6 text-foreground hover:bg-background/90 ${ring}`}
          >
            <Video className="h-4 w-4" aria-hidden />
            {joining ? "Joining…" : "Join"}
          </Button>
        )}
        {!onJoin && joinNote && (
          <p className="mr-2 text-sm text-background/70">{joinNote}</p>
        )}
        <Button
          asChild
          variant="outline"
          className={`min-h-10 border-background/30 bg-transparent text-background hover:bg-background/10 hover:text-background ${ring}`}
        >
          <Link href={openHref}>Open booking</Link>
        </Button>
        {extraActions}
      </div>
    </section>
  );
}
