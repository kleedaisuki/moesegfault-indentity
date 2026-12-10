import { authRouteHref } from "../environment";
import type { AppRoute } from "../router";
import type { Locale, MessageKey } from "../i18n";
import { translate } from "../i18n";
import type { Theme } from "../preferences";
import { el } from "./dom";
import { icon } from "./icons";
import { LOCALES } from "@moesegfault/frontend-shared";

/** 页面外壳及可替换主内容。Application shell and replaceable main content. */
export interface AppShell { root: HTMLElement; main: HTMLElement; setActiveRoute(route: AppRoute): void }

/** 外壳中的显示偏好与事件。Display preferences and events used by the shell. */
export interface ShellOptions { locale: Locale; theme: Theme; accountOrigin: string;
  /** Live route location used to preserve only validated Account return destinations. */
  authLocation?: Pick<Location, "hostname" | "href">;
  inAppBrowser?: string; onLocale(locale: Locale): void; onTheme(theme: Theme): void }

/** 构建轻量、可本地化的登录外壳。Builds a lightweight, localizable login shell. */
export function createShell(options: ShellOptions): AppShell {
  const t = (key: MessageKey) => translate(options.locale, key);
  const language = el("select", { className: "toolbar-select", attrs: { "aria-label": t("language") } },
    ...LOCALES.map(({ tag, autonym, htmlLang }) => el("option", {
      attrs: { value: tag, lang: htmlLang },
    }, autonym)));
  language.value = options.locale;
  language.addEventListener("change", () => options.onLocale(language.value as Locale));
  const theme = el("select", { className: "toolbar-select", attrs: { "aria-label": t("theme") } },
    ...(["system", "light", "dark"] as const).map((value) => el("option", { attrs: { value, selected: options.theme === value } }, t(value))));
  theme.addEventListener("change", () => options.onTheme(theme.value as Theme));
  const main = el("main", { attrs: { id: "main-content", tabindex: "-1" } });
  const links = (["/login", "/register"] as const).map((href) => el("a", { attrs: { href: authRouteHref(href, options.authLocation) }, dataset: { route: href } }, t(href === "/login" ? "login" : "register")));
  const root = el("div", { className: "app-shell" },
    el("header", { className: "site-header" },
      el("a", { className: "brand", attrs: { href: authRouteHref("/login", options.authLocation), "aria-label": t("brand") } }, el("img", { attrs: { src: "/assets/brand.svg", alt: "", width: "28", height: "28" } }), el("span", {}, "moeSegFault"), el("small", {}, "identity")),
      el("nav", { className: "top-nav", attrs: { "aria-label": t("brand") } }, ...links),
      el("div", { className: "display-tools" }, el("span", { className: "tool" }, icon("globe"), language), el("span", { className: "tool" }, icon("moon"), theme))),
    options.inAppBrowser ? inAppNotice(options.inAppBrowser, t) : undefined, main,
    el("footer", { className: "site-footer" }, el("a", { attrs: { href: options.accountOrigin } }, t("accountLink"), icon("external"))));
  return { root, main, setActiveRoute(route) {
    // Size the route's containing block instead of translating an oversized child form.
    main.dataset.route = route;
    for (const link of links) {
      link.toggleAttribute("aria-current", link.dataset.route === route);
      link.setAttribute("href", authRouteHref(link.dataset.route as "/login" | "/register", options.authLocation));
    }
    root.querySelector<HTMLAnchorElement>(".brand")?.setAttribute("href", authRouteHref("/login", options.authLocation));
  } };
}

/** 创建页面标题区；说明只在缺少它会导致误操作时出现。Creates a page heading; an intro appears only when omitting it would cause a mistake. */
export function pageHeading(title: string, intro?: string): HTMLElement {
  return el("header", { className: "page-heading" }, el("h1", {}, title), intro && el("p", { className: "lede" }, intro));
}

function inAppNotice(name: string, t: (key: MessageKey) => string): HTMLElement {
  const button = el("button", { className: "text-button", attrs: { type: "button" } }, t("openBrowser"));
  button.addEventListener("click", async () => { try { await navigator.clipboard.writeText(location.href); button.textContent = t("copied"); } catch { window.prompt(t("openBrowser"), location.href); } });
  return el("aside", { className: "browser-notice", attrs: { role: "note" } }, el("strong", {}, `${t("inAppTitle")} · ${name}`), el("span", {}, t("inAppBody")), button);
}
