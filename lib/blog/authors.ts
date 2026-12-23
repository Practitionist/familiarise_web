export type Author = {
  name: string;
  bio: string;
  /** The expert's profile id, when the author takes bookings on Familiarise. */
  expertProfileId?: string;
};

/** Every byline an article may name. Add the person here before their first article. */
export const BLOG_AUTHORS = {
  "familiarise-team": {
    name: "Familiarise Team",
    bio: "Articles written and checked by the people who build Familiarise.",
  },
} satisfies Record<string, Author>;

export type AuthorId = keyof typeof BLOG_AUTHORS;

export function getAuthor(id: AuthorId): Author {
  return BLOG_AUTHORS[id];
}
