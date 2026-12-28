export default function Loading() {
  return (
    <div
      className="w-full bg-white px-4 py-8 md:px-8 xl:px-12"
      aria-busy="true"
    >
      <p className="sr-only">Loading products</p>
      <div className="h-12 w-72 max-w-full rounded-lg bg-zinc-100 motion-safe:animate-pulse" />
      <div className="mt-8 grid grid-cols-2 gap-3.5 md:grid-cols-3 md:gap-6 lg:grid-cols-4 xl:grid-cols-5">
        {Array.from({ length: 10 }).map((_, i) => (
          <div
            key={i}
            aria-hidden
            className="aspect-[4/5] rounded-[6px_18px_18px_6px] bg-zinc-100 motion-safe:animate-pulse"
          />
        ))}
      </div>
    </div>
  );
}
