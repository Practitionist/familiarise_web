import { ChevronDown } from "lucide-react";

import { Section } from "./Section";
import type { Faq } from "./types";

/** Native disclosure, so every answer is in the HTML and works without scripts. */
export function Faqs({ items }: Readonly<{ items: Faq[] }>) {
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
    <Section title="Questions">
      <script
        type="application/ld+json"
        // Escaping `<` stops an answer from closing the script block.
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c"),
        }}
      />
      <div className="max-w-3xl">
        {items.map((faq) => (
          <details key={faq.question} className="group border-b border-border">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 font-medium text-foreground [&::-webkit-details-marker]:hidden">
              {faq.question}
              <ChevronDown className="w-4 h-4 shrink-0 transition-transform group-open:rotate-180" />
            </summary>
            <p className="pb-4 text-fluid-sm leading-relaxed text-muted-foreground">
              {faq.answer}
            </p>
          </details>
        ))}
      </div>
    </Section>
  );
}
