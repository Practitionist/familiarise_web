const CALLBACK_TAG_PREFIX = "[callback requested:";

/** Remove every case-insensitive `[Callback Requested: ...]` tag, repeating until none can re-form. */
export function stripCallbackTags(input: string): string {
  let current = input;
  for (;;) {
    const next = stripCallbackTagsOnce(current);
    if (next === current) return next;
    current = next;
  }
}

function stripCallbackTagsOnce(input: string): string {
  const lower = input.toLowerCase();
  let result = "";
  let cursor = 0;

  while (cursor < input.length) {
    const tagStart = lower.indexOf(CALLBACK_TAG_PREFIX, cursor);
    if (tagStart === -1) {
      result += input.slice(cursor);
      break;
    }
    const tagEnd = input.indexOf("]", tagStart + CALLBACK_TAG_PREFIX.length);
    if (tagEnd === -1) {
      result += input.slice(cursor);
      break;
    }
    result += input.slice(cursor, tagStart);
    cursor = tagEnd + 1;
  }

  return result;
}
