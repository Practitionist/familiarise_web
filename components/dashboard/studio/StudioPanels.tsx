import Link from "next/link";
import { Play } from "lucide-react";
import type { ReactNode } from "react";

import { KindChip } from "@/components/dashboard/KindChip";
import {
  Panel,
  PanelLink,
  PanelRow,
  PanelRows,
} from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { readOwnBlogSubmissions } from "@/lib/blog-submissions/read";
import { filesToReview, latestRecordings } from "@/lib/dashboard/studio-rows";
import { readDocumentLibrary } from "@/lib/data/document-library";
import { readExpertProducts } from "@/lib/data/expert-products";
import { readRecordingLibrary } from "@/lib/data/recording-library";
import { DIGITAL_PRODUCT_CATEGORY_LABEL } from "@/lib/digital-products/constants";
import {
  countOf,
  sellerPrice,
  sellerProductStatus,
} from "@/lib/digital-products/seller-row";
import { BLOG_SUBMISSION_STATUS } from "@/lib/labels/blog-submission-labels";
import { parseLibraryQuery } from "@/lib/library/library-query";
import { timedLibraryRead } from "@/lib/library/timed-read";
import { reportSentryError } from "@/lib/observability/report";

const FILES_SHOWN = 5;
const ROWS_SHOWN = 5;

/** A panel's read, or null after reporting it, so one failure leaves the other panels. */
async function attempt<T>(op: string, read: () => Promise<T>) {
  try {
    return { value: await read() };
  } catch (error) {
    reportSentryError(error, { subsystem: "dashboard", op });
    return null;
  }
}

function Failed({
  title,
  studioHref,
}: Readonly<{ title: string; studioHref: string }>) {
  return (
    <Panel title={title} padded>
      <p role="alert" className="text-sm text-muted-foreground">
        We couldn&apos;t load this.{" "}
        {/* A full load, so the read runs again. */}
        <a
          href={studioHref}
          className="font-medium text-foreground underline underline-offset-4"
        >
          Try again
        </a>
      </p>
    </Panel>
  );
}

const Line = ({ children }: Readonly<{ children: ReactNode }>) => (
  <p className="px-4 py-4 text-sm text-muted-foreground sm:px-5">{children}</p>
);

const titled = (title: string, chip: ReactNode) => (
  <span className="flex flex-wrap items-center gap-2">
    {title}
    {chip}
  </span>
);

const day = (iso: string, zone: string, weekday?: "short") =>
  new Date(iso).toLocaleDateString("en-IN", {
    weekday,
    day: "numeric",
    month: "short",
    timeZone: zone,
  });

interface PanelProps {
  base: string;
  zone: string;
  /** The profile owner's user id; the libraries are read as them. */
  userId: string;
}

export async function FilesPanel({ base, zone, userId }: Readonly<PanelProps>) {
  const title = "Files to review";
  const read = await attempt("studio-documents", () =>
    timedLibraryRead("documents:studio", () =>
      readDocumentLibrary({
        userId,
        owner: { kind: "personal", side: "expert" },
        query: parseLibraryQuery((key) =>
          key === "status" ? "your-turn" : null,
        ),
      }),
    ),
  );
  if (!read) return <Failed title={title} studioHref={`${base}/studio`} />;
  const { rows, count, more } = filesToReview(read.value, FILES_SHOWN);
  return (
    <Panel
      title={title}
      count={count ? `${count}${more ? "+" : ""}` : null}
      action={
        <PanelLink href={`${base}/documents`}>Session documents</PanelLink>
      }
    >
      {rows.length === 0 ? (
        <Line>No file is waiting for your review.</Line>
      ) : (
        <PanelRows>
          {rows.map((row) => {
            const href = `${base}/appointments/${row.appointmentId}/documents?thread=${encodeURIComponent(row.threadId)}`;
            return (
              <PanelRow
                key={row.threadId}
                href={href}
                title={titled(row.title, <KindChip kind={row.kind} />)}
                detail={
                  <>
                    Version {row.versionNo} from {row.from},{" "}
                    {day(row.uploadedAt, zone)}
                    {row.lastNote && (
                      <span className="block text-foreground">
                        Your last note: {row.lastNote}
                      </span>
                    )}
                  </>
                }
                actions={
                  <Button asChild className="min-h-10">
                    <Link href={href} aria-label={`Review ${row.title}`}>
                      Review
                    </Link>
                  </Button>
                }
              />
            );
          })}
        </PanelRows>
      )}
    </Panel>
  );
}

