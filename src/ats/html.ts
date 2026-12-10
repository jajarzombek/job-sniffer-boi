const NAMED_ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
]);

/** Longest text either function reads; the rest is dropped, so hostile input costs bounded time. */
const MAX_INPUT_LENGTH = 200_000;

/** C0 controls other than tab and newline, DEL, C1 controls, and bidi overrides and isolates. */
function isUnsafe(codePoint: number): boolean {
  return (
    (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a) ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

/** Decodes common named and numeric entities in one pass; an invalid or unsafe code point is dropped. */
export function decodeEntities(text: string): string {
  return text
    .slice(0, MAX_INPUT_LENGTH)
    .replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (whole, dec, hex, name) => {
      if (typeof name === "string") return NAMED_ENTITIES.get(name) ?? whole;
      const codePoint = typeof dec === "string" ? Number(dec) : Number.parseInt(String(hex), 16);
      const isSurrogate = codePoint >= 0xd800 && codePoint <= 0xdfff;
      if (codePoint > 0x10ffff || isSurrogate || isUnsafe(codePoint)) return "";
      return String.fromCodePoint(codePoint);
    });
}

/**
 * Removes `<script>` and `<style>` elements with their content in one forward scan.
 * An element with no closing tag keeps its content (its tags are stripped later).
 */
function withoutCode(html: string): string {
  const open = /<(script|style)\b[^<>]*>/gi;
  const closers = new Map<string, RegExp | null>();
  let result = "";
  let from = 0;
  for (let match = open.exec(html); match !== null; match = open.exec(html)) {
    const name = (match[1] ?? "").toLowerCase();
    let closer = closers.get(name);
    if (closer === undefined) closer = new RegExp(`<\\/${name}[^<>]*>`, "gi");
    if (closer === null) continue;
    closer.lastIndex = open.lastIndex;
    const end = closer.exec(html);
    if (end === null) {
      // No later closing tag exists for this name, so skip the search from now on.
      closers.set(name, null);
      continue;
    }
    closers.set(name, closer);
    result += html.slice(from, match.index);
    from = end.index + end[0].length;
    open.lastIndex = from;
  }
  return result + html.slice(from);
}

/** Turns an HTML fragment into plain text: block ends become lines, list items get `- `. */
export function htmlToText(html: string): string {
  const withLines = withoutCode(html.slice(0, MAX_INPUT_LENGTH))
    .replace(/<br\b[^<>]*>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|ul|ol)\b[^<>]*>/gi, "\n")
    .replace(/<li\b[^<>]*>/gi, "- ");
  return decodeEntities(withLines.replace(/<\/?[A-Za-z!][^<>]*>/g, ""))
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
