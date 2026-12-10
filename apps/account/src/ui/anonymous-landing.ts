import type { MessageKey } from "../i18n";
import { el, icon } from "./dom";
import type { GlyphName } from "@moesegfault/frontend-shared";

type Translate = (key: MessageKey) => string;

/** 匿名页的已验证导航目标。Validated navigation targets for the anonymous landing page. */
export interface AnonymousLandingLinks { signInHref: string; registerHref: string; }

const features: ReadonlyArray<[MessageKey, GlyphName]> = [
  ["landingProfileTitle", "user"],
  ["landingSecurityTitle", "shield"],
  ["landingControlTitle", "apps"],
];

/**
 * 创建账号中心的公开介绍页，并将登录操作绑定到调用方提供的安全深链接。
 * Creates the public Account Center introduction and binds its sign-in action to the caller-provided safe deep link.
 *
 * @example
 * ```ts
 * main.replaceChildren(createAnonymousLanding(t, {
 *   signInHref: "https://login.example/login?return_uri=...",
 *   registerHref: "https://login.example/register",
 * }));
 * ```
 */
export function createAnonymousLanding(t: Translate, links: AnonymousLandingLinks): HTMLElement {
  const featureList = el("ul", { className: "landing-features" }, ...features.map(([title, iconName]) =>
    el("li", { className: "landing-feature moe-glass" },
      el("span", { className: "landing-feature-icon" }, icon(iconName)),
      el("h2", {}, t(title)),
    ),
  ));

  return el("section", { className: "anonymous-landing", attrs: { "aria-labelledby": "landing-title" } },
    el("div", { className: "landing-hero" },
      el("div", { className: "landing-copy" },
        el("h1", { attrs: { id: "landing-title" } }, t("landingTitle")),
        el("p", { className: "landing-lede" }, t("landingBody")),
        el("div", { className: "landing-actions" },
          el("a", { className: "button primary landing-login", attrs: { href: links.signInHref } }, icon("key"), t("landingSignIn")),
          el("a", { className: "button quiet landing-register", attrs: { href: links.registerHref } }, t("landingCreateAccount")),
        ),
      ),
      // A blank pass: the layout of an identity card, drawn without words.
      el("div", { className: "landing-art", attrs: { "aria-hidden": "true" } },
        el("div", { className: "landing-pass pass" },
          el("img", { className: "landing-pass-photo", attrs: { src: "/icons/logo.svg", alt: "" } }),
          el("span", { className: "landing-pass-line" }), el("span", { className: "landing-pass-line short" }),
          el("span", { className: "landing-pass-chips" }, ...features.map(([, iconName]) => el("span", {}, icon(iconName)))),
        ),
      ),
    ),
    featureList,
  );
}
