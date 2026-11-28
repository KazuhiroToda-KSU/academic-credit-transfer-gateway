import type { AgreementList } from "../keys/agreement-list.js";
import { e } from "./escape.js";

export type NavKey = "dashboard" | "csv" | "workflows" | "audit" | "trust-list";

export interface LayoutOpts {
  title: string;
  iss: string;
  /**
   * Human-readable display name for this Gateway (e.g. "University A").
   * When provided, the header shows this name with the raw `iss` as a
   * smaller subtitle so operators see their institution name first
   * and the technical identifier second. When omitted, the header
   * falls back to showing `iss` alone (legacy behavior).
   */
  displayName?: string;
  active?: NavKey;
}

/**
 * Look up the human-readable name for an institution from a trust list.
 * Returns the matching member's `name`, or `undefined` if the iss is not
 * in the list. Used at layout time so the dashboard header reflects the
 * registrar-friendly name instead of the raw `iss` URL.
 */
export function findInstitutionName(iss: string, list: AgreementList): string | undefined {
  return list.members.find((m) => m.iss === iss)?.name;
}

const NAV: { key: NavKey; href: string; label: string }[] = [
  { key: "dashboard", href: "/", label: "ダッシュボード" },
  { key: "csv", href: "/ui/csv", label: "CSV 入出力" },
  { key: "workflows", href: "/ui/workflows", label: "ワークフロー" },
  { key: "audit", href: "/ui/audit", label: "監査ログ" },
  { key: "trust-list", href: "/ui/trust-list", label: "トラストリスト" },
];

export function layout(content: string, opts: LayoutOpts): string {
  const navItems = NAV.map((n) => {
    const active = opts.active === n.key ? ' class="active"' : "";
    return `<a href="${e(n.href)}"${active}>${e(n.label)}</a>`;
  }).join("");
  const headerTitle = opts.displayName ?? opts.iss;
  const issSubtitle = opts.displayName
    ? `<div class="muted" style="font-family:var(--mono,monospace);font-size:0.75rem">${e(opts.iss)}</div>`
    : "";
  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${e(opts.title)} — ${e(headerTitle)}</title>
  <link rel="stylesheet" href="/ui/static/style.css">
</head>
<body>
  <header>
    <div class="header-row">
      <div>
        <div class="header-iss">${e(headerTitle)}</div>
        ${issSubtitle}
        <div class="muted">Credit Transfer Protocol Gateway</div>
      </div>
    </div>
    <nav>${navItems}</nav>
  </header>
  <main>
    ${content}
  </main>
</body>
</html>`;
}
