import { ChevronDown } from "lucide-react";

import { Section } from "./Section";
import type { Faq } from "./types";

/** Native disclosure, so every answer is in the HTML and works without scripts. */
export function Faqs({
  title,
  intro,
  items,
}: Readonly<{ title: string; intro?: string; items: Faq[] }>) {
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: items.map((faq) => ({
      "@type": "Question",
      name: faq.question,
      acceptedAnswer: { "@type": "Answer", text: faq.answer },
    })),
  };
  return (
    <Section title={title} intro={intro}>
      <script
        type="application/ld+json"
        // Escaping `<` stops an answer from closing the script block.
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c"),
        }}
      />
      <div className="space-y-3">
        {items.map((faq) => (
          <details
            key={faq.question}
            className="group rounded-2xl border border-border bg-card px-5"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-5 text-fluid-lg font-semibold text-foreground [&::-webkit-details-marker]:hidden">
              {faq.question}
              <ChevronDown className="h-5 w-5 shrink-0 transition-transform group-open:rotate-180" />
            </summary>
            <p className="pb-5 leading-relaxed text-muted-foreground">
              {faq.answer}
            </p>
          </details>
        ))}
      </div>
    </Section>
  );
}
