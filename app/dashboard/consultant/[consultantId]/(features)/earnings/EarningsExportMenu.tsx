"use client";

import { ChevronDown, Download, Loader2 } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import { recentFinancialYears } from "@/lib/backoffice/tds-schemas";
import { downloadCsv } from "@/lib/csv/download-csv";

/** Downloads the signed-in expert's personal earnings and TDS records for the period they pick. */
export function EarningsExportMenu({ now }: Readonly<{ now: Date }>) {
  const { toast } = useToast();
  const [downloading, setDownloading] = useState(false);
  const [thisYear, lastYear] = recentFinancialYears(now);

  const download = async (fy?: string) => {
    setDownloading(true);
    try {
      await downloadCsv(
        `/api/consultant/earnings/export${fy ? `?fy=${fy}` : ""}`,
      );
    } catch {
      toast({
        title: "Couldn't download your earnings. Try again.",
        variant: "destructive",
      });
    } finally {
      setDownloading(false);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="gap-1.5"
          disabled={downloading}
        >
          {downloading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
          ) : (
            <Download className="h-3.5 w-3.5" aria-hidden />
          )}
          Export earnings and TDS
          <ChevronDown className="h-3.5 w-3.5" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
          Your personal earnings and TDS records, as a CSV file
        </DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => void download(thisYear)}>
          This financial year ({thisYear})
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void download(lastYear)}>
          Last financial year ({lastYear})
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void download()}>
          All years
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
