/**
 * 16×16 stroked glyphs shared by Login and Account.
 * Generic shapes (check, chevrons, arrows, copy, status, sun, moon) are copied from
 * moesegfault-style v0.2.0 `iconGlyphs`; identity-specific shapes are drawn here on the same grid
 * (1.5 stroke, round caps), because upstream ships no account, key, or device vocabulary.
 */
export const glyphs = {
  check: "M3 8.5 6.5 12 13 4.5",
  x: "m4 4 8 8m0-8-8 8",
  chevron: "m6 4 4 4-4 4",
  "chevron-down": "m4 6 4 4 4-4",
  arrow: "M3 8h10M9 4l4 4-4 4",
  external: "M9.5 2.25h4.25V6.5M13.5 2.5 7.75 8.25M11.75 9.5v4.25h-9.5v-9.5H6.5",
  copy: "M6 6h7.5v7.5H6zM10 6V2.5H2.5V10H6",
  info: "M8 14.25a6.25 6.25 0 1 0 0-12.5 6.25 6.25 0 0 0 0 12.5ZM8 7.5v3.25M8 5.1v.05",
  success: "M8 14.25a6.25 6.25 0 1 0 0-12.5 6.25 6.25 0 0 0 0 12.5ZM5.25 8.25l2 2 3.5-4",
  warning: "M8 2 14.5 13.5h-13zM8 6.5v3.25M8 11.6v.05",
  danger: "M5.2 1.75h5.6l3.45 3.45v5.6l-3.45 3.45H5.2L1.75 10.8V5.2zM8 5v3.75M8 11v.05",
  sun: "M8 10.75a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM8 1.25v1.5m0 10.5v1.5M1.25 8h1.5m10.5 0h1.5M3.2 3.2l1.1 1.1m7.4 7.4 1.1 1.1m0-9.6-1.1 1.1m-7.4 7.4-1.1 1.1",
  moon: "M13.75 9.6A6 6 0 0 1 6.4 2.25a6 6 0 1 0 7.35 7.35Z",
  globe: "M8 14.25a6.25 6.25 0 1 0 0-12.5 6.25 6.25 0 0 0 0 12.5ZM1.75 8h12.5M8 1.75C6.3 3.45 5.5 5.55 5.5 8s.8 4.55 2.5 6.25M8 1.75c1.7 1.7 2.5 3.8 2.5 6.25s-.8 4.55-2.5 6.25",
  palette: "M8 1.75a6.25 6.25 0 1 0 0 12.5c.9 0 1.25-.6 1.25-1.2 0-.8-.75-1.05-.75-1.8 0-.7.55-1.25 1.25-1.25h1.6a2.9 2.9 0 0 0 2.9-2.9c0-3-2.75-5.35-6.25-5.35ZM5 7.75v.05M6.5 4.75v.05M9.75 4.75v.05",
  user: "M8 7.5a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM2.75 14c.4-2.9 2.6-4.5 5.25-4.5s4.85 1.6 5.25 4.5",
  key: "M5 14a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm2.1-5.1 6.4-6.4M11 5l2 2M9.25 6.75l1.5 1.5",
  lock: "M3.25 7.25h9.5v6.5h-9.5zM5.25 7.25V5a2.75 2.75 0 0 1 5.5 0v2.25M8 10v1.25",
  mail: "M1.75 3.75h12.5v8.5H1.75zM2 4l6 4.75L14 4",
  phone: "M4.75 1.75h6.5v12.5h-6.5zM7.25 12h1.5",
  shield: "M8 1.75 13.25 3.5v4.25c0 3.1-2.2 5.3-5.25 6.5-3.05-1.2-5.25-3.4-5.25-6.5V3.5zM5.75 8l1.6 1.6L10.5 6.5",
  devices: "M1.75 2.75h9v6.5h-9zM4 12.75h4.5M6.25 9.25v3.5M11.75 5.75h2.5v7.5h-2.5z",
  apps: "M2 2h5v5H2zm7 0h5v5H9zM2 9h5v5H2zm7 0h5v5H9z",
  logout: "M6.25 2.25h-3.5v11.5h3.5M10.25 5l3 3-3 3M13 8H6.25",
  sparkle: "M8 1.75C8.6 5.6 10.4 7.4 14.25 8 10.4 8.6 8.6 10.4 8 14.25 7.4 10.4 5.6 8.6 1.75 8 5.6 7.4 7.4 5.6 8 1.75Z",
  github: "M6 14.25v-2.1c-2.8.6-3.4-1.2-3.4-1.2M10 14.25v-2.1c0-.7-.2-1.2-.6-1.5 1.9-.2 3.6-1 3.6-3.8 0-.8-.3-1.5-.8-2 .1-.4.3-1.3-.1-2.2 0 0-.7-.2-2.2.8a7.4 7.4 0 0 0-3.9 0C4.5 2.4 3.8 2.6 3.8 2.6c-.4.9-.2 1.8-.1 2.2-.5.5-.8 1.2-.8 2 0 2.8 1.7 3.6 3.6 3.8-.4.3-.5.8-.5 1.5",
} as const;

/** 可用字形名。Available glyph names. */
export type GlyphName = keyof typeof glyphs;

/**
 * 创建装饰性内联 SVG；名称由父控件提供。
 * Creates a decorative inline SVG; the surrounding control supplies the accessible name.
 */
export function glyph(name: GlyphName, className = "icon"): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", `${className} icon--${name}`);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", glyphs[name]);
  svg.append(path);
  return svg;
}
