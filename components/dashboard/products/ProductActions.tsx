"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Pencil } from "lucide-react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";
import { setDigitalProductLifecycle } from "@/components/offerings/editor/adapters";
import { MY_DIGITAL_PRODUCTS_QUERY_KEY } from "@/components/offerings/list/DigitalProductList";
import { useProductShare } from "@/components/offerings/list/useProductShare";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";

/** Edit, the public page, the share link and taking a live product off sale. */
export function ProductActions({
  expertId,
  product,
  live,
}: Readonly<{
  expertId: string;
  product: { id: string; slug: string; title: string };
  /** Published and not taken down. */
  live: boolean;
}>) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const share = useProductShare(expertId);
  useSetBreadcrumbLabel(product.title);

  const takeOffSale = async () => {
    await setDigitalProductLifecycle(product.id, "archive");
    toast({
      title: "Taken off sale",
      description: "Existing buyers keep their files.",
    });
    await queryClient.invalidateQueries({
      queryKey: MY_DIGITAL_PRODUCTS_QUERY_KEY,
    });
    router.refresh();
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button asChild className="min-h-10">
          <Link
            href={`/dashboard/expert/${expertId}/offerings/digital-product/${product.id}/edit`}
          >
            <Pencil className="h-4 w-4" aria-hidden />
            Edit
          </Link>
        </Button>
        {live && (
          <>
            <Button asChild variant="outline" className="min-h-10">
              <Link
                href={`/explore/products/${product.slug}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                View public page
              </Link>
            </Button>
            {share.control(product, "outline")}
            <ConfirmDialog
              trigger={
                <Button variant="ghost" className="min-h-10">
                  Take off sale
                </Button>
              }
              title="Take this product off sale?"
              description="Nobody new can buy it. Existing buyers keep their files."
              confirmLabel="Take off sale"
              onConfirm={takeOffSale}
            />
          </>
        )}
      </div>
      {share.manualField(product)}
    </div>
  );
}
