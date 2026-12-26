import { Badge } from "@/components/ui/badge";
import { getAuthor } from "@/lib/blog/authors";
import type { Article } from "@/lib/blog/loader";

const WORDS_PER_MINUTE = 200;

const formatDate = (date: string) =>
  new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));

export const readingMinutes = ({ body }: Pick<Article, "body">) =>
  Math.max(1, Math.round(body.split(/\s+/).length / WORDS_PER_MINUTE));

export function ArticleMeta({ article }: Readonly<{ article: Article }>) {
  return (
    <p className="text-zinc-600">
      {article.draft && (
        <Badge variant="outline" className="mr-2">
          Draft
        </Badge>
      )}
      {getAuthor(article.author).name},{" "}
      <time dateTime={article.date}>{formatDate(article.date)}</time>
      {article.updated && (
        <>
          {" "}
          (updated{" "}
          <time dateTime={article.updated}>{formatDate(article.updated)}</time>)
        </>
      )}
      . {readingMinutes(article)} minute read.
    </p>
  );
}
