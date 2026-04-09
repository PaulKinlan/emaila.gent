/**
 * Generate tokens.css + design-system.html from tokens.ts (source of truth).
 * Run: deno task generate:tokens
 */
import {
  colors,
  colorsDark,
  opacity,
  radius,
  semantic,
  shadows,
  spacing,
  typography,
} from "./tokens.ts";

const dir = new URL(".", import.meta.url).pathname;

function cssVar(name: string, value: string | number, unit = ""): string {
  return `  ${name}: ${value}${unit};`;
}

function semanticVars(theme: typeof semantic.light, indent = "  "): string[] {
  const out: string[] = [];
  for (const [group, tokens] of Object.entries(theme)) {
    for (const [name, value] of Object.entries(tokens)) {
      const kebab = name.replace(/([A-Z])/g, "-$1").toLowerCase();
      out.push(`${indent}--${group}-${kebab}: ${value};`);
    }
  }
  return out;
}

// ============================================================================
// 1. Generate tokens.css
// ============================================================================

const darkShadows = [
  "--shadow-xs: 0 1px 2px rgba(0, 0, 0, 0.2)",
  "--shadow-sm: 0 2px 4px rgba(0, 0, 0, 0.25)",
  "--shadow-md: 0 4px 12px rgba(0, 0, 0, 0.3)",
  "--shadow-lg: 0 8px 24px rgba(0, 0, 0, 0.35)",
  "--shadow-xl: 0 16px 40px rgba(0, 0, 0, 0.4)",
  "--shadow-2xl: 0 24px 56px rgba(0, 0, 0, 0.5)",
];

const css: string[] = [
  "/* Design System Tokens — emaila.gent */",
  "/* AUTO-GENERATED from tokens.ts — do not edit directly. */",
  "/* Color scales from Radix UI Colors (radix-ui.com/colors) */",
  `/* Generated: ${new Date().toISOString().split("T")[0]} */`,
  "",
  ":root {",
];

// Color scales (light)
for (const [scale, steps] of Object.entries(colors)) {
  css.push(`  /* ${scale} */`);
  for (const [step, hex] of Object.entries(steps)) {
    css.push(cssVar(`--${scale}-${step}`, hex));
  }
  css.push("");
}

// Typography
css.push("  /* Typography */");
css.push(
  cssVar("--font-family", typography.fontFamily),
  cssVar("--font-family-mono", typography.fontFamilyMono),
  "",
);
for (const [level, spec] of Object.entries(typography.headings)) {
  css.push(
    cssVar(`--font-size-${level}`, spec.fontSize, "px"),
    cssVar(`--line-height-${level}`, spec.lineHeight, "px"),
  );
  if (spec.letterSpacing !== 0) {
    css.push(cssVar(`--letter-spacing-${level}`, spec.letterSpacing, "em"));
  }
}
css.push("");
for (const [size, spec] of Object.entries(typography.paragraphs)) {
  css.push(
    cssVar(`--font-size-p-${size}`, spec.fontSize, "px"),
    cssVar(`--line-height-p-${size}`, spec.lineHeight, "px"),
  );
}
css.push("");
for (const [size, spec] of Object.entries(typography.labels)) {
  css.push(
    cssVar(`--font-size-label-${size}`, spec.fontSize, "px"),
    cssVar(`--line-height-label-${size}`, spec.lineHeight, "px"),
  );
}
css.push("");
for (const [name, value] of Object.entries(typography.weights)) {
  css.push(cssVar(`--font-weight-${name}`, value));
}
css.push("");

// Spacing, Radius, Shadows, Opacity
css.push("  /* Spacing */");
for (const [name, value] of Object.entries(spacing)) {
  css.push(cssVar(`--spacing-${name}`, value, "px"));
}
css.push("");
css.push("  /* Border Radius */");
for (const [name, value] of Object.entries(radius)) {
  css.push(cssVar(`--radius-${name}`, value, "px"));
}
css.push("");
css.push("  /* Shadows */");
for (const [name, value] of Object.entries(shadows)) {
  css.push(cssVar(`--shadow-${name}`, value));
}
css.push("");
css.push("  /* Opacity */");
for (const [name, value] of Object.entries(opacity)) {
  css.push(cssVar(`--opacity-${name}`, String(value)));
}
css.push("");

// Semantic — Light
css.push("  /* Semantic — Light theme (default) */");
css.push(...semanticVars(semantic.light));
css.push("}", "");

