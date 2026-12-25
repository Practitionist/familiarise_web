"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { MoreHorizontal } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ReportReviewDialog } from "@/components/reviews/ReportReviewDialog";

/** The card's small menu: "Report" for a signed-in viewer, "Sign in to report" for anyone else. */
export function ReviewReportMenu({
  reviewId,
  signedIn,
}: Readonly<{ reviewId: string; signedIn: boolean }>) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname() ?? "/";
  const signInHref = `/auth/signin?callbackUrl=${encodeURIComponent(
    `${pathname}#reviews`,
  )}`;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-11 w-11 flex-none text-white hover:bg-white/10 hover:text-white focus-visible:ring-white"
            aria-label="Review options"
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {signedIn ? (
            <DropdownMenuItem onSelect={() => setOpen(true)}>
              Report
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem asChild>
              <Link href={signInHref}>Sign in to report</Link>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {signedIn && (
        <ReportReviewDialog
          reviewId={reviewId}
          open={open}
          onOpenChange={setOpen}
        />
      )}
    </>
  );
}
