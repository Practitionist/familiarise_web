"use client";

import Image from "next/image";
import Link from "next/link";

import type { PublicProductCard } from "@/lib/data/digital-products-public";
import { DIGITAL_PRODUCT_CATEGORY_LABEL } from "@/lib/digital-products/constants";
import { ProductCardPrice } from "@/components/digital-products/StruckPrice";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { RatingBadge } from "@/components/digital-products/reviews/StarRating";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { FOCUS } from "@/components/explore/details/styles";
import { cn } from "@/utils/tailwind";

/** The expert's files on sale; each card opens the product page to buy. */
export function ProfileProducts({
  products,
}: Readonly<{ products: PublicProductCard[] }>) {
  const { gstRegistered } = useBuyerPrice();
  if (products.length === 0) return null;
  return (
    <DetailsSection
      id="products"
      title="Digital products"
      intro="Pay once, download any time."
    >
      <ul className="grid gap-7 [grid-template-columns:repeat(auto-fill,minmax(min(100%,15rem),1fr))]">
        {products.map((product) => (
          <li key={product.id}>
            <Link
              href={`/explore/products/${product.slug}`}
              className={cn("group block h-full rounded-[20px]", FOCUS)}
            >
              {product.coverImagePath && (
                <span className="relative mb-3 block aspect-[4/3] overflow-hidden rounded-[20px] bg-page-soft">
                  <Image
                    src={product.coverImagePath}
                    alt=""
                    fill
                    sizes="(min-width: 1280px) 300px, (min-width: 768px) 50vw, 100vw"
                    className="object-cover"
                  />
                </span>
              )}
              <h3 className="break-words text-xl font-bold leading-snug group-hover:underline">
                {product.title}
              </h3>
              {product.subtitle && (
                <p className="line-clamp-2 text-[0.9375rem] text-zinc-600">
                  {product.subtitle}
                </p>
              )}
              <p className="text-sm text-zinc-600">
                {DIGITAL_PRODUCT_CATEGORY_LABEL[product.category]} ·{" "}
                {product.fileCount} {product.fileCount === 1 ? "file" : "files"}
              </p>
              <p className="mt-1 whitespace-nowrap font-headline text-2xl font-extrabold">
                <ProductCardPrice
                  pricePaise={product.pricePaise}
                  struckPricePaise={product.struckPricePaise}
                  struckUntil={product.struckUntil}
                  gstRegistered={gstRegistered}
                />
              </p>
              <p className="flex flex-wrap items-center gap-x-2 text-sm">
                <RatingBadge rating={product.rating} />
                <span className="font-bold">View →</span>
              </p>
            </Link>
          </li>
        ))}
      </ul>
    </DetailsSection>
  );
}
