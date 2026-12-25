export interface Cta {
  label: string;
  href: string;
}

export interface Faq {
  question: string;
  answer: string;
}

/** A page's own colours: a deep one that carries white text, a soft tint and a rule. */
export interface Palette {
  deep: string;
  soft: string;
  line: string;
}
