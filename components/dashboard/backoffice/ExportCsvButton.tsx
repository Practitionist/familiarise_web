"use client";

import { Download, Loader2 } from "lucide-react";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  CSV_EXPORT_ROW_CAP,
  CSV_EXPORT_TRUNCATED_HEADER,
} from "@/lib/backoffice/csv-export";
import { downloadCsv } from "@/lib/csv/download-csv";

/**
 * Downloads a list as CSV from the list's own endpoint. `filters` is the query
 * the list sends without `page` and `limit`, so the file holds the rows the
 * operator is looking at across every page. Renders nothing for a viewer
 * without `lists.export`, whom the endpoint refuses.
 */
export function ExportCsvButton({
  endpoint,
  filters,
}: Readonly<{ endpoint: string; filters: URLSearchParams }>) {
  const { can } = useBackofficeCapability();
  const { toast } = useToast();
  const [exporting, setExporting] = useState(false);

  const exportCsv = async () => {
    setExporting(true);
    try {
      const params = new URLSearchParams(filters);
      params.set("format", "csv");
      const response = await downloadCsv(`${endpoint}?${params}`);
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

  if (!can("lists.export")) return null;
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
      Download CSV
    </Button>
  );
}
