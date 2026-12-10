import { glyph, type GlyphName } from "@moesegfault/frontend-shared";
import { el } from "./dom";

/** 登录站使用的共享字形名。Shared glyph names used by the login site. */
export type IconName = GlyphName;

/** 创建无外部请求的装饰性 SVG。Creates a decorative SVG without external requests. */
export function icon(name: IconName, className = "icon"): SVGSVGElement {
  return glyph(name, className);
}

/** 创建图标与文本组合。Creates an icon-and-label fragment. */
export function iconLabel(name: IconName, label: string): DocumentFragment {
  const fragment = document.createDocumentFragment(); fragment.append(icon(name), el("span", {}, label)); return fragment;
}
