"use client";

import { useState } from "react";
import { Link2, Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import {
  useExpertShareToken,
  type ExpertShareToken,
} from "@/hooks/useExpertShareHref";

interface Shareable {
  id: string;
  slug: string;
  title: string;
}

/** The product page carrying the expert's signed own-link token; null until the token is ready. */
function signedProductUrl(
  slug: string,
  share: ExpertShareToken,
): string | null {
  if (share.status !== "ready") return null;
  const query = new URLSearchParams({ via: share.via });
  return `${window.location.origin}/explore/products/${slug}?${query}`;
}

/**
 * The "Share link" button for an expert's live product, and the field that
 * shows the link when the clipboard refuses it.
 */
export function useProductShare(expertId: string) {
  const { toast } = useToast();
  // The expert's signed own-link token; a link without it would price the buyer at the marketplace rate.
  const share = useExpertShareToken(expertId);
  const [manualLink, setManualLink] = useState<{
    productId: string;
    url: string;
  } | null>(null);

  const copy = async (product: Shareable) => {
    const url = signedProductUrl(product.slug, share);
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setManualLink(null);
      toast({
        title: "Link copied",
        description: `${product.title} — buyers who first buy from you through your link stay on your personal-link fee rate.`,
      });
    } catch {
      setManualLink({ productId: product.id, url });
      toast({
        title: "Couldn't copy the link",
        description: "Select your link below the product and copy it.",
        variant: "destructive",
      });
    }
  };

  const control = (
    product: Shareable,
    variant: "ghost" | "outline" = "ghost",
  ) => {
    if (share.status === "loading") {
      return (
        <Button variant={variant} className="min-h-10" disabled>
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          Preparing link…
        </Button>
      );
    }
    if (share.status === "error") {
      return (
        <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          Couldn&apos;t prepare your link
          <Button variant={variant} className="min-h-10" onClick={share.retry}>
            Retry
          </Button>
        </span>
      );
    }
    return (
      <Button
        variant={variant}
        className="min-h-10"
        onClick={() => void copy(product)}
      >
        <Link2 className="h-4 w-4" aria-hidden />
        Share link
      </Button>
    );
  };

  const manualField = (product: Shareable) =>
    manualLink?.productId === product.id ? (
      <Input
        readOnly
        className="mt-2 max-w-xl"
        aria-label={`Your link to ${product.title}`}
        value={manualLink.url}
        onFocus={(event) => event.currentTarget.select()}
      />
    ) : null;

  return { control, manualField };
}
