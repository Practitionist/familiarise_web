"use client";

import { useState } from "react";
import { Download } from "lucide-react";

import { TextField } from "@/components/dashboard/form/fields";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";

/**
 * The monthly GST outward-supplies register — the GSTR-1 working file.
 *
 * The export job writes one CSV per IST calendar month into the private
 * finance bucket; the admin route exchanges that month for a short-lived
 * signed URL. The month is picked here rather than derived in the browser, so
 * the file that comes back is the one the job wrote for that IST month and not
 * for whichever month the operator's own clock is in.
 */
export function GstRegisterDownload() {
  const [period, setPeriod] = useState("");
  const href = period
    ? `/api/admin/compliance/gst-register?period=${encodeURIComponent(period)}`
    : null;

  return (
    <Panel title="GST register for one month">
      <div className="flex flex-wrap items-end gap-3 p-4 sm:p-5">
        <TextField
          id="gst-register-period"
          label="Month (India)"
          type="month"
          value={period}
          onChange={setPeriod}
          className="w-56"
        />
        {href ? (
          <Button asChild className="min-h-10">
            <a href={href} target="_blank" rel="noopener noreferrer">
              <Download className="mr-1.5 h-4 w-4" aria-hidden /> Download
            </a>
          </Button>
        ) : (
          <Button disabled className="min-h-10">
            <Download className="mr-1.5 h-4 w-4" aria-hidden /> Download
          </Button>
        )}
      </div>
      <p className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
        Every tax invoice and credit note made in that month, laid out for
        GSTR-1. A month’s file is ready from the 2nd of the next month.
      </p>
    </Panel>
  );
}
