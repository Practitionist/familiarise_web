"use client";

import { useRouter } from "next/navigation";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { productTakedownRequest } from "@/lib/backoffice/product-takedown";

/** The takedown door behind a confirm that asks why; a refusal stays in the dialog. */
export function TakedownProductButton({
  product,
}: Readonly<{ product: { id: string; title: string } }>) {
  const { toast } = useToast();
  const router = useRouter();

  const takeDown = async (reason: string) => {
    const { url, body } = productTakedownRequest(product.id, reason);
    await callOpsDoor(url, body);
    toast({ title: `${product.title} is taken down` });
    // The detail page is server-rendered; re-read it.
    router.refresh();
  };

  return (
    <ConfirmDialog
      trigger={<Button variant="destructive">Take down</Button>}
      title="Take this product down?"
      description={`${product.title} comes off sale and its buyers can no longer download it. Its open reports are marked resolved. Refunds go through the refund door.`}
      confirmLabel="Take down"
      tone="destructive"
      requireReason={{ label: "Reason (kept in the audit log)" }}
      onConfirm={({ reason }) => takeDown(reason ?? "")}
    />
  );
}
