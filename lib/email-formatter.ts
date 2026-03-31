import { marked } from "marked";

/**
 * Format markdown content as mobile-responsive HTML email.
 *
 * Features:
 * - Viewport meta tag for mobile rendering
 * - Fluid layout with max-width constraint
 * - Responsive font sizing and spacing via @media queries
 * - Mobile-friendly code blocks (wrap instead of horizontal scroll)
 * - Responsive tables
 * - Collapsible sections for long responses (via <details>/<summary>)
 *   Gracefully degrades in Gmail/Outlook (shows content expanded)
 */
export async function formatEmailHtml(markdown: string): Promise<string> {
  const htmlBody = await marked.parse(markdown);
  const shouldCollapse = shouldUseCollapsibleSections(markdown);
  const processedBody = shouldCollapse
    ? wrapSectionsInDetails(htmlBody)
    : htmlBody;

  return `<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="x-apple-disable-message-reformatting">
<!--[if !mso]><!-->
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<!--<![endif]-->
<style>
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    font-size: 16px;
    line-height: 1.6;
    color: #333;
    max-width: 680px;
    margin: 0 auto;
    padding: 16px;
    -webkit-text-size-adjust: 100%;
    -ms-text-size-adjust: 100%;
  }
  pre {
    background: #f4f4f4;
    padding: 12px;
    border-radius: 6px;
    overflow-x: auto;
    white-space: pre-wrap;
    word-wrap: break-word;
    font-size: 14px;
    line-height: 1.4;
  }
  code {
    background: #f4f4f4;
    padding: 2px 5px;
    border-radius: 3px;
    font-size: 0.9em;
  }
  pre code { background: none; padding: 0; }
  blockquote {
    border-left: 3px solid #ccc;
    margin-left: 0;
    padding-left: 12px;
    color: #666;
  }
  a { color: #0066cc; padding: 2px 0; }
  table {
    border-collapse: collapse;
    width: 100%;
    display: block;
    overflow-x: auto;
    -webkit-overflow-scrolling: touch;
  }
  th, td { border: 1px solid #ddd; padding: 8px; text-align: left; }
  th { background: #f4f4f4; }
  img { max-width: 100%; height: auto; }
  h1 { font-size: 1.5em; margin-top: 1.2em; margin-bottom: 0.4em; }
  h2 { font-size: 1.3em; margin-top: 1.2em; margin-bottom: 0.4em; }
  h3 { font-size: 1.1em; margin-top: 1.2em; margin-bottom: 0.4em; }
  details {
    margin: 0.8em 0;
    border: 1px solid #e0e0e0;
    border-radius: 6px;
    padding: 0;
  }
  details summary {
    padding: 10px 14px;
    font-weight: 600;
    cursor: pointer;
    background: #f8f8f8;
    border-radius: 6px;
    list-style: none;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  details summary::-webkit-details-marker { display: none; }
  details summary::before { content: "\\25B6"; font-size: 0.7em; transition: transform 0.2s; }
  details[open] summary::before { transform: rotate(90deg); }
  details[open] summary { border-radius: 6px 6px 0 0; border-bottom: 1px solid #e0e0e0; }
  details > :not(summary) { padding: 0 14px; }
  ul, ol { padding-left: 1.5em; }
  li { margin-bottom: 0.3em; }
  @media only screen and (max-width: 480px) {
    body { padding: 12px !important; font-size: 15px !important; }
    h1 { font-size: 1.3em !important; }
    h2 { font-size: 1.2em !important; }
    pre { font-size: 13px !important; padding: 10px !important; }
    table { font-size: 14px !important; }
    th, td { padding: 6px !important; }
    details summary { padding: 8px 12px !important; }
  }
</style>
</head>
<body>
${processedBody}
</body></html>`;
}

/** Minimum number of h2/h3 sections to trigger collapsible wrapping. */
const MIN_SECTIONS_FOR_COLLAPSE = 3;

/** Minimum markdown length (chars) to consider collapsing. */
const MIN_LENGTH_FOR_COLLAPSE = 1500;

/**
 * Determine whether a markdown response is long enough to benefit
 * from collapsible sections.
 */
export function shouldUseCollapsibleSections(markdown: string): boolean {
  if (markdown.length < MIN_LENGTH_FOR_COLLAPSE) return false;
  const sectionCount = (markdown.match(/^#{2,3}\s+/gm) || []).length;
  return sectionCount >= MIN_SECTIONS_FOR_COLLAPSE;
}

/**
 * Wrap top-level sections (delimited by <h2> or <h3> tags) in
 * <details>/<summary> elements. The first section is left open
 * so the user sees content immediately.
 */
export function wrapSectionsInDetails(html: string): string {
  // Split on h2/h3 boundaries while preserving the tags
  const parts = html.split(/(?=<h[23][^>]*>)/);

  if (parts.length < 2) return html;

  // If the first part starts with a heading, there's no preamble
  const firstIsHeading = /^<h[23][^>]*>/.test(parts[0]);
  const preamble = firstIsHeading ? "" : parts[0];
  const sections = firstIsHeading ? parts : parts.slice(1);

  const wrapped = sections.map((section, index) => {
    // Extract heading text for summary
    const headingMatch = section.match(/<h[23][^>]*>(.*?)<\/h[23]>/);
    if (!headingMatch) return section;

    const headingText = headingMatch[1].replace(/<[^>]+>/g, ""); // Strip inner HTML
    const sectionBody = section.slice(headingMatch[0].length);

    // First section is open by default
    const openAttr = index === 0 ? " open" : "";

    return `<details${openAttr}>
<summary>${headingText}</summary>
${sectionBody}
</details>`;
  });

  return preamble + wrapped.join("\n");
}
