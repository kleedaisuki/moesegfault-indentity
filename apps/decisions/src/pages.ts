import { escapeHtml, platformPage } from "@moesegfault/service-platform";
import type { DecisionInput } from "./model";

const translations = {
  en: { submit: "Confirm and submit", choose: "Your decision", done: "Response submitted", doneBody: "You can close this page.", expired: "This link is no longer available", home: "Decisions", homeBody: "Open the link in your moeSegFault email to respond.", confirm: "I confirm this response" },
  "zh-CN": { submit: "确认并提交", choose: "你的决定", done: "已提交回复", doneBody: "可以关闭此页面了。", expired: "此链接已失效", home: "决策中心", homeBody: "打开 moeSegFault 邮件中的链接以回复。", confirm: "我确认此回复" },
  ja: { submit: "確認して送信", choose: "あなたの選択", done: "回答を送信しました", doneBody: "このページを閉じてください。", expired: "このリンクは利用できません", home: "意思決定", homeBody: "moeSegFault のメールのリンクから回答してください。", confirm: "この回答を確認しました" },
};

export function page(title: string, content: string, locale = "en"): string {
  return platformPage({ title: escapeHtml(title), locale, service: "decisions", content });
}

export function decisionPage(input: DecisionInput, token: string, csrf: string): string {
  const t = translations[input.locale];
  const choices = input.choices ? `<fieldset><legend>${t.choose}</legend>${input.choices.map((choice) => `<label class="choice"><input type="radio" name="choice" value="${escapeHtml(choice.value)}" required><span>${escapeHtml(choice.label)}</span></label>`).join("")}</fieldset>` : "";
  const fields = (input.fields ?? []).map((field) => {
    const name = escapeHtml(field.name);
    const label = escapeHtml(field.label);
    const required = field.required ? " required" : "";
    if (field.type === "checkbox") return `<label class="confirm"><input type="checkbox" name="${name}"${required}>${label}</label>`;
    if (field.type === "textarea") return `<label class="field">${label}<textarea name="${name}" maxlength="4000"${required}></textarea></label>`;
    if (field.type === "select") return `<label class="field">${label}<select name="${name}"${required}><option value=""></option>${field.options?.map((option) => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label)}</option>`).join("")}</select></label>`;
    return `<label class="field">${label}<input type="${field.type}" name="${name}"${field.type === "number" ? " step=any" : " maxlength=4000"}${required}></label>`;
  }).join("");
  return page(input.title, `<h1>${escapeHtml(input.title)}</h1>${input.body ? `<p>${escapeHtml(input.body)}</p>` : ""}<form method="post" action="/d/${token}/submit"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">${choices}${fields}<button type="submit">${t.submit}</button></form>`, input.locale);
}

export function completedPage(locale: DecisionInput["locale"]): string {
  const t = translations[locale];
  return page(t.done, `<h1>${t.done}</h1><p>${t.doneBody}</p>`, locale);
}

export function expiredPage(): string {
  return page(translations.en.expired, `<h1>${translations.en.expired}</h1>`);
}

export function landingPage(): string {
  const t = translations.en;
  return page(t.home, `<h1>${t.home}</h1><p>${t.homeBody}</p>`);
}
