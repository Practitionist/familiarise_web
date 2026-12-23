type Category = {
  id: string;
  title: string;
  description: string;
  subcategories: readonly { id: string; title: string }[];
};

/** In reading order. Subcategory ids are unique: they are anchors on the blog home. */
export const BLOG_CATEGORIES = [
  {
    id: "technology",
    title: "Technology",
    description: "How software is designed and built.",
    subcategories: [
      { id: "system-design", title: "System design" },
      { id: "ai-agents", title: "AI and agents" },
    ],
  },
  {
    id: "business",
    title: "Business",
    description: "Numbers and decisions behind a young company.",
    subcategories: [{ id: "saas-metrics", title: "SaaS metrics" }],
  },
  {
    id: "finance",
    title: "Finance",
    description: "Getting help with money safely.",
    subcategories: [{ id: "choosing-an-expert", title: "Choosing an expert" }],
  },
  {
    id: "using-familiarise",
    title: "Using Familiarise",
    description: "Getting more out of sessions, on either side.",
    subcategories: [
      { id: "for-learners", title: "For learners" },
      { id: "for-experts", title: "For experts" },
    ],
  },
] as const satisfies readonly Category[];

export const CATEGORY_IDS = BLOG_CATEGORIES.map((category) => category.id);

type Filed = { category: string; subcategory: string };

export function isSubcategoryOf({ category, subcategory }: Filed): boolean {
  return BLOG_CATEGORIES.some(
    (entry) =>
      entry.id === category &&
      entry.subcategories.some(({ id }) => id === subcategory),
  );
}

/** The categories and subcategories that have an article, with their articles. */
export function categoryTree<T extends Filed>(articles: readonly T[]) {
  return BLOG_CATEGORIES.map((category) => ({
    ...category,
    subcategories: category.subcategories
      .map((subcategory) => ({
        ...subcategory,
        articles: articles.filter(
          (article) =>
            article.category === category.id &&
            article.subcategory === subcategory.id,
        ),
      }))
      .filter((subcategory) => subcategory.articles.length > 0),
  })).filter((category) => category.subcategories.length > 0);
}

/** Titles for one article's category and subcategory. */
export function placeOf(article: Filed) {
  const [category] = categoryTree([article]);
  return { category, subcategory: category.subcategories[0] };
}
