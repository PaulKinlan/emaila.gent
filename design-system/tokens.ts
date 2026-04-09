/** Design System Tokens — emaila.gent */
/** Monochrome, theme-aware. Source of truth for all design tokens. */

// Radix UI color scales — 12 steps per palette
// Steps 1-2: backgrounds, 3-5: component bg, 6-8: borders, 9-10: solid, 11-12: text
export const colors = {
  gray: {
    1: "#fcfcfc",
    2: "#f9f9f9",
    3: "#f0f0f0",
    4: "#e8e8e8",
    5: "#e0e0e0",
    6: "#d9d9d9",
    7: "#cecece",
    8: "#bbbbbb",
    9: "#8d8d8d",
    10: "#838383",
    11: "#646464",
    12: "#202020",
  },
  green: {
    1: "#fbfefc",
    2: "#f4fbf6",
    3: "#e6f6eb",
    4: "#d6f1df",
    5: "#c4e8d1",
    6: "#adddc0",
    7: "#8eceaa",
    8: "#5bb98b",
    9: "#30a46c",
    10: "#2b9a66",
    11: "#218358",
    12: "#193b2d",
  },
  orange: {
    1: "#fefcfb",
    2: "#fff7ed",
    3: "#ffefd6",
    4: "#ffdfb5",
    5: "#ffd19a",
    6: "#ffc182",
    7: "#f5ae73",
    8: "#ec9455",
    9: "#f76b15",
    10: "#ef5f00",
    11: "#cc4e00",
    12: "#582d1d",
  },
  red: {
    1: "#fffcfc",
    2: "#fff7f7",
    3: "#feebec",
    4: "#ffdbdc",
    5: "#ffcdce",
    6: "#fdbdbe",
    7: "#f4a9aa",
    8: "#eb8e90",
    9: "#e5484d",
    10: "#dc3e42",
    11: "#ce2c31",
    12: "#641723",
  },
  blue: {
    1: "#fbfdff",
    2: "#f4faff",
    3: "#e6f4fe",
    4: "#d5efff",
    5: "#c2e5ff",
    6: "#acd8fc",
    7: "#8ec8f6",
    8: "#5eb1ef",
    9: "#0090ff",
    10: "#0588f0",
    11: "#0d74ce",
    12: "#113264",
  },
} as const;

export const colorsDark = {
  gray: {
    1: "#111111",
    2: "#191919",
    3: "#222222",
    4: "#2a2a2a",
    5: "#313131",
    6: "#3a3a3a",
    7: "#484848",
    8: "#606060",
    9: "#6e6e6e",
    10: "#7b7b7b",
    11: "#b4b4b4",
    12: "#eeeeee",
  },
  green: {
    1: "#0e1512",
    2: "#121b17",
    3: "#132d21",
    4: "#113b29",
    5: "#174933",
    6: "#20573e",
    7: "#28684a",
    8: "#2f7c57",
    9: "#30a46c",
    10: "#33b074",
    11: "#3dd68c",
    12: "#b1f1cb",
  },
  orange: {
    1: "#17120e",
    2: "#1e160f",
    3: "#331e0b",
    4: "#462100",
    5: "#562800",
    6: "#66350c",
    7: "#7e451d",
    8: "#a35829",
    9: "#f76b15",
    10: "#ff801f",
    11: "#ffa057",
    12: "#ffe0c2",
  },
  red: {
    1: "#191111",
    2: "#201314",
    3: "#3b1219",
    4: "#500f1c",
    5: "#611623",
    6: "#72232d",
    7: "#8c333a",
    8: "#b54548",
    9: "#e5484d",
    10: "#ec5d5e",
    11: "#ff9592",
    12: "#ffd1d9",
  },
  blue: {
    1: "#0d1520",
    2: "#111927",
    3: "#0d2847",
    4: "#003362",
    5: "#004074",
    6: "#104d87",
    7: "#205d9e",
    8: "#2870bd",
    9: "#0090ff",
    10: "#3b9eff",
    11: "#70b8ff",
    12: "#c2e6ff",
  },
} as const;

