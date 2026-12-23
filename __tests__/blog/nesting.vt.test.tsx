import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { ArticleBody } from "@/components/blog/ArticleBody";
import { ArticleLayout } from "@/components/blog/ArticleLayout";
import { loadArticles } from "@/lib/blog/loader";

const tags = (html: string) => html.match(/<\/?[a-z][a-z0-9]*/g);

// A browser rebuilds invalid nesting (a div in a p), and React then fails to hydrate the page.
it("every article is HTML a browser keeps as written", async () => {
  for (const article of loadArticles()) {
    const html = renderToStaticMarkup(
      <ArticleLayout article={article}>
        {await ArticleBody({ article })}
      </ArticleLayout>,
    );
    const page = document.createElement("div");
    page.innerHTML = html;
    expect(tags(page.innerHTML), article.slug).toEqual(tags(html));
  }
});
