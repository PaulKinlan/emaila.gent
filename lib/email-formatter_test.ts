import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  formatEmailHtml,
  shouldUseCollapsibleSections,
  wrapSectionsInDetails,
} from "./email-formatter.ts";

// --- Basic HTML output ---

Deno.test("formatEmailHtml - wraps markdown in responsive HTML", async () => {
  const md = "Hello **world**";
  const html = await formatEmailHtml(md);

  assertStringIncludes(html, "<!DOCTYPE html>");
  assertStringIncludes(html, '<meta name="viewport"');
  assertStringIncludes(html, "<strong>world</strong>");
});

Deno.test("formatEmailHtml - includes mobile-responsive CSS", async () => {
  const md = "# Title\n\nSome text";
  const html = await formatEmailHtml(md);

  assertStringIncludes(html, "max-width: 680px");
  assertStringIncludes(html, "@media");
  assertStringIncludes(html, "font-size");
});

Deno.test("formatEmailHtml - handles code blocks for mobile", async () => {
  const md = "```js\nconst x = 1;\n```";
  const html = await formatEmailHtml(md);

  assertStringIncludes(html, "overflow-x: auto");
  assertStringIncludes(html, "white-space: pre-wrap");
});

Deno.test(
  "formatEmailHtml - includes Apple email reformatting prevention",
  async () => {
    const md = "test";
    const html = await formatEmailHtml(md);

    assertStringIncludes(html, "x-apple-disable-message-reformatting");
    assertStringIncludes(html, "-webkit-text-size-adjust: 100%");
  },
);

// --- shouldUseCollapsibleSections ---

Deno.test(
  "shouldUseCollapsibleSections - returns false for short content",
  () => {
    assertEquals(shouldUseCollapsibleSections("Hello world"), false);
  },
);

Deno.test(
  "shouldUseCollapsibleSections - returns false for long content without sections",
  () => {
    const longText = "Some text.\n".repeat(200);
    assertEquals(shouldUseCollapsibleSections(longText), false);
  },
);

Deno.test(
  "shouldUseCollapsibleSections - returns true for long content with 3+ sections",
  () => {
    const md = "Intro\n" + "x".repeat(1500) +
      "\n## Section 1\ntext\n## Section 2\ntext\n## Section 3\ntext";
    assertEquals(shouldUseCollapsibleSections(md), true);
  },
);

Deno.test(
  "shouldUseCollapsibleSections - counts h3 headings too",
  () => {
    const md = "x".repeat(1500) + "\n### A\ntext\n### B\ntext\n### C\ntext";
    assertEquals(shouldUseCollapsibleSections(md), true);
  },
);

Deno.test(
  "shouldUseCollapsibleSections - returns false with sections but short content",
  () => {
    const md = "## A\ntext\n## B\ntext\n## C\ntext";
    assertEquals(shouldUseCollapsibleSections(md), false);
  },
);

// --- wrapSectionsInDetails ---

Deno.test("wrapSectionsInDetails - wraps h2 sections", () => {
  const html =
    "<p>Intro</p><h2>Section 1</h2><p>Body 1</p><h2>Section 2</h2><p>Body 2</p>";
  const result = wrapSectionsInDetails(html);

  assertStringIncludes(result, "<details open>");
  assertStringIncludes(result, "<summary>Section 1</summary>");
  assertStringIncludes(result, "<details>");
  assertStringIncludes(result, "<summary>Section 2</summary>");
  assertStringIncludes(result, "<p>Intro</p>");
});

Deno.test(
  "wrapSectionsInDetails - first section is open by default",
  () => {
    const html = "<h2>First</h2><p>A</p><h2>Second</h2><p>B</p>";
    const result = wrapSectionsInDetails(html);

    const firstDetailsIndex = result.indexOf("<details");
    const firstOpenIndex = result.indexOf("<details open>");
    assertEquals(firstDetailsIndex, firstOpenIndex);
  },
);

Deno.test(
  "wrapSectionsInDetails - preserves content without headings",
  () => {
    const html = "<p>Just a paragraph</p>";
    const result = wrapSectionsInDetails(html);
    assertEquals(result, html);
  },
);

Deno.test("wrapSectionsInDetails - handles h3 sections", () => {
  const html = "<h3>A</h3><p>1</p><h3>B</h3><p>2</p>";
  const result = wrapSectionsInDetails(html);

  assertStringIncludes(result, "<summary>A</summary>");
  assertStringIncludes(result, "<summary>B</summary>");
});

// --- Full integration ---

Deno.test(
  "formatEmailHtml - collapses long multi-section responses",
  async () => {
    const md = "Preamble paragraph.\n\n" +
      "## Research Findings\n" + "Finding details. ".repeat(100) + "\n\n" +
      "## Analysis\n" + "Analysis details. ".repeat(100) + "\n\n" +
      "## Recommendations\n" + "Recommendation details. ".repeat(100);
    const html = await formatEmailHtml(md);

    assertStringIncludes(html, "<details open>");
    assertStringIncludes(html, "<summary>Research Findings</summary>");
    assertStringIncludes(html, "<summary>Analysis</summary>");
    assertStringIncludes(html, "<summary>Recommendations</summary>");
  },
);

Deno.test("formatEmailHtml - does NOT collapse short responses", async () => {
  const md = "## Hello\n\nShort response.";
  const html = await formatEmailHtml(md);

  assertEquals(html.includes("<details"), false);
});
