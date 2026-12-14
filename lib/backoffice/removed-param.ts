import { NextResponse } from "next/server";

/** Each query parameter a list no longer reads, with the one that replaced it, or null when nothing did. */
export type RemovedParams = Readonly<Record<string, string | null>>;

function removedParamSentence(parameter: string, use: string | null): string {
  return use
    ? `The "${parameter}" parameter was removed. Use "${use}" instead.`
    : `The "${parameter}" parameter was removed and nothing replaced it. Remove it from the request.`;
}

/**
 * The 400 for a request that sends a removed query parameter, with or without a value; null when
 * it sends none. A list that ignored the parameter would answer with rows the caller did not ask for.
 */
export function removedParamResponse(
  searchParams: URLSearchParams,
  removed: RemovedParams,
): NextResponse | null {
  for (const [parameter, use] of Object.entries(removed)) {
    if (!searchParams.has(parameter)) continue;
    return NextResponse.json(
      {
        error: removedParamSentence(parameter, use),
        code: "REMOVED_PARAMETER",
        parameter,
        use,
      },
      { status: 400 },
    );
  }
  return null;
}