// Dark theme — color scales
css.push("@media (prefers-color-scheme: dark) {");
css.push("  :root:not(.light) {");
for (const [scale, steps] of Object.entries(colorsDark)) {
  for (const [step, hex] of Object.entries(steps)) {
    css.push(`    --${scale}-${step}: ${hex};`);
  }
}
css.push("");
css.push(
  ...semanticVars(semantic.dark, "    "),
  "",
  ...darkShadows.map((s) => `    ${s};`),
);
css.push("  }", "}", "");

css.push(".dark {");
for (const [scale, steps] of Object.entries(colorsDark)) {
  for (const [step, hex] of Object.entries(steps)) {
    css.push(`  --${scale}-${step}: ${hex};`);
  }
}
css.push("");
css.push(
  ...semanticVars(semantic.dark),
  "",
  ...darkShadows.map((s) => `  ${s};`),
);
css.push("}", "");

await Deno.writeTextFile(dir + "tokens.css", css.join("\n"));
console.log("✅ tokens.css");

// ============================================================================
// 2. Generate design-system.html
// ============================================================================

const scaleNames = Object.keys(colors) as (keyof typeof colors)[];

function colorRow(scale: keyof typeof colors) {
  const steps = Object.entries(colors[scale]);
  return steps.map(([step, hex]) => {
    const isDark = Number(step) >= 9;
    return `          <div class="color-chip ${
      isDark ? "on-dark" : "on-light"
    }" style="background:var(--${scale}-${step})"><span class="label">${step}</span></div>`;
  }).join("\n");
}

const colorSections = scaleNames.map((scale) =>
  `      <div class="scale-row">
        <div class="scale-label">${
    scale[0].toUpperCase() + scale.slice(1)
  }</div>
        <div class="scale-chips">
${colorRow(scale)}
        </div>
      </div>`
).join("\n");

const headingRows = Object.entries(typography.headings).map(([level, spec]) => {
  const ls = spec.letterSpacing !== 0 ? ` · ${spec.letterSpacing}em` : "";
  return `        <div class="type-specimen-row">
          <div class="type-spec">${level} · ${spec.fontSize}/${spec.lineHeight}${ls}</div>
          <div class="type-preview" style="font-size:${spec.fontSize}px;line-height:${spec.lineHeight}px;letter-spacing:${spec.letterSpacing}em">The quick brown fox jumps</div>
        </div>`;
}).join("\n");

const paragraphRows = Object.entries(typography.paragraphs).map((
  [size, spec],
) =>
  `        <div class="type-specimen-row">
          <div class="type-spec">p-${size} · ${spec.fontSize}/${spec.lineHeight}</div>
          <div class="type-preview" style="font-size:${spec.fontSize}px;line-height:${spec.lineHeight}px;color:var(--text-secondary)">Body text at ${size} size for content and interfaces.</div>
        </div>`
).join("\n");

const labelRows = Object.entries(typography.labels).map(([size, spec]) =>
  `        <div class="type-specimen-row">
          <div class="type-spec">label-${size} · ${spec.fontSize}/${spec.lineHeight} · ${spec.fontWeight}</div>
          <div class="type-preview" style="font-size:${spec.fontSize}px;line-height:${spec.lineHeight}px;font-weight:${spec.fontWeight}">Label ${
    size[0].toUpperCase() + size.slice(1)
  }</div>
        </div>`
).join("\n");

const spacingRows = Object.entries(spacing).map(([name, value]) =>
  `        <div class="spacing-item"><div class="spacing-name">${name}</div><div class="spacing-viz" style="width:${value}px"></div><div class="spacing-px">${value}</div></div>`
).join("\n");

const radiusCards = Object.entries(radius).map(([name, value]) =>
  `        <div class="radius-card" style="border-radius:${value}px"><span class="name">${name}</span><span class="val">${
    value === 9999 ? "pill" : value + "px"
  }</span></div>`
).join("\n");

const shadowCards = Object.entries(shadows).filter(([n]) => n !== "none").map((
  [name, value],
) =>
  `        <div class="shadow-card" style="box-shadow:${value}"><span class="name">${name}</span></div>`
).join("\n");

