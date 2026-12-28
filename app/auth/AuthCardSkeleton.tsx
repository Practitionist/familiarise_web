import { AuthHeader } from "@/components/auth/AuthPage";

/** The smaller sign-in pages while they load. */
export function AuthCardSkeleton() {
  return (
    <>
      <AuthHeader />
      <div
        aria-busy="true"
        className="max-w-[40rem] space-y-5 px-4 pt-8 md:px-8 md:pt-14 xl:px-12"
      >
        <div className="h-12 w-3/4 animate-pulse rounded-xl bg-zinc-200" />
        <div className="h-5 animate-pulse rounded bg-zinc-200" />
        <div className="h-12 animate-pulse rounded-xl bg-zinc-200" />
        <div className="h-12 animate-pulse rounded-xl bg-zinc-200" />
        <span className="sr-only" role="status">
          Loading
        </span>
      </div>
    </>
  );
}
