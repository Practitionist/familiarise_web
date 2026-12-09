"use client";

import { Download, Loader2 } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  CSV_EXPORT_ROW_CAP,
  CSV_EXPORT_TRUNCATED_HEADER,
} from "@/lib/backoffice/csv-export";

const FILENAME = /filename="([^"]+)"/;

function saveFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * Downloads a list as CSV from the list's own endpoint. `filters` is the query
 * the list sends without `page` and `limit`, so the file holds the rows the
 * operator is looking at across every page.
 */
export function ExportCsvButton({
  endpoint,
  filters,
}: Readonly<{ endpoint: string; filters: URLSearchParams }>) {
  const { toast } = useToast();
  const [exporting, setExporting] = useState(false);

  const exportCsv = async () => {
    setExporting(true);
    try {
      const params = new URLSearchParams(filters);
      params.set("format", "csv");
      const response = await fetch(`${endpoint}?${params}`);
      if (!response.ok) throw new Error(`Export answered ${response.status}`);
      const filename = FILENAME.exec(
        response.headers.get("Content-Disposition") ?? "",
      )?.[1];
      saveFile(await response.blob(), filename ?? "export.csv");
      if (response.headers.get(CSV_EXPORT_TRUNCATED_HEADER) === "1") {
        toast({
          title: `Exported the first ${CSV_EXPORT_ROW_CAP.toLocaleString("en-IN")} rows. Narrow the filters to export the rest.`,
        });
      }
    } catch {
      toast({
        title: "Couldn't export this list. Try again.",
        variant: "destructive",
      });
    } finally {
      setExporting(false);
    }
  };

  return (
    <Button
      type="button"
      variant="outline"
      onClick={() => void exportCsv()}
      disabled={exporting}
    >
      {exporting ? (
        <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
      ) : (
        <Download className="mr-2 h-4 w-4" aria-hidden />
      )}
      Export CSV
    </Button>
  );
}
