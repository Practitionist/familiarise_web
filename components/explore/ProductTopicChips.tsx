import Link from "next/link";
import { listProductTopics } from "@/lib/data/digital-products-public";
import { productTopicPath } from "@/lib/explore/domain-slug";
import { cn } from "@/utils/tailwind";

const CHIP =
  "inline-flex min-h-12 items-center justify-center gap-2 rounded-full border-2 border-page-deep px-4 py-2 text-[0.9375rem] font-semibold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep md:flex-[1_0_auto]";
const ACTIVE = "bg-page-deep text-white";

/** One chip per field that has products, each a page of its own; the first is the unfiltered library. */
export async function ProductTopicChips({
  activeId,
  total,
}: Readonly<{ activeId?: string; total?: number | null }>) {
  const topics = await listProductTopics();
  if (topics.length === 0) return null;
  return (
    <nav
      aria-label="Browse by field"
      className="flex min-w-0 flex-[1_1_40rem] flex-wrap gap-2"
    >
      <Link
        href="/explore/products"
        aria-current={activeId ? undefined : "page"}
        className={cn(CHIP, !activeId && ACTIVE)}
      >
        All fields
        {total ? <span className="opacity-75">{total}</span> : null}
      </Link>
      {topics.map((topic) => (
        <Link
          key={topic.id}
          href={productTopicPath(topic.name)}
          aria-current={topic.id === activeId ? "page" : undefined}
          className={cn(CHIP, topic.id === activeId && ACTIVE)}
        >
          {topic.name}
          <span className="opacity-75">{topic.count}</span>
        </Link>
      ))}
    </nav>
  );
}
