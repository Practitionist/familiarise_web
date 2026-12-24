export interface Cta {
  label: string;
  href: string;
}

export interface Card {
  title: string;
  description: string;
  href?: string;
}

export interface Faq {
  question: string;
  answer: string;
}

/** A real customer's words. Pages leave the list empty until there is one. */
export interface Quote {
  text: string;
  name: string;
  role: string;
}
