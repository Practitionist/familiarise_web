import { evaluate } from "@mdx-js/mdx";
import Image from "next/image";
import type { ComponentProps, ReactNode } from "react";
import * as runtime from "react/jsx-runtime";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

import {
  ARTICLE_BODY_CLASS,
  ARTICLE_H2_CLASS,
  ARTICLE_UL_CLASS,
  HEADING_OFFSET_CLASS,
} from "@/components/blog/article-classes";
import { remarkHeadingIds } from "@/lib/blog/headings";
import type { Article, Diagram } from "@/lib/blog/loader";
import { diagramHash } from "@/lib/blog/source";

function Callout({
  title,
  children,
}: Readonly<{ title?: string; children?: ReactNode }>) {
  return (
    <aside className="rounded-2xl border border-border bg-muted/40 p-5">
      {title && <p className="mb-2 font-semibold">{title}</p>}
      <div className="space-y-3">{children}</div>
    </aside>
  );
}

function ArticleImage({ src, alt }: Readonly<{ src: string; alt: string }>) {
  return (
    <Image
      src={src}
      alt={alt}
      width={0}
      height={0}
      sizes="(min-width: 768px) 42rem, 100vw"
      unoptimized
      className="h-auto w-full rounded-xl border border-border"
    />
  );
}

// A diagram keeps a readable size on a phone and scrolls sideways inside its own box.
function DiagramImage({ diagram }: Readonly<{ diagram: Diagram }>) {
  const width = diagram.width ?? 640;
  return (
    <span
      className="block overflow-x-auto rounded-xl border border-border bg-white p-3"
      tabIndex={0}
    >
      <Image
        src={diagram.src}
        alt={diagram.alt}
        width={0}
        height={0}
        unoptimized
        className="mx-auto block h-auto"
        style={{
          width,
          maxWidth: "100%",
          minWidth: Math.min(width, 640),
        }}
      />
    </span>
  );
}

const remarkPlugins = [remarkGfm, remarkHeadingIds];

function mermaidSource(node: ReactNode): string | null {
  if (!node || typeof node !== "object" || !("props" in node)) return null;
  const props = node.props;
  if (!props || typeof props !== "object") return null;
  if (!("className" in props) || props.className !== "language-mermaid") {
    return null;
  }
  return "children" in props ? String(props.children ?? "") : null;
}

/** One set of elements for both formats, so `.md` and `.mdx` look the same. */
function elements(article: Article) {
  const h2 = (props: ComponentProps<"h2">) => (
    <h2 id={props.id} className={ARTICLE_H2_CLASS}>
      {props.children}
    </h2>
  );
  return {
    // The page's own h1 is the title, so an article's headings start at h2.
    h1: h2,
    h2,
    h3: (props: ComponentProps<"h3">) => (
      <h3
        id={props.id}
        className={`${HEADING_OFFSET_CLASS} pt-2 text-xl font-bold`}
      >
        {props.children}
      </h3>
    ),
    p: (props: ComponentProps<"p">) => <p>{props.children}</p>,
    ul: (props: ComponentProps<"ul">) => (
      <ul className={ARTICLE_UL_CLASS}>{props.children}</ul>
    ),
    ol: (props: ComponentProps<"ol">) => (
      <ol
        start={props.start}
        className="list-decimal space-y-2 pl-6 marker:text-page-deep"
      >
        {props.children}
      </ol>
    ),
    blockquote: (props: ComponentProps<"blockquote">) => (
      <blockquote className="border-l-4 border-border pl-4 text-muted-foreground">
        {props.children}
      </blockquote>
    ),
    a: ({ href, children }: ComponentProps<"a">) => (
      <a
        href={href}
        rel={
          /^https?:\/\//i.test(href ?? "") ? "noopener noreferrer" : undefined
        }
        className="font-medium underline underline-offset-4"
      >
        {children}
      </a>
    ),
    pre: ({ children }: ComponentProps<"pre">) => {
      const source = mermaidSource(children);
      const diagram =
        source === null ? undefined : article.diagrams[diagramHash(source)];
      return diagram ? (
        <DiagramImage diagram={diagram} />
      ) : (
        <pre className="overflow-x-auto rounded-xl border border-border bg-muted/40 p-4 text-sm leading-relaxed">
          {children}
        </pre>
      );
    },
    code: ({ className, children }: ComponentProps<"code">) => (
      <code className={className ?? "font-mono text-[0.9em]"}>{children}</code>
    ),
    table: (props: ComponentProps<"table">) => (
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-sm">
          {props.children}
        </table>
      </div>
    ),
    th: ({ children, style }: ComponentProps<"th">) => (
      <th className="border border-border bg-muted/40 p-2" style={style}>
        {children}
      </th>
    ),
    td: ({ children, style }: ComponentProps<"td">) => (
      <td className="border border-border p-2 align-top" style={style}>
        {children}
      </td>
    ),
    img: ({ src, alt }: ComponentProps<"img">) =>
      typeof src === "string" ? (
        <ArticleImage src={src} alt={alt ?? ""} />
      ) : null,
  };
}

async function body(article: Article) {
  const components = elements(article);
  if (article.format === "md") {
    return (
      <Markdown skipHtml remarkPlugins={remarkPlugins} components={components}>
        {article.body}
      </Markdown>
    );
  }
  const { default: Content } = await evaluate(article.body, {
    ...runtime,
    remarkPlugins,
  });
  return <Content components={{ ...components, Callout }} />;
}

export async function ArticleBody({ article }: Readonly<{ article: Article }>) {
  return <div className={ARTICLE_BODY_CLASS}>{await body(article)}</div>;
}