export async function RecordingsPanel({
  base,
  zone,
  userId,
}: Readonly<PanelProps>) {
  const title = "Latest recordings";
  const read = await attempt("studio-recordings", () =>
    timedLibraryRead("recordings:studio", () =>
      readRecordingLibrary({
        userId,
        owner: { kind: "personal", side: "expert" },
        query: parseLibraryQuery(() => null),
      }),
    ),
  );
  if (!read) return <Failed title={title} studioHref={`${base}/studio`} />;
  const rows = latestRecordings(read.value, ROWS_SHOWN);
  return (
    <Panel
      title={title}
      action={<PanelLink href={`${base}/recordings`}>All recordings</PanelLink>}
    >
      {rows.length === 0 ? (
        <Line>
          No recordings yet. Sessions you host and record appear here.
        </Line>
      ) : (
        <PanelRows>
          {rows.map((row) => {
            const page = `${base}/appointments/${row.appointmentId}/recordings`;
            const slot = row.slot ? `?slot=${row.slot}` : "";
            return (
              <PanelRow
                key={`${row.appointmentId}:${row.id}`}
                href={`${page}${slot}`}
                title={titled(row.title, <KindChip kind={row.kind} />)}
                detail={[
                  row.who,
                  day(row.sessionAt, zone, "short"),
                  row.minutes > 0 ? `${row.minutes} min` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                status={
                  row.preparing ? (
                    <span className="text-[13px] text-muted-foreground">
                      Being prepared
                    </span>
                  ) : undefined
                }
                actions={
                  row.recordingId ? (
                    <Button asChild variant="outline" className="min-h-10">
                      <Link
                        href={`${page}${slot}${slot ? "&" : "?"}r=${encodeURIComponent(row.recordingId)}`}
                        aria-label={`Play ${row.title}`}
                      >
                        <Play className="h-4 w-4" aria-hidden />
                        Play
                      </Link>
                    </Button>
                  ) : undefined
                }
              />
            );
          })}
        </PanelRows>
      )}
    </Panel>
  );
}

export async function ProductsPanel({
  base,
  expertId,
}: Readonly<{ base: string; expertId: string }>) {
  const title = "Products";
  const read = await attempt("studio-products", () =>
    readExpertProducts(expertId),
  );
  if (!read) return <Failed title={title} studioHref={`${base}/studio`} />;
  const products = read.value;
  const buyers = products.reduce((sum, p) => sum + p._count.purchases, 0);
  return (
    <Panel
      title={title}
      count={
        products.length ? `${countOf(buyers, "buyer")} in all` : undefined
      }
      action={<PanelLink href={`${base}/products`}>All products</PanelLink>}
    >
      {products.length === 0 ? (
        <Line>No products yet. Sell a file people can download.</Line>
      ) : (
        <PanelRows>
          {products.slice(0, ROWS_SHOWN).map((product) => {
            const href = `${base}/products/${product.id}`;
            return (
              <PanelRow
                key={product.id}
                href={href}
                title={product.title}
                detail={[
                  DIGITAL_PRODUCT_CATEGORY_LABEL[product.category],
                  sellerPrice(product.pricePaise),
                  countOf(product._count.assets, "file"),
                  countOf(product._count.purchases, "buyer"),
                ].join(" · ")}
                status={
                  <StatusBadge {...sellerProductStatus(product)} withDot />
                }
                actions={
                  <Button asChild variant="outline" className="min-h-10">
                    <Link href={href} aria-label={`Open ${product.title}`}>
                      Open
                    </Link>
                  </Button>
                }
              />
            );
          })}
        </PanelRows>
      )}
    </Panel>
  );
}

export async function ArticlesPanel({
  base,
  zone,
  userId,
}: Readonly<PanelProps>) {
  const title = "Articles";
  const read = await attempt("studio-articles", () =>
    readOwnBlogSubmissions(userId),
  );
  if (!read) return <Failed title={title} studioHref={`${base}/studio`} />;
  const articles = read.value.submissions.slice(0, ROWS_SHOWN);
  return (
    <Panel
      title={title}
      action={<PanelLink href={`${base}/blog`}>All articles</PanelLink>}
    >
      {articles.length === 0 ? (
        <Line>
          Nothing submitted yet. Write about something people often ask you.
        </Line>
      ) : (
        <PanelRows>
          {articles.map((article) => (
            <PanelRow
              key={article.id}
              href={
                article.publishedPath ?? `${base}/blog?article=${article.id}`
              }
              title={article.title}
              detail={
                <>
                  Version {article.round}, sent{" "}
                  {day(article.submittedAt, zone)}
                  {article.feedback && article.status !== "PUBLISHED" && (
                    <span className="line-clamp-2 text-foreground">
                      {article.feedback}
                    </span>
                  )}
                </>
              }
              status={
                <StatusBadge
                  {...BLOG_SUBMISSION_STATUS[article.status]}
                  withDot
                />
              }
            />
          ))}
        </PanelRows>
      )}
    </Panel>
  );
}
