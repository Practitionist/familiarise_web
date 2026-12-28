import type { Faq } from "./types";
import { Section } from "./Section";

/** Native disclosure, so every answer is in the HTML and works without scripts. */
export function Faqs({
  items,
  flush,
}: Readonly<{ items: Faq[]; flush?: boolean }>) {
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
    <Section title="Good to know" split flush={flush}>
      <script
        type="application/ld+json"
        // Escaping `<` stops an answer from closing the script block.
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(jsonLd).replace(/</g, String.raw`\u003c`),
        }}
      />
      {items.map((faq, i) => (
        <details
          key={faq.question}
          open={i === 0}
          className="border-t-[1.5px] border-page-line"
        >
          <summary className="cursor-pointer list-none py-5 text-lg font-semibold md:text-xl [&::-webkit-details-marker]:hidden">
            {faq.question}
          </summary>
          <p className="max-w-[40em] pb-6">{faq.answer}</p>
        </details>
      ))}
    </Section>
  );
}
