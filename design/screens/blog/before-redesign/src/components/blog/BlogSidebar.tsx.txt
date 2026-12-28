import Link from "next/link";

import { categoryTree } from "@/lib/blog/categories";
import type { Article } from "@/lib/blog/loader";

export function BlogSidebar({
  articles,
  current,
}: Readonly<{ articles: readonly Article[]; current?: string }>) {
  return (
    <nav aria-label="Blog categories" className="space-y-4 text-sm">
      {categoryTree(articles).map((category) => (
        <details key={category.id} open>
          <summary className="cursor-pointer font-semibold">
            {category.title}
          </summary>
          {category.subcategories.map((subcategory) => (
            <div key={subcategory.id} className="mt-2 pl-4">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {subcategory.title}
              </p>
              <ul className="mt-1 space-y-1">
                {subcategory.articles.map((article) => (
                  <li key={article.slug}>
                    <Link
                      href={`/blog/${article.slug}`}
                      aria-current={
                        article.slug === current ? "page" : undefined
                      }
                      className="block rounded-md px-2 py-1 text-muted-foreground hover:text-foreground aria-[current=page]:bg-muted aria-[current=page]:font-medium aria-[current=page]:text-foreground"
                    >
                      {article.title}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
      ))}
    </nav>
  );
}
