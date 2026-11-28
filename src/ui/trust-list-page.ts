import { calculateJwkThumbprint } from "jose";
import type { AgreementList } from "../keys/agreement-list.js";
import { e } from "./escape.js";
import { findInstitutionName, layout } from "./layout.js";

export interface TrustListPageDeps {
  iss: string;
  agreementList: AgreementList;
}

export async function renderTrustListPage(deps: TrustListPageDeps): Promise<string> {
  const memberSections = await Promise.all(
    deps.agreementList.members.map(async (m) => {
      const isSelf = m.iss === deps.iss;
      const keysHtml = m.jwks
        ? (
            await Promise.all(
              m.jwks.keys.map(async (k) => {
                const t = await calculateJwkThumbprint(k, "sha256").catch(
                  () => "(thumbprint failed)",
                );
                return `<tr>
                  <td><code>${e(k.kid ?? "(no kid)")}</code></td>
                  <td><code>${e(k.alg ?? "ES256")}</code></td>
                  <td class="mono" style="word-break:break-all">${e(t)}</td>
                </tr>`;
              }),
            )
          ).join("")
        : "";

      const keyBlock = m.jwks_uri
        ? `<div class="muted" style="margin-top:0.5rem">
            <strong>jwks_uri:</strong> <code style="word-break:break-all">${e(m.jwks_uri)}</code>
            <br>
            HTTPS で fetch、TLS で transport authenticity を担保（thumbprint 確認不要）
          </div>`
        : m.jwks
          ? `<table style="margin-top:0.5rem;table-layout:fixed;width:100%">
            <colgroup>
              <col style="width:9rem">
              <col style="width:5rem">
              <col>
            </colgroup>
            <thead><tr><th>kid</th><th>alg</th><th>thumbprint (SHA-256)</th></tr></thead>
            <tbody>${keysHtml}</tbody>
          </table>`
          : `<div class="muted">(no keys)</div>`;

      return `<div class="card">
        <h3 style="margin-top:0">
          ${isSelf ? "🏠 " : ""}${e(m.name)}
          ${isSelf ? '<span class="badge badge-success">self</span>' : ""}
        </h3>
        <div class="muted">iss</div>
        <div class="mono" style="word-break:break-all">${e(m.iss)}</div>
        <div class="muted" style="margin-top:0.5rem">gateway_url</div>
        <div class="mono" style="word-break:break-all">${e(m.gateway_url)}</div>
        ${keyBlock}
      </div>`;
    }),
  );

  const content = `
    <h1>トラストリスト</h1>
    <p class="muted">
      この Gateway が信じる発行者の一覧（paper §III-C 協定機関リスト）。
      編集は CLI から: <code>pnpm trust-list add / remove</code>。
    </p>

    <div style="display:flex;flex-direction:column;gap:1rem">${memberSections.join("")}</div>

    <div class="card">
      <h3 style="margin-top:0">編集コマンド</h3>
      <pre><code>pnpm trust-list list   &lt;trust-list-path&gt;
pnpm trust-list add    &lt;path&gt; --iss &lt;iss&gt; --name &lt;name&gt; --gateway-url &lt;url&gt; \\
                       (--jwks-uri &lt;url&gt; | --jwks-path &lt;jwk-file&gt;)
pnpm trust-list remove &lt;path&gt; --iss &lt;iss&gt;</code></pre>
      <p class="muted">編集後は Gateway を再起動してください（PoC 時点では hot reload なし）。</p>
    </div>
  `;

  return layout(content, {
    title: "トラストリスト",
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "trust-list",
  });
}
