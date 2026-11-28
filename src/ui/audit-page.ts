import type { AuditEntry, JsonlAuditTrail } from "../audit/jsonl.js";
import { verifyMessage } from "../jws/verify.js";
import type { AgreementList } from "../keys/agreement-list.js";
import type { MessageType } from "../messages/index.js";
import { e } from "./escape.js";
import { formatJst } from "./format.js";
import { findInstitutionName, layout } from "./layout.js";
import { displayIdForWorkflow } from "./transaction-id.js";

export interface AuditPageDeps {
  iss: string;
  audit: JsonlAuditTrail;
  agreementList: AgreementList;
  /**
   * Deployment-specific iss → short-code map. See
   * `GatewayConfig.institution_codes`.
   */
  institutionCodes?: Readonly<Record<string, string>>;
}

export interface AuditFilters {
  msg_type?: string;
  direction?: string;
  request_id?: string;
  page?: number;
}

const PAGE_SIZE = 25;

const MSG_TYPE_OPTIONS: MessageType[] = [
  "inquiry_request",
  "inquiry_response",
  "enrollment_confirmation",
  "grade_report",
  "enrollment_cancellation",
  "protocol_error",
];

function applyFilters(
  entries: AuditEntry[],
  filters: AuditFilters,
  /** entry → 表示用トランザクション番号 (例: UNA-UNB-0a4d8f12)。 */
  displayIdOf: (en: AuditEntry) => string,
): AuditEntry[] {
  return entries.filter((en) => {
    if (filters.msg_type && en.msg_type !== filters.msg_type) return false;
    if (filters.direction && en.direction !== filters.direction) return false;
    if (filters.request_id) {
      // 素の request_id だけでなく、画面に表示しているトランザクション
      // 番号(大学略称プレフィックス込み)でも部分一致でヒットさせる。
      const q = filters.request_id.toLowerCase();
      const hitRaw = en.request_id.toLowerCase().includes(q);
      const hitDisplay = displayIdOf(en).toLowerCase().includes(q);
      if (!hitRaw && !hitDisplay) return false;
    }
    return true;
  });
}

function buildQuery(filters: AuditFilters, override: Partial<AuditFilters> = {}): string {
  const merged = { ...filters, ...override };
  const params = new URLSearchParams();
  if (merged.msg_type) params.set("msg_type", merged.msg_type);
  if (merged.direction) params.set("direction", merged.direction);
  if (merged.request_id) params.set("request_id", merged.request_id);
  if (merged.page !== undefined) params.set("page", String(merged.page));
  const s = params.toString();
  return s ? `?${s}` : "";
}

interface VerifyResultRow {
  ok: boolean;
  error?: string;
  /**
   * The payload re-derived from the JWS at display time. This is the
   * AUTHORITATIVE message — the audit entry's stored `message` field is a
   * non-authoritative cache that an attacker with write access to
   * `audit.jsonl` could tamper with.
   */
  jws_payload?: unknown;
  /**
   * True when the stored `message` field's canonical JSON differs from the
   * JWS-derived payload's. Indicates that `audit.jsonl` was modified
   * post-write (the JWS itself remains valid because the signature only
   * covers the JWS body, not the surrounding audit entry).
   */
  tampered?: boolean;
}

