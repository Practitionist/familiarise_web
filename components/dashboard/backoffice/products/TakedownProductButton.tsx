"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { callOpsDoor } from "@/components/dashboard/backoffice/money/ops-door";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { productTakedownRequest } from "@/lib/backoffice/product-takedown";

/** The takedown behind a confirm that asks why; a refusal stays in the dialog. */
export function TakedownProductButton({
  product,
}: Readonly<{ product: { id: string; title: string } }>) {
  const { toast } = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();

  const takeDown = async (reason: string) => {
    const { url, body } = productTakedownRequest(product.id, reason);
    await callOpsDoor(url, body);
    toast({ title: `${product.title} is taken down` });
    // A takedown resolves the product's open reports, which the queue counts.
    void queryClient.invalidateQueries({ queryKey: ["backoffice-nav-counts"] });
    void queryClient.invalidateQueries({ queryKey: ["backoffice-products"] });
    // The detail page is server-rendered; re-read it.
    router.refresh();
  };

  return (
    <ConfirmDialog
      trigger={
        <Button variant="destructive" className="min-h-10">
          Take down
        </Button>
      }
      title="Take this product down?"
      description={`${product.title} comes off sale and its buyers can no longer download it. Its open reports are marked resolved. Buyers are not refunded automatically.`}
      confirmLabel="Take down"
      tone="destructive"
      requireReason={{ label: "Reason (kept in the activity log)" }}
      onConfirm={({ reason }) => takeDown(reason ?? "")}
    />
  );
}
