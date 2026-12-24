import { Badge } from "@/components/ui/badge";
import { getAuthor } from "@/lib/blog/authors";
import type { Article } from "@/lib/blog/loader";

const formatDate = (date: string) =>
  new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T00:00:00Z`));

export function ArticleMeta({ article }: Readonly<{ article: Article }>) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
      {article.draft && <Badge variant="outline">Draft</Badge>}
      <span>{getAuthor(article.author).name}</span>
      <span aria-hidden>·</span>
      <time dateTime={article.date}>{formatDate(article.date)}</time>
      {article.updated && (
        <span>
          (updated{" "}
          <time dateTime={article.updated}>{formatDate(article.updated)}</time>)
        </span>
      )}
    </div>
  );
}
