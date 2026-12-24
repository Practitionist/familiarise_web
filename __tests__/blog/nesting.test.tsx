import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { ArticleBody } from "@/components/blog/ArticleBody";
import { ArticleLayout } from "@/components/blog/ArticleLayout";
import { BlogHome } from "@/components/blog/BlogHome";
import { loadArticles } from "@/lib/blog/loader";

const tags = (html: string) => html.match(/<\/?[a-z][a-z0-9]*/g);

// A browser rebuilds invalid nesting (a div in a p), and React then fails to hydrate the page.
const expectKeptAsWritten = (html: string, name: string) => {
  const page = document.createElement("div");
  page.innerHTML = html;
  expect(tags(page.innerHTML), name).toEqual(tags(html));
};

it("every article is HTML a browser keeps as written", async () => {
  const articles = loadArticles();
  for (const article of articles) {
    const html = renderToStaticMarkup(
      <ArticleLayout article={article} articles={articles}>
        {await ArticleBody({ article })}
      </ArticleLayout>,
    );
    expectKeptAsWritten(html, article.slug);
  }
});

it("so is the blog home", () => {
  const html = renderToStaticMarkup(<BlogHome articles={loadArticles()} />);
  expectKeptAsWritten(html, "home");
});