export const typography = {
  fontFamily:
    "'Geist', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', 'Helvetica Neue', sans-serif",
  fontFamilyMono: "'Geist Mono', 'SF Mono', 'Fira Code', 'Consolas', monospace",
  headings: {
    h1: { fontSize: 32, lineHeight: 44, letterSpacing: -0.02, fontWeight: 400 },
    h2: { fontSize: 28, lineHeight: 36, letterSpacing: -0.02, fontWeight: 400 },
    h3: { fontSize: 24, lineHeight: 32, letterSpacing: -0.02, fontWeight: 400 },
    h4: { fontSize: 20, lineHeight: 28, letterSpacing: 0, fontWeight: 400 },
    h5: { fontSize: 18, lineHeight: 24, letterSpacing: 0, fontWeight: 400 },
    h6: { fontSize: 16, lineHeight: 24, letterSpacing: 0, fontWeight: 400 },
  },
  paragraphs: {
    lg: { fontSize: 18, lineHeight: 28, fontWeight: 400 },
    md: { fontSize: 16, lineHeight: 24, fontWeight: 400 },
    sm: { fontSize: 14, lineHeight: 20, fontWeight: 400 },
    xs: { fontSize: 12, lineHeight: 16, fontWeight: 400 },
  },
  labels: {
    lg: { fontSize: 16, lineHeight: 18, fontWeight: 500 },
    md: { fontSize: 14, lineHeight: 16, fontWeight: 500 },
    sm: { fontSize: 12, lineHeight: 16, fontWeight: 500 },
    xs: { fontSize: 10, lineHeight: 14, fontWeight: 500 },
  },
  weights: {
    normal: 400,
    medium: 500,
    semibold: 600,
    bold: 700,
  },
} as const;

export const spacing = {
  xxs: 4,
  xs: 8,
  sm: 12,
  md: 16,
  lg: 20,
  xl: 24,
  "2xl": 32,
  "3xl": 40,
  "4xl": 48,
  "5xl": 64,
  "6xl": 80,
  "7xl": 96,
} as const;

export const radius = {
  sm: 4,
  md: 8,
  lg: 12,
  xl: 16,
  "2xl": 20,
  "3xl": 24,
  full: 9999,
} as const;

export const shadows = {
  xs: "0 1px 2px rgba(0, 0, 0, 0.05)",
  sm: "0 2px 4px rgba(0, 0, 0, 0.06)",
  md: "0 4px 12px rgba(0, 0, 0, 0.08)",
  lg: "0 8px 24px rgba(0, 0, 0, 0.1)",
  xl: "0 16px 40px rgba(0, 0, 0, 0.12)",
  "2xl": "0 24px 56px rgba(0, 0, 0, 0.16)",
  none: "none",
} as const;

export const opacity = {
  5: 0.05,
  10: 0.1,
  15: 0.15,
  20: 0.2,
  25: 0.25,
  30: 0.3,
  40: 0.4,
  50: 0.5,
  60: 0.6,
  75: 0.75,
  90: 0.9,
} as const;

export const semantic = {
  light: {
    bg: {
      primary: colors.gray[1],
      secondary: colors.gray[2],
      tertiary: colors.gray[3],
      inverse: colors.gray[12],
    },
    text: {
      primary: colors.gray[12],
      secondary: colors.gray[11],
      tertiary: colors.gray[9],
      inverse: colors.gray[1],
    },
    border: {
      primary: colors.gray[6],
      secondary: colors.gray[4],
      focus: colors.gray[12],
    },
    interactive: {
      primary: colors.gray[12],
      primaryHover: colors.gray[11],
      secondary: colors.gray[1],
      secondaryHover: colors.gray[3],
    },
  },
  dark: {
    bg: {
      primary: colorsDark.gray[1],
      secondary: colorsDark.gray[2],
      tertiary: colorsDark.gray[3],
      inverse: colorsDark.gray[12],
    },
    text: {
      primary: colorsDark.gray[12],
      secondary: colorsDark.gray[11],
      tertiary: colorsDark.gray[9],
      inverse: colorsDark.gray[1],
    },
    border: {
      primary: colorsDark.gray[6],
      secondary: colorsDark.gray[4],
      focus: colorsDark.gray[12],
    },
    interactive: {
      primary: colorsDark.gray[12],
      primaryHover: colorsDark.gray[11],
      secondary: colorsDark.gray[3],
      secondaryHover: colorsDark.gray[5],
    },
  },
} as const;

// Type exports
export type RadixStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;
export type ColorScale = keyof typeof colors;
export type SpacingKey = keyof typeof spacing;
export type RadiusKey = keyof typeof radius;
export type ShadowKey = keyof typeof shadows;
export type OpacityKey = keyof typeof opacity;
export type Theme = keyof typeof semantic;
