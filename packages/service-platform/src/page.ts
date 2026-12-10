import { CLOVER_SVG, EMBERS_SVG } from "./clover";

/**
 * Shared shell for server-rendered platform pages (Decisions, Notifications).
 * It mirrors the Identity frontends — moesegfault-style v0.2.0 roles and the Identity pass — with
 * inline style only, because these pages' CSP allows inline style and nothing else.
 */
const style = `
:root{color-scheme:light dark;--bg:#fffdf9;--surface:#fff;--sunken:#fdf7ec;--text:#4b312a;--soft:#795a4d;--heading:#221315;--line:#2b18161f;--line-strong:#2b181642;--action:#bf2029;--on-action:#fffdf9;--action-hover:#a91d26;--accent:#e5403b;--brand:#bf2029;--focus:#2b1816;--ring:#e5403b42;
font:16px/1.65 "Geist Variable",Geist,Inter,"Helvetica Neue","PingFang SC","Noto Sans SC","Microsoft YaHei",system-ui,sans-serif;color:var(--text);background:var(--bg);-webkit-font-smoothing:antialiased}
@media(prefers-color-scheme:dark){:root{--bg:#160b0c;--surface:#221315;--sunken:#100708;--text:#f3e6d8;--soft:#c3a698;--heading:#fffdf9;--line:#fffdf91f;--line-strong:#fffdf942;--action:#ff6a5c;--on-action:#160b0c;--action-hover:#ff8378;--accent:#ff6a5c;--brand:#77131d;--focus:#fae19c;--ring:#ff6a5c42}}
*{box-sizing:border-box}body{margin:0;min-height:100svh;display:flex;flex-direction:column}
body::before{content:"";position:fixed;z-index:-1;inset:0 0 auto;height:26rem;background-image:linear-gradient(var(--line) 1px,transparent 1px),linear-gradient(90deg,var(--line) 1px,transparent 1px);background-position:-1px -1px;background-size:32px 32px;-webkit-mask-image:linear-gradient(#000,transparent);mask-image:linear-gradient(#000,transparent)}
header,footer{width:min(1180px,calc(100% - 2rem));margin:0 auto}
header{display:flex;align-items:center;gap:.625rem;padding:.875rem 0;color:var(--heading);font-weight:600;letter-spacing:-.02em}
header i{display:grid;place-items:center;width:28px;height:28px;border-radius:7px;background:linear-gradient(160deg,#e5403b,#9c1823);color:#fffdf9;font:600 15px/1 inherit;font-style:normal}
main{position:relative;width:min(560px,calc(100% - 2rem));margin:clamp(2rem,7vh,4.5rem) auto 4rem}
h1{margin:0 0 1rem;color:var(--heading);font-size:clamp(1.75rem,5vw,2.25rem);font-weight:600;line-height:1.2;letter-spacing:-.035em;text-wrap:balance}
h1:lang(zh){word-break:keep-all;overflow-wrap:break-word}
p{margin:0;color:var(--soft);white-space:pre-wrap;overflow-wrap:anywhere}
.pass{--stub:51px;--notch:7px;--pad:clamp(1.25rem,4vw,2rem);position:relative;padding:calc(var(--stub) + var(--pad)) var(--pad) var(--pad);border:1px solid var(--line);border-radius:12px;background:var(--surface);
-webkit-mask:radial-gradient(circle at 0 var(--stub),#0000 var(--notch),#000 calc(var(--notch) + .5px)) left/51% 100% no-repeat,radial-gradient(circle at 100% var(--stub),#0000 var(--notch),#000 calc(var(--notch) + .5px)) right/51% 100% no-repeat;
mask:radial-gradient(circle at 0 var(--stub),#0000 var(--notch),#000 calc(var(--notch) + .5px)) left/51% 100% no-repeat,radial-gradient(circle at 100% var(--stub),#0000 var(--notch),#000 calc(var(--notch) + .5px)) right/51% 100% no-repeat}
.stub{position:absolute;inset:-1px -1px auto;height:calc(var(--stub) + 1px);overflow:hidden;border-radius:12px 12px 0 0;background:var(--brand)}
.stub .embers{position:absolute;inset:1px 0 0;width:100%;height:var(--stub)}
.stub .clover{position:absolute;top:1px;right:9px;width:var(--stub);height:var(--stub)}
.pass::after{content:"";position:absolute;inset:var(--stub) calc(var(--notch) + 6px) auto;border-top:2px dotted color-mix(in srgb,var(--brand) 38%,var(--line))}
form{display:grid;gap:1.25rem;margin-top:1.5rem}
fieldset{display:grid;gap:.5rem;margin:0;padding:0;border:0}
legend,.field{color:var(--heading);font-size:.8125rem;font-weight:500}legend{margin-bottom:.5rem;padding:0}
.field{display:grid;gap:.375rem}
.choice{display:flex;align-items:center;gap:.75rem;min-height:44px;padding:.625rem .875rem;border:1px solid var(--line-strong);border-radius:6px;color:var(--heading);font-size:.9375rem;cursor:pointer;transition:border-color .12s,background-color .12s}
.choice:hover{border-color:color-mix(in srgb,var(--heading) 38%,transparent)}
.choice:has(input:checked){border-color:var(--accent);background:color-mix(in srgb,var(--accent) 7%,var(--surface))}
input:not([type=radio]):not([type=checkbox]),select,textarea{width:100%;min-height:44px;padding:.375rem .75rem;border:1px solid var(--line-strong);border-radius:6px;color:var(--heading);background:var(--surface);font:inherit;font-weight:400}
textarea{min-height:7.5rem;padding-block:.5rem;resize:vertical}
input:focus-visible,select:focus-visible,textarea:focus-visible{border-color:var(--accent);outline:2px solid transparent;box-shadow:0 0 0 3px var(--ring)}
input[type=radio],input[type=checkbox]{width:16px;height:16px;margin:0;flex:none;accent-color:var(--action)}
.confirm{display:flex;gap:.625rem;align-items:center;color:var(--text);font-size:.875rem;line-height:1.5}
button{min-height:44px;padding:.5rem 1rem;border:0;border-radius:6px;color:var(--on-action);background:var(--action);font:inherit;font-size:.9375rem;font-weight:500;cursor:pointer;transition:background-color .12s}
button:hover{background:var(--action-hover)}
.link{display:inline-flex;align-items:center;gap:.5rem;min-height:44px;margin-top:1.5rem;padding:.5rem 1rem;border-radius:6px;color:var(--on-action);background:var(--action);font-weight:500;text-decoration:none}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
::selection{color:#221315;background:#fae19c}
footer{margin-top:auto;padding:1rem 0;border-top:1px solid var(--line);color:var(--soft);font:12px/1.5 "Geist Mono Variable","Geist Mono",ui-monospace,monospace;text-align:center}
@media(forced-colors:active){.pass{-webkit-mask:none;mask:none;border-color:CanvasText}}
`;

/** Escaped title and trusted inner HTML in, a complete document out. */
export function platformPage(options: { title: string; locale: string; service: string; content: string }): string {
  return `<!doctype html><html lang="${options.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${options.title} · moeSegFault</title><style>${style}</style></head>`
    + `<body><header><i aria-hidden="true">K</i>moeSegFault</header>`
    + `<main class="pass"><div class="stub" aria-hidden="true">${EMBERS_SVG}${CLOVER_SVG}</div>${options.content}</main>`
    + `<footer>${options.service}</footer></body></html>`;
}
