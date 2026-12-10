/** C0 controls (newline and tab included), DEL, C1 controls, and bidi overrides and isolates. */
export function isControl(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? 0;
  return (
    codePoint < 0x20 ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

/** Remote text bound for a terminal: every `isControl` character becomes a space. */
export const printable = (text: string): string =>
  Array.from(text, (char) => (isControl(char) ? " " : char)).join("");