/**
 * Stable JSON representation for tamper comparison. Sorts keys recursively
 * so that an entry whose stored `message` only differs by key order is not
 * flagged as tampered.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

async function verifyEntry(en: AuditEntry, agreementList: AgreementList): Promise<VerifyResultRow> {
  try {
    const result = await verifyMessage(en.jws, agreementList);
    const tampered = canonicalJson(result.message) !== canonicalJson(en.message);
    return { ok: true, jws_payload: result.message, tampered };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function detailBlock(en: AuditEntry, v: VerifyResultRow): string {
  const localCtx = en.local_context ? JSON.stringify(en.local_context, null, 2) : null;
  // Display the JWS-derived payload when verification succeeded; fall back
  // to the stored field when it didn't (so the operator can still inspect
  // the questionable bytes).
  const authoritative = v.jws_payload ?? en.message;
  const message = JSON.stringify(authoritative, null, 2);
  const tamperBlock = v.tampered
    ? `<div class="alert alert-error" style="margin-bottom:0.5rem;font-size:0.8125rem">
        ⚠ <strong>ファイル改ざん検知</strong>: <code>audit.jsonl</code> 上の <code>message</code>
        フィールドが JWS 由来の payload と一致しません。下記は JWS から復元した
        正本を表示しています。<br>
        <details style="margin-top:0.5rem"><summary>audit.jsonl 上の値（参考、検証されていない）</summary>
        <pre><code>${e(JSON.stringify(en.message, null, 2))}</code></pre></details>
      </div>`
    : "";
  return `<details>
    <summary>JWS / payload を表示</summary>
    ${tamperBlock}
    <h4 style="margin:0.75rem 0 0.25rem 0;font-size:0.8125rem">payload (JWS から復元)</h4>
    <pre><code>${e(message)}</code></pre>
    ${
      localCtx
        ? `<h4 style="margin:0.75rem 0 0.25rem 0;font-size:0.8125rem">local_context (Gateway 内部、protocol 上は出ない)</h4>
    <pre><code>${e(localCtx)}</code></pre>`
        : ""
    }
    <h4 style="margin:0.75rem 0 0.25rem 0;font-size:0.8125rem">JWS compact (raw)</h4>
    <pre style="word-break:break-all;white-space:pre-wrap"><code>${e(en.jws)}</code></pre>
  </details>`;
}

function verifyBadge(v: VerifyResultRow): string {
  if (!v.ok) {
    return `<span class="badge badge-error" title="${e(v.error ?? "verify failed")}">✗ 検証NG</span>`;
  }
  if (v.tampered) {
    return '<span class="badge badge-error" title="JWS 署名は有効だが、audit.jsonl 上の message フィールドが JWS payload と一致しません">⚠ 改ざん検知</span>';
  }
  return '<span class="badge badge-success" title="JWS 署名検証 OK">✓ 検証OK</span>';
}

export async function renderAuditPage(deps: AuditPageDeps, filters: AuditFilters): Promise<string> {
  const all = (await deps.audit.readAll()).slice().reverse();

  // Pre-group entries by request_id so we can resolve (home, host) for
  // transaction display IDs without re-scanning audit for each row. Built
  // before filtering because the request_id filter also matches the
  // display-form transaction number.
  const entriesByReq = new Map<string, AuditEntry[]>();
  for (const en of all) {
    const arr = entriesByReq.get(en.request_id) ?? [];
    arr.push(en);
    entriesByReq.set(en.request_id, arr);
  }
  const displayIdOf = (en: AuditEntry): string =>
    displayIdForWorkflow(
      en.request_id,
      deps.iss,
      undefined,
      entriesByReq.get(en.request_id) ?? [],
      deps.institutionCodes,
    );

  const filtered = applyFilters(all, filters, displayIdOf);
  const total = filtered.length;
  const page = Math.max(1, filters.page ?? 1);
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const start = (page - 1) * PAGE_SIZE;
  const slice = filtered.slice(start, start + PAGE_SIZE);

  const verifyResults = await Promise.all(slice.map((en) => verifyEntry(en, deps.agreementList)));

  const msgTypeOptions = ["", ...MSG_TYPE_OPTIONS]
    .map(
      (t) =>
        `<option value="${e(t)}"${
          filters.msg_type === t || (!filters.msg_type && t === "") ? " selected" : ""
        }>${e(t || "(すべて)")}</option>`,
    )
    .join("");

  const dirOptions = [
    { v: "", l: "(すべて)" },
    { v: "incoming", l: "incoming" },
    { v: "outgoing", l: "outgoing" },
  ]
    .map(
      (o) =>
        `<option value="${e(o.v)}"${
          (filters.direction ?? "") === o.v ? " selected" : ""
        }>${e(o.l)}</option>`,
    )
    .join("");

  const rows =
    slice.length === 0
      ? `<tr><td colspan="7" class="muted">該当エントリがありません</td></tr>`
      : slice
          .map((en, i) => {
            const tx = displayIdOf(en);
            return `<tr>
        <td class="mono">${e(formatJst(en.ts))}</td>
        <td><span class="badge badge-${en.direction}">${e(en.direction)}</span></td>
        <td><code>${e(en.msg_type)}</code></td>
        <td>${verifyBadge(verifyResults[i] ?? { ok: false, error: "no result" })}</td>
        <td class="mono truncate" title="${e(en.iss)}">${e(en.iss)}</td>
        <td>
          <a href="/ui/workflow/${e(en.request_id)}" class="mono" title="${e(en.request_id)}"><strong>${e(tx)}</strong></a>
          <div class="muted" style="font-size:0.6875rem;font-family:var(--mono,monospace)" title="${e(en.request_id)}">${e(en.request_id.slice(0, 12))}…</div>
        </td>
        <td>${detailBlock(en, verifyResults[i] ?? { ok: false, error: "no result" })}</td>
      </tr>`;
          })
          .join("");

  const prevHref = page > 1 ? buildQuery(filters, { page: page - 1 }) : null;
  const nextHref = page < totalPages ? buildQuery(filters, { page: page + 1 }) : null;

  const verifyOk = verifyResults.filter((v) => v.ok && !v.tampered).length;
  const verifyFail = verifyResults.filter((v) => !v.ok).length;
  const verifyTampered = verifyResults.filter((v) => v.ok && v.tampered).length;

  const content = `
    <h1>監査ログ</h1>
    <p class="muted">
      JSONL audit trail (${e(total)} 件中 ${e(slice.length)} 件表示)
      ${
        slice.length > 0
          ? ` ／ このページの JWS 検証: <span class="success">✓ ${e(verifyOk)}</span>${
              verifyTampered > 0
                ? ` <span class="error">⚠ 改ざん検知 ${e(verifyTampered)}</span>`
                : ""
            }${verifyFail > 0 ? ` <span class="error">✗ ${e(verifyFail)}</span>` : ""}`
          : ""
      }
    </p>

    <form method="GET" action="/ui/audit" class="card" style="margin-bottom:1rem">
      <div class="field-row">
        <div class="field">
          <label for="msg_type">msg_type</label>
          <select name="msg_type" id="msg_type">${msgTypeOptions}</select>
        </div>
        <div class="field">
          <label for="direction">方向</label>
          <select name="direction" id="direction">${dirOptions}</select>
        </div>
        <div class="field">
          <label for="request_id">トランザクション番号 / request_id (部分一致)</label>
          <input type="search" name="request_id" id="request_id" value="${e(
            filters.request_id ?? "",
          )}" placeholder="例: A-B-0a4d8f12 または 0a4d8f12">
        </div>
      </div>
      <div class="actions">
        <button type="submit">フィルタ適用</button>
        <a href="/ui/audit" class="button button-secondary">クリア</a>
      </div>
    </form>

    <table>
      <thead>
        <tr>
          <th>時刻 (JST)</th>
          <th>方向</th>
          <th>msg_type</th>
          <th>署名検証</th>
          <th>iss</th>
          <th>トランザクション番号 / request_id</th>
          <th style="width:9rem">詳細</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>

    <div class="pager">
      ${
        prevHref
          ? `<a href="/ui/audit${e(prevHref)}" class="button button-secondary">← 前のページ</a>`
          : "<button disabled>← 前のページ</button>"
      }
      <span class="muted">${e(page)} / ${e(totalPages)}</span>
      ${
        nextHref
          ? `<a href="/ui/audit${e(nextHref)}" class="button button-secondary">次のページ →</a>`
          : "<button disabled>次のページ →</button>"
      }
    </div>
  `;

  return layout(content, {
    title: "監査ログ",
    iss: deps.iss,
    displayName: findInstitutionName(deps.iss, deps.agreementList),
    active: "audit",
  });
}
