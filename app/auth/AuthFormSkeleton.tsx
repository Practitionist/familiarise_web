/** The form alone, for fallbacks rendered beside the server side panel. */
export function AuthFormColumnSkeleton() {
  return (
    <div aria-busy="true" className="space-y-5">
      <div className="h-10 w-40 animate-pulse rounded-xl bg-zinc-200" />
      <div className="h-12 animate-pulse rounded-xl bg-zinc-200" />
      <div className="h-12 animate-pulse rounded-xl bg-zinc-200" />
      <div className="h-12 animate-pulse rounded-xl bg-zinc-200" />
      <div className="h-12 animate-pulse rounded-xl bg-zinc-200" />
      <span className="sr-only" role="status">
        Loading
      </span>
    </div>
  );
}

/** Shared split-panel auth chrome — matches signin/signup loading.tsx anatomy. */
export function AuthFormSkeleton() {
  return (
    <div className="min-h-screen lg:grid lg:grid-cols-2">
      <div className="hidden animate-pulse bg-zinc-100 lg:block" />
      <div className="mx-auto flex w-full max-w-[36rem] flex-col justify-center px-4 py-8 md:px-8">
        <AuthFormColumnSkeleton />
      </div>
    </div>
  );
}
