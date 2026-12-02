/**
 * Makes user or CSV text safe to store in a Postgres text column, then
 * truncates it to at most `maxLength` UTF-16 code units.
 *
 * Postgres cannot store U+0000, and a lone surrogate (half of an emoji) is
 * not valid text at all: either makes the insert throw, and in a bulk import
 * that rolls back the whole chunk. Both are removed. Truncation never leaves
 * a dangling high surrogate: if the cut would split a pair, the whole
 * character is dropped.
 */
export function cleanText(input: string, maxLength = Infinity): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += input[i];
  }

  if (out.length <= maxLength) return out;
  let end = Math.max(0, maxLength);
  const last = out.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return out.slice(0, end);
}
