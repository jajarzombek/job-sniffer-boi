import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decodeEntities, htmlToText } from "../src/ats/html.ts";

describe("htmlToText", () => {
  test("paragraphs, br and list items become lines", () => {
    const html = "<p>One</p><p>Two<br>three</p><ul><li>a</li><li>b</li></ul>";

    assert.equal(htmlToText(html), "One\nTwo\nthree\n- a\n- b");
  });

  test("headings, divs and ordered lists end a line", () => {
    assert.equal(
      htmlToText("<h2>Title</h2><div>Body</div><ol><li>x</li></ol>"),
      "Title\nBody\n- x",
    );
  });

  test("script and style content is dropped, not just their tags", () => {
    const html = "<p>Keep</p><script>alert('x')</script><style>p { color: red }</style><p>Me</p>";

    assert.equal(htmlToText(html), "Keep\nMe");
  });

  test("other tags are removed and their text kept", () => {
    assert.equal(
      htmlToText('<p>Hello <a href="https://x.test">world</a> <b>now</b></p>'),
      "Hello world now",
    );
  });

  test("named and numeric entities decode", () => {
    assert.equal(
      htmlToText("<p>R&amp;D &lt;3 &quot;q&quot; it&#39;s&apos;s&nbsp;ok &#65;&#x42;</p>"),
      "R&D <3 \"q\" it's's ok AB",
    );
  });

  test("an invalid code point is dropped", () => {
    assert.equal(htmlToText("<p>a&#1114112;b&#xD800;c</p>"), "abc");
  });

  test("runs of whitespace and blank lines collapse, and the result is trimmed", () => {
    assert.equal(htmlToText("  <p>a \t  b</p>\n\n\n<p></p><p></p><p>c</p>  "), "a b\n\nc");
  });

  test("Greenhouse content decoded once then converted keeps the inner escape", () => {
    const content = "&lt;p&gt;Use &amp;lt;b&amp;gt;&lt;/p&gt;";

    assert.equal(htmlToText(decodeEntities(content)), "Use <b>");
  });
});

describe("decodeEntities", () => {
  test("decodes once, so a double-escaped entity stays escaped one level", () => {
    assert.equal(decodeEntities("&amp;lt;"), "&lt;");
  });

  test("leaves unknown entities as written", () => {
    assert.equal(decodeEntities("&unknown; &"), "&unknown; &");
  });
});

describe("htmlToText hostile and plain input", () => {
  test("a bare less-than or greater-than in text is kept", () => {
    assert.equal(htmlToText("salary < 100k and > 50k"), "salary < 100k and > 50k");
  });

  test("200,000 less-than characters finish within the time budget", () => {
    const started = performance.now();
    htmlToText("<".repeat(200_000));
    assert.ok(performance.now() - started < 500);
  });

  test("60,000 unclosed script tags finish within the time budget", () => {
    const started = performance.now();
    htmlToText("<script>".repeat(60_000));
    assert.ok(performance.now() - started < 500);
  });

  test("60,000 unclosed style and mixed tags finish within the time budget", () => {
    const started = performance.now();
    htmlToText("<style><script>".repeat(30_000));
    assert.ok(performance.now() - started < 500);
  });

  test("input beyond the cap is dropped", () => {
    assert.equal(htmlToText(`${"a".repeat(200_000)}tail`), "a".repeat(200_000));
    assert.equal(decodeEntities(`${"a".repeat(200_000)}tail`), "a".repeat(200_000));
  });
});

describe("decodeEntities safety", () => {
  test("names that exist on Object.prototype stay as written", () => {
    assert.equal(decodeEntities("&constructor; &toString;"), "&constructor; &toString;");
  });

  test("controls, DEL, C1 and bidi overrides are dropped", () => {
    assert.equal(decodeEntities("a&#0;b&#27;c&#x202e;d&#127;e&#x85;f&#x2067;g"), "abcdefg");
  });

  test("tab and newline survive", () => {
    assert.equal(decodeEntities("a&#9;b&#10;c"), "a\tb\nc");
  });
});