const opacityChips = Object.entries(opacity).map(([name, value]) =>
  `        <div class="opacity-chip" style="opacity:${value}">${name}</div>`
).join("\n");

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>emaila.gent — Design System</title>
<link rel="preconnect" href="https://cdn.vercel.com">
<style>
  @font-face { font-family: 'Geist'; src: url('https://cdn.vercel.com/geist/font/sans/GeistVF.woff2') format('woff2'); font-weight: 100 900; font-display: swap; }
  @font-face { font-family: 'Geist Mono'; src: url('https://cdn.vercel.com/geist/font/mono/GeistMonoVF.woff2') format('woff2'); font-weight: 100 900; font-display: swap; }

  :root {
    --font-family: ${typography.fontFamily};
    --font-family-mono: ${typography.fontFamilyMono};
${
  Object.entries(colors).map(([scale, steps]) =>
    Object.entries(steps).map(([step, hex]) =>
      `    --${scale}-${step}: ${hex};`
    ).join("\n")
  ).join("\n")
}
    --bg-page: var(--gray-1); --bg-nav: rgba(252,252,252,0.8); --bg-card: var(--gray-1);
    --bg-subtle: var(--gray-2); --bg-code: var(--gray-3);
    --text-primary: var(--gray-12); --text-secondary: var(--gray-11); --text-tertiary: var(--gray-9);
    --border-light: var(--gray-4); --border-medium: var(--gray-6);
    --nav-width: 220px; --accent: var(--gray-12);
  }
  .dark {
${
  Object.entries(colorsDark).map(([scale, steps]) =>
    Object.entries(steps).map(([step, hex]) =>
      `    --${scale}-${step}: ${hex};`
    ).join("\n")
  ).join("\n")
}
    --bg-page: var(--gray-1); --bg-nav: rgba(17,17,17,0.85); --bg-card: var(--gray-2);
    --bg-subtle: var(--gray-2); --bg-code: var(--gray-3);
    --text-primary: var(--gray-12); --text-secondary: var(--gray-11); --text-tertiary: var(--gray-9);
    --border-light: var(--gray-4); --border-medium: var(--gray-6);
    --accent: var(--gray-12);
  }
  @media (prefers-color-scheme: dark) {
    :root:not(.light) {
${
  Object.entries(colorsDark).map(([scale, steps]) =>
    Object.entries(steps).map(([step, hex]) =>
      `      --${scale}-${step}: ${hex};`
    ).join("\n")
  ).join("\n")
}
      --bg-page: var(--gray-1); --bg-nav: rgba(17,17,17,0.85); --bg-card: var(--gray-2);
      --bg-subtle: var(--gray-2); --bg-code: var(--gray-3);
      --text-primary: var(--gray-12); --text-secondary: var(--gray-11); --text-tertiary: var(--gray-9);
      --border-light: var(--gray-4); --border-medium: var(--gray-6);
      --accent: var(--gray-12);
    }
  }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body { font-family: var(--font-family); background: var(--bg-page); color: var(--text-primary); line-height: 1.5; -webkit-font-smoothing: antialiased; transition: background 0.3s, color 0.3s; }
  .layout { display: flex; min-height: 100vh; }
  nav { position: fixed; top: 0; left: 0; bottom: 0; width: var(--nav-width); background: var(--bg-nav); backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px); border-right: 1px solid var(--border-light); padding: 32px 0 20px; display: flex; flex-direction: column; z-index: 100; transition: background 0.3s, border-color 0.3s; }
  .nav-brand { padding: 0 24px; margin-bottom: 40px; }
  .nav-brand h1 { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; display: flex; align-items: center; gap: 8px; }
  .nav-brand .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); }
  .nav-brand p { font-size: 11px; color: var(--text-tertiary); margin-top: 2px; letter-spacing: 0.02em; }
  .nav-section-label { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.1em; color: var(--text-tertiary); padding: 0 24px; margin: 20px 0 6px; }
  .nav-links { flex: 1; overflow-y: auto; }
  .nav-links a { display: block; padding: 7px 24px; margin: 1px 8px; border-radius: 6px; font-size: 13px; color: var(--text-secondary); text-decoration: none; transition: all 0.15s; }
  .nav-links a:hover { color: var(--text-primary); background: var(--bg-subtle); }
  .nav-links a.active { color: var(--text-primary); font-weight: 500; background: var(--bg-subtle); }
  .nav-footer { padding: 16px 16px 0; border-top: 1px solid var(--border-light); }
  .theme-btn { width: 100%; padding: 8px 0; border-radius: 8px; border: 1px solid var(--border-medium); background: transparent; cursor: pointer; font-family: var(--font-family); font-size: 12px; font-weight: 500; transition: all 0.15s; display: flex; align-items: center; justify-content: center; color: var(--text-secondary); }
  .theme-btn:hover { color: var(--text-primary); border-color: var(--gray-8); }
  .theme-btn svg { width: 16px; height: 16px; }
  .theme-btn .icon-sun { display: none; }
  .theme-btn .icon-moon { display: block; }
  .dark .theme-btn .icon-sun { display: block; }
  .dark .theme-btn .icon-moon { display: none; }
  @media (prefers-color-scheme: dark) {
    :root:not(.light) .theme-btn .icon-sun { display: block; }
    :root:not(.light) .theme-btn .icon-moon { display: none; }
  }
  main { margin-left: var(--nav-width); flex: 1; padding: 48px 64px 120px; max-width: 1040px; }
  section { margin-bottom: 72px; scroll-margin-top: 32px; }
  .section-header { display: flex; align-items: baseline; gap: 12px; margin-bottom: 28px; padding-bottom: 16px; border-bottom: 1px solid var(--border-light); }
  .section-header h2 { font-size: 18px; font-weight: 600; letter-spacing: -0.02em; }
  .section-header .badge { font-size: 11px; font-weight: 500; color: var(--text-tertiary); background: var(--bg-subtle); padding: 2px 8px; border-radius: 4px; font-family: var(--font-family-mono); }

  /* Color scales — Radix style */
  .scale-row { display: flex; align-items: center; gap: 0; margin-bottom: 16px; }
  .scale-label { min-width: 80px; font-size: 13px; font-weight: 600; color: var(--text-secondary); flex-shrink: 0; }
  .scale-chips { display: flex; gap: 3px; flex: 1; }
  .color-chip { flex: 1; height: 44px; border-radius: 6px; display: flex; align-items: center; justify-content: center; transition: transform 0.15s, box-shadow 0.15s; cursor: default; }
  .color-chip:hover { transform: translateY(-2px); box-shadow: 0 4px 12px rgba(0,0,0,0.1); z-index: 1; }
  .color-chip .label { font-size: 10px; font-family: var(--font-family-mono); font-weight: 500; opacity: 0.7; }
  .color-chip.on-dark { color: #fff; } .color-chip.on-light { color: var(--gray-12); }

  .type-specimen { margin-bottom: 24px; }
  .type-specimen-row { display: flex; align-items: baseline; gap: 20px; padding: 12px 0; border-bottom: 1px solid var(--border-light); }
  .type-specimen-row:last-child { border-bottom: none; }
  .type-spec { min-width: 180px; flex-shrink: 0; font-size: 11px; font-family: var(--font-family-mono); font-weight: 500; color: var(--text-tertiary); }
  .type-preview { flex: 1; }
  .code-block { background: var(--bg-code); border-radius: 10px; padding: 20px 24px; font-family: var(--font-family-mono); font-size: 13px; line-height: 1.7; color: var(--text-secondary); border: 1px solid var(--border-light); }
  .spacing-item { display: flex; align-items: center; gap: 16px; padding: 6px 0; }
  .spacing-name { min-width: 40px; font-size: 12px; font-family: var(--font-family-mono); font-weight: 500; color: var(--text-tertiary); text-align: right; }
  .spacing-viz { height: 28px; border-radius: 6px; background: var(--accent); opacity: 0.15; position: relative; }
  .spacing-viz::after { content: ''; position: absolute; inset: 0; border-radius: 6px; background: var(--accent); opacity: 0.9; }
  .spacing-px { font-size: 11px; font-family: var(--font-family-mono); color: var(--text-tertiary); }
  .radius-grid { display: flex; gap: 12px; flex-wrap: wrap; }
  .radius-card { width: 88px; height: 88px; border: 1.5px solid var(--accent); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; transition: transform 0.15s; }
  .radius-card:hover { transform: scale(1.05); }
  .radius-card .name { font-size: 11px; font-family: var(--font-family-mono); font-weight: 600; }
  .radius-card .val { font-size: 10px; font-family: var(--font-family-mono); color: var(--text-tertiary); }
  .shadow-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
  .shadow-card { height: 100px; border-radius: 14px; background: var(--bg-card); display: flex; align-items: center; justify-content: center; border: 1px solid var(--border-light); transition: transform 0.2s; }
  .shadow-card:hover { transform: translateY(-2px); }
  .shadow-card .name { font-size: 12px; font-family: var(--font-family-mono); font-weight: 600; }
  .opacity-grid { display: flex; gap: 6px; flex-wrap: wrap; }
  .opacity-chip { width: 64px; height: 64px; border-radius: 10px; background: var(--accent); display: flex; align-items: center; justify-content: center; font-size: 11px; font-family: var(--font-family-mono); font-weight: 600; color: var(--bg-page); transition: transform 0.15s; }
  .opacity-chip:hover { transform: scale(1.08); }
  .semantic-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .semantic-table th { text-align: left; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em; color: var(--text-tertiary); padding: 8px 12px; border-bottom: 1px solid var(--border-medium); }
  .semantic-table td { padding: 12px; border-bottom: 1px solid var(--border-light); vertical-align: middle; }
  .token-name { font-family: var(--font-family-mono); font-size: 12px; font-weight: 500; }
  .swatch-sm { width: 28px; height: 28px; border-radius: 6px; border: 1px solid var(--border-medium); display: inline-block; vertical-align: middle; }
  .role { color: var(--text-secondary); font-size: 12px; }

  /* Step reference */
  .step-ref { display: grid; grid-template-columns: 48px 1fr 1fr; gap: 0; margin-bottom: 32px; border: 1px solid var(--border-light); border-radius: 12px; overflow: hidden; font-size: 12px; }
  .step-ref-header { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-tertiary); padding: 10px 12px; background: var(--bg-subtle); border-bottom: 1px solid var(--border-light); }
  .step-ref-row { display: contents; }
  .step-ref-row > div { padding: 8px 12px; border-bottom: 1px solid var(--border-light); display: flex; align-items: center; }
  .step-ref-row:last-child > div { border-bottom: none; }
  .step-num { font-family: var(--font-family-mono); font-weight: 600; font-size: 13px; color: var(--text-primary); }
  .step-name { font-weight: 500; color: var(--text-primary); }
  .step-use { color: var(--text-secondary); font-size: 12px; }
  .step-group { grid-column: 1 / -1; padding: 6px 12px; background: var(--bg-subtle); font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em; color: var(--text-tertiary); border-bottom: 1px solid var(--border-light); }

  /* Usage examples */
  .usage-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 24px; }
  .usage-card { border: 1px solid var(--border-light); border-radius: 12px; overflow: hidden; }
  .usage-card-header { padding: 12px 16px; background: var(--bg-subtle); font-size: 12px; font-weight: 600; color: var(--text-secondary); border-bottom: 1px solid var(--border-light); }
  .usage-card-body { padding: 20px 16px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
  .pill { padding: 4px 12px; border-radius: 9999px; font-size: 12px; font-weight: 500; display: inline-flex; align-items: center; gap: 6px; }
  .pill-dot { width: 6px; height: 6px; border-radius: 50%; }
  .badge-example { padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 600; }
  .btn-example { padding: 8px 16px; border-radius: 8px; font-size: 13px; font-weight: 500; border: none; cursor: default; }
  .alert-example { padding: 12px 16px; border-radius: 8px; font-size: 13px; width: 100%; border-left: 3px solid; }
</style>
</head>
<body>
<div class="layout">
  <nav>
    <div class="nav-brand">
      <h1><span class="dot"></span> emaila.gent</h1>
      <p>Design Tokens v1</p>
    </div>
    <div class="nav-links">
      <div class="nav-section-label">Foundations</div>
      <a href="#colors">Color Scales</a>
      <a href="#typography">Typography</a>
      <a href="#spacing">Spacing</a>
      <div class="nav-section-label">Attributes</div>
      <a href="#radius">Radius</a>
      <a href="#shadows">Shadows</a>
      <a href="#opacity">Opacity</a>
      <div class="nav-section-label">System</div>
      <a href="#usage">Usage Guide</a>
    </div>
    <div class="nav-footer">
      <button class="theme-btn" onclick="toggleTheme()" aria-label="Toggle theme">
        <svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>
        <svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
      </button>
    </div>
  </nav>
  <main>
    <section id="colors">
      <div class="section-header"><h2>Color Scales</h2><span class="badge">Radix · 12 steps</span></div>
${colorSections}
      <div class="step-ref" style="margin-top:32px">
        <div class="step-ref-header">Step</div><div class="step-ref-header">Role</div><div class="step-ref-header">Use for</div>
        <div class="step-group">Backgrounds</div>
        <div class="step-ref-row"><div><span class="step-num">1</span></div><div><span class="step-name">App background</span></div><div><span class="step-use">Page bg, body</span></div></div>
        <div class="step-ref-row"><div><span class="step-num">2</span></div><div><span class="step-name">Subtle background</span></div><div><span class="step-use">Cards, panels, sidebar</span></div></div>
        <div class="step-group">Component backgrounds</div>
        <div class="step-ref-row"><div><span class="step-num">3</span></div><div><span class="step-name">UI element bg</span></div><div><span class="step-use">Badge bg, input bg, subtle pill</span></div></div>
        <div class="step-ref-row"><div><span class="step-num">4</span></div><div><span class="step-name">Hovered bg</span></div><div><span class="step-use">Hover state of step 3</span></div></div>
        <div class="step-ref-row"><div><span class="step-num">5</span></div><div><span class="step-name">Active / Selected bg</span></div><div><span class="step-use">Active state, selected row</span></div></div>
        <div class="step-group">Borders</div>
        <div class="step-ref-row"><div><span class="step-num">6</span></div><div><span class="step-name">Subtle border</span></div><div><span class="step-use">Dividers, card borders</span></div></div>
        <div class="step-ref-row"><div><span class="step-num">7</span></div><div><span class="step-name">Element border</span></div><div><span class="step-use">Input borders, focus rings</span></div></div>
        <div class="step-ref-row"><div><span class="step-num">8</span></div><div><span class="step-name">Hovered border</span></div><div><span class="step-use">Hover state of step 7</span></div></div>
        <div class="step-group">Solid colors</div>
        <div class="step-ref-row"><div><span class="step-num">9</span></div><div><span class="step-name">Solid bg</span></div><div><span class="step-use">Primary buttons, solid pills</span></div></div>
        <div class="step-ref-row"><div><span class="step-num">10</span></div><div><span class="step-name">Hovered solid</span></div><div><span class="step-use">Hover state of step 9</span></div></div>
        <div class="step-group">Text</div>
        <div class="step-ref-row"><div><span class="step-num">11</span></div><div><span class="step-name">Low-contrast text</span></div><div><span class="step-use">Secondary text, labels, icons</span></div></div>
        <div class="step-ref-row"><div><span class="step-num">12</span></div><div><span class="step-name">High-contrast text</span></div><div><span class="step-use">Headings, primary text</span></div></div>
      </div>
    </section>
    <section id="typography">
      <div class="section-header"><h2>Typography</h2><span class="badge">Geist + Geist Mono</span></div>
      <div class="type-specimen">
${headingRows}
      </div>
      <div class="type-specimen">
${paragraphRows}
      </div>
      <div class="type-specimen">
${labelRows}
      </div>
      <div class="code-block"><span style="color:var(--text-tertiary)">// Monospace — Geist Mono</span>
const agent = await sandbox.connect({ id });
const result = await agent.execute(task);
console.log(\`Completed in \${result.elapsed_ms}ms\`);</div>
    </section>
    <section id="spacing">
      <div class="section-header"><h2>Spacing</h2><span class="badge">4px base</span></div>
${spacingRows}
    </section>
    <section id="radius">
      <div class="section-header"><h2>Border Radius</h2><span class="badge">${
  Object.keys(radius).length
} values</span></div>
      <div class="radius-grid">
${radiusCards}
      </div>
    </section>
    <section id="shadows">
      <div class="section-header"><h2>Shadows</h2><span class="badge">${
  Object.keys(shadows).length - 1
} levels</span></div>
      <div class="shadow-grid">
${shadowCards}
      </div>
    </section>
    <section id="opacity">
      <div class="section-header"><h2>Opacity</h2><span class="badge">${
  Object.keys(opacity).length
} steps</span></div>
      <div class="opacity-grid">
${opacityChips}
      </div>
    </section>
    <section id="usage">
      <div class="section-header"><h2>Usage Guide</h2><span class="badge">recipes</span></div>
      <div class="usage-grid">
        <div class="usage-card">
          <div class="usage-card-header">Solid Pills</div>
          <div class="usage-card-body">
            <span class="pill" style="background:var(--green-9);color:white">Active</span>
            <span class="pill" style="background:var(--red-9);color:white">Failed</span>
            <span class="pill" style="background:var(--orange-9);color:white">Pending</span>
            <span class="pill" style="background:var(--blue-9);color:white">Running</span>
            <span class="pill" style="background:var(--gray-9);color:white">Idle</span>
          </div>
        </div>
        <div class="usage-card">
          <div class="usage-card-header">Subtle Pills</div>
          <div class="usage-card-body">
            <span class="pill" style="background:var(--green-3);color:var(--green-11)">Active</span>
            <span class="pill" style="background:var(--red-3);color:var(--red-11)">Failed</span>
            <span class="pill" style="background:var(--orange-3);color:var(--orange-11)">Pending</span>
            <span class="pill" style="background:var(--blue-3);color:var(--blue-11)">Running</span>
            <span class="pill" style="background:var(--gray-3);color:var(--gray-11)">Idle</span>
          </div>
        </div>
        <div class="usage-card">
          <div class="usage-card-header">Outline Pills</div>
          <div class="usage-card-body">
            <span class="pill" style="border:1px solid var(--green-7);color:var(--green-11)"><span class="pill-dot" style="background:var(--green-9)"></span>Active</span>
            <span class="pill" style="border:1px solid var(--red-7);color:var(--red-11)"><span class="pill-dot" style="background:var(--red-9)"></span>Failed</span>
            <span class="pill" style="border:1px solid var(--orange-7);color:var(--orange-11)"><span class="pill-dot" style="background:var(--orange-9)"></span>Pending</span>
            <span class="pill" style="border:1px solid var(--blue-7);color:var(--blue-11)"><span class="pill-dot" style="background:var(--blue-9)"></span>Running</span>
          </div>
        </div>
        <div class="usage-card">
          <div class="usage-card-header">Buttons</div>
          <div class="usage-card-body">
            <span class="btn-example" style="background:var(--gray-12);color:var(--gray-1)">Primary</span>
            <span class="btn-example" style="background:var(--gray-3);color:var(--gray-12)">Secondary</span>
            <span class="btn-example" style="background:var(--red-9);color:white">Delete</span>
          </div>
        </div>
        <div class="usage-card" style="grid-column: 1 / -1">
          <div class="usage-card-header">Alerts</div>
          <div class="usage-card-body" style="flex-direction:column;gap:12px">
            <div class="alert-example" style="background:var(--green-3);color:var(--green-11);border-color:var(--green-9)">Execution completed successfully in 4.2s.</div>
            <div class="alert-example" style="background:var(--red-3);color:var(--red-11);border-color:var(--red-9)">Sandbox timed out after 20 minutes.</div>
            <div class="alert-example" style="background:var(--orange-3);color:var(--orange-11);border-color:var(--orange-9)">Daily spend limit approaching ($4.50 / $5.00).</div>
            <div class="alert-example" style="background:var(--blue-3);color:var(--blue-11);border-color:var(--blue-9)">Agent is processing your request.</div>
          </div>
        </div>
      </div>
      <div class="code-block" style="margin-top:16px"><span style="color:var(--text-tertiary)">/* Recipe: step 3 bg + step 11 text for subtle, step 9 bg + white text for solid */</span>
.pill-success  { background: var(--green-3);  color: var(--green-11); }
.pill-error    { background: var(--red-3);    color: var(--red-11); }
.pill-warning  { background: var(--orange-3); color: var(--orange-11); }
.pill-info     { background: var(--blue-3);   color: var(--blue-11); }
.alert-success { background: var(--green-3);  color: var(--green-11); border-left: 3px solid var(--green-9); }</div>
    </section>
  </main>
</div>
<script>
function toggleTheme(){const r=document.documentElement;if(r.classList.contains('dark')){r.classList.remove('dark');r.classList.add('light')}else if(r.classList.contains('light')){r.classList.remove('light');r.classList.add('dark')}else{r.classList.add('dark')}}
const sections=document.querySelectorAll('section[id]'),navLinks=document.querySelectorAll('.nav-links a');
const observer=new IntersectionObserver(e=>{e.forEach(entry=>{if(entry.isIntersecting){navLinks.forEach(l=>l.classList.remove('active'));const a=document.querySelector('.nav-links a[href="#'+entry.target.id+'"]');if(a)a.classList.add('active')}})},{rootMargin:'-20% 0px -70% 0px'});
sections.forEach(s=>observer.observe(s));
</script>
</body>
</html>`;

await Deno.writeTextFile(dir + "design-system.html", html);
console.log("✅ design-system.html");
