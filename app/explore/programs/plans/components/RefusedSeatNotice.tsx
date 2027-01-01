import Link from "next/link";

import { TEXT_LINK } from "@/components/explore/details/styles";
import { goHref } from "@/lib/dashboard/go";

/** The same on a phone's bar, whose action leads to the notice. */
export const REFUSED_SEAT_BAR = {
  note: "You can't book this again",
  action: "See why",
};

/** Why checkout would refuse the viewer this event, said before they go there, and the way to ask about it. */
export function RefusedSeatNotice({ reason }: Readonly<{ reason: string }>) {
  return (
    <>
      <p className="mt-3">{reason}</p>
      <Link
        href={goHref("auto", "support")}
        data-panel-action
        className={TEXT_LINK}
      >
        Contact support
      </Link>
    </>
  );
}
