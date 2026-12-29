"use client";

import { useMutation } from "@tanstack/react-query";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/use-toast";
import {
  isExpectedRefusal,
  userMessageFrom,
} from "@/lib/errors/client-refusal";

import { openEvidenceCase } from "./get-paid-api";

/**
 * Opens the support case for this account's cheque or statement, linked to the account so an
 * administrator's approval accepts a file from it, and lands on its page, which takes the upload.
 */
export function SendChequeButton({
  accountId,
}: Readonly<{ accountId: string }>) {
  const router = useRouter();
  const { toast } = useToast();
  const mutation = useMutation({
    mutationFn: () => openEvidenceCase(accountId),
    onSuccess: ({ caseKey }) => router.push(`/dashboard/support/${caseKey}`),
    onError: (error) =>
      toast({
        title: "Could not open the case",
        description: isExpectedRefusal(error)
          ? userMessageFrom(error)
          : "Could not open the case for this account. Try again.",
        variant: "destructive",
      }),
  });
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={mutation.isPending}
      onClick={() => mutation.mutate()}
    >
      Send a cancelled cheque
    </Button>
  );
}
