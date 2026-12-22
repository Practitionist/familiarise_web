"use client";

import { useMemo } from "react";
import { motion } from "framer-motion";
import { Star } from "lucide-react";

import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import type { PublicReviewCard } from "@/schemas/public-reviews";
import { avatarInitial } from "@/lib/data/review-privacy";

/** Quotes the learner's own words, so a review without any has no card. */
function TestimonialCard({ review }: { review: PublicReviewCard }) {
  if (!review.reviewDescription?.trim()) return null;
  return (
    <Card className="w-[350px] flex-shrink-0 mx-3 border border-zinc-800 bg-zinc-900/50 backdrop-blur-sm">
      <CardContent className="p-6">
        <div className="flex items-center gap-1 mb-4">
          {Array.from({ length: 5 }).map((_, i) => (
            <Star
              key={i}
              className={`w-4 h-4 ${i < review.rating ? "fill-white text-white" : "fill-zinc-700 text-zinc-700"}`}
            />
          ))}
        </div>
        <p className="text-zinc-300 mb-6 line-clamp-4 leading-relaxed">
          &ldquo;
          {review.reviewDescription}
          &rdquo;
        </p>
        <div className="flex items-center gap-3">
          <Avatar className="w-10 h-10 border border-zinc-700">
            <AvatarFallback className="bg-zinc-800 text-zinc-300 text-sm">
              {avatarInitial(review.learnerProfile?.user?.name ?? "") || "U"}
            </AvatarFallback>
          </Avatar>
          <div>
            <p className="font-medium text-white text-sm">
              {review.learnerProfile?.user?.name || "Anonymous"}
            </p>
            <p className="text-xs text-zinc-400">
              Session with {review.expertProfile?.user?.name}
            </p>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function TestimonialLoadingSkeleton() {
  return (
    <div className="flex-shrink-0 w-[350px] mx-3">
      <Card className="h-[200px] animate-pulse bg-zinc-800 border-0" />
    </div>
  );
}

interface TestimonialsSectionProps {
  reviews: PublicReviewCard[];
  isLoading: boolean;
}

export function TestimonialsSection({
  reviews,
  isLoading,
}: TestimonialsSectionProps) {
  // Duplicate once per row (2x per row, 4x total across both rows) for seamless CSS marquee loop
  const marqueeReviews = useMemo(() => [...reviews, ...reviews], [reviews]);

  return (
    <section
      aria-labelledby="selected-reviews-heading"
      className="py-20 md:py-32 bg-gradient-to-b from-zinc-900 via-zinc-950 to-black overflow-hidden relative"
    >
      <div className="absolute inset-0 grid-pattern opacity-20" />

      {/* Glow accents */}
      <div className="absolute top-1/2 left-0 w-96 h-96 bg-zinc-700/20 rounded-full blur-[150px] -translate-y-1/2" />
      <div className="absolute top-1/2 right-0 w-96 h-96 bg-zinc-600/15 rounded-full blur-[150px] -translate-y-1/2" />

      <div className="container mx-auto px-4 md:px-6 mb-12 relative z-10">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
          viewport={{ once: true }}
          className="text-center"
        >
          <Badge
            variant="secondary"
            className="mb-4 bg-zinc-800 text-zinc-300 hover:bg-zinc-800 border-zinc-700"
          >
            Reviews
          </Badge>
          <h2
            id="selected-reviews-heading"
            className="text-fluid-4xl font-bold text-white mb-4 tracking-tight"
          >
            Selected reviews
          </h2>
          <p className="text-lg text-zinc-400 max-w-2xl mx-auto">
            The newest reviews of 4 stars and up from learners who attended a
            session. Every review is on the expert&apos;s profile.
          </p>
        </motion.div>
      </div>

      {/* First marquee row - left to right */}
      <div className="relative mb-8">
        <div className="absolute left-0 top-0 bottom-0 w-32 bg-gradient-to-r from-zinc-950 to-transparent z-10" />
        <div className="absolute right-0 top-0 bottom-0 w-32 bg-gradient-to-l from-zinc-950 to-transparent z-10" />

        <div className="flex animate-marquee">
          {isLoading ? (
            Array.from({ length: 4 }).map((_, i) => (
              <TestimonialLoadingSkeleton key={i} />
            ))
          ) : (
            <>
              {marqueeReviews.map((review, i) => (
                <TestimonialCard
                  key={`ltr-${review.id}-${i}`}
                  review={review}
                />
              ))}
            </>
          )}
        </div>
      </div>

      {/* Second marquee row - right to left */}
      <div className="relative">
        <div className="absolute left-0 top-0 bottom-0 w-32 bg-gradient-to-r from-zinc-950 to-transparent z-10" />
        <div className="absolute right-0 top-0 bottom-0 w-32 bg-gradient-to-l from-zinc-950 to-transparent z-10" />

        <div className="flex animate-marquee-reverse">
          {isLoading ? (
            Array.from({ length: 4 }).map((_, i) => (
              <TestimonialLoadingSkeleton key={i} />
            ))
          ) : (
            <>
              {[...marqueeReviews].reverse().map((review, i) => (
                <TestimonialCard
                  key={`rtl-${review.id}-${i}`}
                  review={review}
                />
              ))}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
