"use client";

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { requireJsonResponse } from "@/lib/fetch-helpers";
import { REVIEW_REPORT_REASONS } from "@/lib/labels/report-reasons";
import type { CreateReportInput } from "@/schemas/moderation";

const reportReceiptSchema = z.object({ reportReference: z.string() });

/** The body `POST /api/report` receives for a review report. */
export function reviewReportBody(
  reviewId: string,
  reason: string,
  details: string,
): CreateReportInput {
  return {
    type: "REVIEW",
    reviewId,
    reason,
    description: details.trim() || undefined,
  };
}

/** Report one review under one of the review report grounds; the route decides who may. */
export function ReportReviewDialog({
  reviewId,
  open,
  onOpenChange,
  onReported,
}: Readonly<{
  reviewId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReported?: () => void;
}>) {
  const { toast } = useToast();
  const [reason, setReason] = useState<string>(REVIEW_REPORT_REASONS[0].value);
  const [details, setDetails] = useState("");

  const report = useMutation({
    mutationFn: async () =>
      requireJsonResponse(
        await fetch("/api/report", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(reviewReportBody(reviewId, reason, details)),
        }),
        "Couldn't submit report",
      ),
    onSuccess: (data) => {
      onOpenChange(false);
      setReason(REVIEW_REPORT_REASONS[0].value);
      setDetails("");
      const reference = reportReceiptSchema.safeParse(data);
      toast({
        title: reference.success
          ? `Report ${reference.data.reportReference} received`
          : "Report received",
        description: "We will tell you here and by email when it is decided.",
      });
      onReported?.();
    },
    onError: (error: Error) =>
      toast({
        title: "Couldn't submit report",
        description: error.message,
        variant: "destructive",
      }),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Report this review</DialogTitle>
          <DialogDescription>
            Flag a review that violates community guidelines.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label
              htmlFor={`report-reason-${reviewId}`}
              className="text-xs font-medium text-foreground"
            >
              Reason
            </label>
            <Select value={reason} onValueChange={setReason}>
              <SelectTrigger id={`report-reason-${reviewId}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {REVIEW_REPORT_REASONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <label
              htmlFor={`report-details-${reviewId}`}
              className="text-xs font-medium text-foreground"
            >
              Additional context (optional)
            </label>
            <Textarea
              id={`report-details-${reviewId}`}
              value={details}
              onChange={(e) => setDetails(e.target.value)}
              rows={3}
              placeholder="Share details for our moderation team..."
            />
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={report.isPending}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => report.mutate()}
            disabled={report.isPending}
          >
            {report.isPending ? "Submitting…" : "Submit report"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
