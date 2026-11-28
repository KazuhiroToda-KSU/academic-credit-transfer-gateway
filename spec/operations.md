# Operations Manual — Setting up and operating a Gateway at any institution

This document describes how **any higher education institution** sets up the Gateway of this repository on its own server and connects to partner institutions through trust lists.

`spec/architecture.md` is the map of the overall architecture. This document covers the procedures on site.

The examples use two fictional institutions. University A (`univ-a`, `https://univ-a.example`) is the home institution (where the student is enrolled, home), and University B (`univ-b`, `https://univ-b.example`) is the host institution (which offers the course, host).

## 0. Prerequisites

- A Linux / macOS server
- Node.js 22.23.5 or later in the 22 line (or 24.22.3 or later, or 26.13.1 or later), with Corepack enabled (`pnpm` is available through `corepack enable`). Earlier versions, and release lines that have reached end of support (such as the 23 line), are covered by the Node.js security release of 2026-11-11 and are not fixed. `.nvmrc` points to 22.23.5, and because of the settings in `.npmrc`, `pnpm install` fails on versions outside this range
- `git`, `curl`
- A public domain name (e.g. `univ-a.example`) and an HTTPS certificate (an existing web server is sufficient)
- The following items agreed in advance with each partner institution:
  - `iss` (the identifiers of your institution and the partner, typically `https://<domain>`)
  - `gateway_url` (the URLs at which your Gateway and the partner's Gateway can be reached)
  - `kid` naming convention (`gw-<year>-<seq>` recommended)

---

## 1. Initial Gateway setup

Each institution carries this out on its own server (your institution on your server, the partner institution on the partner's server, and so on).

### 1.1 Getting the repository and installing dependencies

```bash
git clone <repository-url>
cd <repository-directory>
pnpm install --frozen-lockfile
```

### 1.2 Bootstrapping the Gateway

Run `pnpm setup-gateway` to generate, in one step, your institution's key pair, TLS certificate, Gateway configuration and initial trust list (containing only your institution). It is **idempotent**: files that already exist are skipped.

```bash
pnpm setup-gateway \
  --slug <slug> \
  --iss <iss> \
  --name "<institution-name>" \
  --gateway-url <gateway-url> \
  [--port 8080] \
  [--messages-port 8443] \
  [--host 127.0.0.1] \
  [--config-dir config] \
  [--kid gw-2026-01]
```

For `--gateway-url`, specify the URL at which the Gateways of partner institutions can reach `/messages`. In a configuration that uses mTLS, `/messages` listens on the `--messages-port` listener (default 8443), so use a URL that reaches that listener. The SAN of the generated TLS certificate contains the host name of this URL.

**Example (University A)**:

```bash
pnpm setup-gateway \
  --slug univ-a \
  --iss https://univ-a.example \
  --name "University A" \
  --gateway-url https://gateway.univ-a.example:8443 \
  --port 8080 \
  --host 0.0.0.0
```

Files generated:

| Location | Contents | Under git |
|---|---|---|
| `keys/<slug>/private.jwk.json` | JWS private key (**must not leave the institution**) | gitignore |
| `keys/<slug>/public.jwk.json` | JWS public key (distributed to partner institutions) | gitignore (the public key itself does not need to be secret, but it is kept in the same place for management) |
| `keys/<slug>/tls.key` | TLS private key (not shared outside) | gitignore |
| `keys/<slug>/tls.crt` | TLS self-signed certificate (distributed to partner institutions) | gitignore |
| `config/<slug>.json` | Gateway configuration | gitignore |
| `config/trust-lists/<slug>.json` | Initial trust list (only your institution) | gitignore |

At the end, the script displays the **public key thumbprint** (RFC 7638 SHA-256). It is used later in step 1.4 to check the key with the partner institution.

The generated Gateway configuration holds only the minimum items needed to start. To use the institution-format CSV adapter (`pnpm pilot-csv`), add the partnership configuration, such as the course map (§1.5).

### 1.3 Starting the Gateway and checking connectivity

```bash
pnpm gateway config/<slug>.json
```

From another terminal (in mTLS mode, `--insecure` is used so that the self-signed cert is accepted):

```bash
curl --insecure https://127.0.0.1:8080/health
# → {"ok":true,"iss":"https://<your-iss>"}
```

Alternatively, **open `https://127.0.0.1:8080/` in a browser** → accept the self-signed cert warning → the dashboard appears, which confirms that the Gateway is running. **At this stage it cannot communicate with other institutions** (the trust list contains only your institution).

In mTLS mode, a listener for `/messages` also starts on `messages_port` (default 8443). Peer Gateways access that listener with mTLS (the operator's browser does not use it).

> The browser UI assumes binding to an intranet / VPN only. From the dashboard, CSV import / export and viewing of the audit trail / trust list are available in the GUI. `ui_enabled: false` disables it completely.

### 1.4 Distributing the public key (recommended: `.well-known` method)

There are two ways to give your public key to partner institutions. **For production operation, (A) is strongly recommended**.

#### (A) Serving `.well-known/jwks.json` over HTTPS (recommended)

Place the following on your institution's web server (the one that runs the existing `https://<domain>`):

```
https://<domain>/.well-known/jwks.json
```

The content is in JWKS format:

```json
{
  "keys": [
    { /* the contents of keys/<slug>/public.jwk.json as is */ }
  ]
}
```

Give partner institutions only the URL (by email, Slack, PR, or any other means). **The TLS certificate chain ensures authenticity, so a thumbprint check by phone is not needed**.

#### (B) Sending the public key file directly (simple, for PoC)

Send `keys/<slug>/public.jwk.json` to the partner institution, for example as an email attachment, and **check the thumbprint verbally over a separate channel (phone, in person, or chat on another channel)**.

Command to display your institution's thumbprint:

```bash
pnpm jwk-thumbprint keys/<slug>/public.jwk.json
# → iFsHuoYfQOoz7QODUja2XyPZrI9avegApmR2VxDJIn0
```

After the partner institution receives the same file, it runs the same command → if the strings match, there is no man-in-the-middle attack.

### 1.4b Exchanging TLS certificates (for mTLS)

When Gateway `/messages` is operated with **mTLS** (the paper §III-C, `spec/architecture.md §3.4`), the institutions also need to exchange **X.509 self-signed certs** with each other, in addition to the JWS public keys. Running `pnpm setup-gateway` generates `keys/<slug>/tls.{key,crt}` automatically.

```bash
# Send your institution's cert (public) to the partner
cat keys/<slug>/tls.crt

# Register the cert (PEM) received from the partner in the trust list
pnpm trust-list add config/trust-lists/<slug>.json \
  --iss <partner-iss> --name "<partner-name>" \
  --gateway-url <partner-mtls-url> \
  --jwks-path <partner-public.jwk.json> \
  --tls-cert-path <partner-tls.crt>
```

Cert distribution follows the same agreed operational route as JWKS distribution (via `.well-known/jwks.json`, or direct sending + a check over a separate channel). Note that **the JWS public key and the cert are operated as a pair** (if only one of them is updated, the mTLS handshake or message verification fails).

When TLS is used without mTLS (for example, when an nginx reverse proxy already terminates mTLS), do not put `tls_cert_pem` in the trust list, and also omit `tls_key_path` / `tls_cert_path` / `messages_port` from the Gateway config. The Gateway then starts in legacy single-listener HTTP mode.

### 1.5 Partnership configuration (when using the institution-format CSV adapter)

`pnpm pilot-csv` and the institution-format adapter in the UI read the following items of the Gateway configuration. Example values are in `examples/configs/univ-{a,b}.example.json`, and each item is described in `examples/course-maps/README.md` and `spec/sample-sis-format.md`.

| Key | Set on | Contents |
|---|---|---|
| `role` | both | `home` or `host`. Switches the UI display. It does not affect the checks on receipt |
| `course_map_path` | home | Course map. Each row has `course_key, course1, provider_iss, term, course_code, course_title, term_code` |
| `shared_id_domain` | home | The scope appended to the student number to form the common student ID (e.g. `univ-a.example`) |
| `shared_id_local_rule` | both | Rule for building the local part of the common student ID from the student number (e.g. `{"prefix": "u", "lowercase": true}`; `24K0001` becomes `u24k0001@univ-a.example`) |
| `offered_courses_path` | host | Offered-course list. Each row has `course1, term`. An enrollment for a course not in the list is rejected with 400 `course_not_offered` |
| `domain_normalization` | both | Mapping that aligns email address domains with the scope of the common student ID (e.g. `mail.univ-a.example` → `univ-a.example`) |
| `enabled_msg_types` | both | List of the message types accepted. If omitted, all types are accepted |
| `csv_output_encoding` | both | Character encoding of output CSV (`shift_jis` / `utf8` / `utf8_bom`, default `shift_jis`) |

To use `pnpm pilot-csv enroll` and `cancel` on the home side, `course_map_path` and `shared_id_domain` are required. These settings are read when the Gateway starts, so restart the Gateway after changing them.

---

## 1bis. Adding a third or further institution to the demo set

`examples/configs/` and `examples/trust-lists/` include files for two institutions, `univ-a` and `univ-b`. To add a third institution (e.g. University C, `univ-c`, `https://univ-c.example`) and try it on one machine, use the same commands as in §1–§2 with different ports.

1. Bootstrap the third institution. It runs on the same machine, so choose ports that do not overlap with those of the existing two institutions (UI 8080 / 8081, `/messages` 8443 / 8444).

   ```bash
   pnpm setup-gateway \
     --slug univ-c \
     --iss https://univ-c.example \
     --name "University C" \
     --gateway-url https://localhost:8445 \
     --port 8082 \
     --messages-port 8445
   ```

2. Add `univ-c` to the trust lists of the existing institutions (do the same for the `univ-b` trust list).

   ```bash
   pnpm trust-list add examples/trust-lists/univ-a.example.json \
     --iss https://univ-c.example \
     --name "University C" \
     --gateway-url https://localhost:8445 \
     --jwks-path keys/univ-c/public.jwk.json \
     --tls-cert-path keys/univ-c/tls.crt
   ```

3. Add the existing institutions to the `univ-c` trust list (do the same for `univ-b`; the `/messages` of `univ-b` is `https://localhost:8444`).

   ```bash
   pnpm trust-list add config/trust-lists/univ-c.json \
     --iss https://univ-a.example \
     --name "University A" \
     --gateway-url https://localhost:8443 \
     --jwks-path keys/univ-a/public.jwk.json \
     --tls-cert-path keys/univ-a/tls.crt
   ```

4. To use `univ-c` as a host institution, add `role`, `offered_courses_path`, `shared_id_local_rule`, `domain_normalization` and `csv_output_encoding` to `config/univ-c.json`, following `examples/configs/univ-b.example.json`. In the course map on the home side (`univ-a`), add rows whose `provider_iss` is `https://univ-c.example`. The recipient is determined per row by `provider_iss` in the course map.

5. Trust lists and configuration are read at startup, so restart all three Gateways.

   ```bash
   pnpm gateway examples/configs/univ-a.example.json
   pnpm gateway examples/configs/univ-b.example.json
   pnpm gateway config/univ-c.json
   ```

Notes:

- `pnpm regenerate-trust-lists-example` rewrites the bundled trust lists (`examples/trust-lists/univ-{a,b}.example.json`) with content for only the two institutions `univ-a` and `univ-b`. If you run it, redo step 2.
- The bundled `docker-compose.yml` starts two institutions, `univ-a` and `univ-b`. A compose setup for three or more institutions is not included.

---

## 2. Adding a partner institution to the trust list

Carry this out after receiving the public key (or the `.well-known` URL) from the partner. The operation edits `config/trust-lists/<slug>.json`, which is **your institution's sovereign file**, so it is done by the person responsible at the institution that operates the Gateway.

In a configuration that uses mTLS, also register the partner's TLS certificate with `--tls-cert-path`, whichever of the methods below you use (§1.4b).

### 2.1 When the partner publishes `.well-known/jwks.json` (recommended)

```bash
pnpm trust-list add config/trust-lists/<your-slug>.json \
  --iss <partner-iss> \
  --name "<partner-name>" \
  --gateway-url <partner-gateway-url> \
  --jwks-uri <partner-jwks-uri> \
  [--tls-cert-path <partner-tls.crt>]
```

**Example**: University A adds University B as a partner institution:

```bash
pnpm trust-list add config/trust-lists/univ-a.json \
  --iss https://univ-b.example \
  --name "University B" \
  --gateway-url https://gateway.univ-b.example:8443 \
  --jwks-uri https://univ-b.example/.well-known/jwks.json \
  --tls-cert-path /path/to/univ-b-tls.crt
```

### 2.2 When you receive a JWK file from the partner

Save the received `partner-public.jwk.json` locally first, then run:

```bash
pnpm trust-list add config/trust-lists/<your-slug>.json \
  --iss <partner-iss> \
  --name "<partner-name>" \
  --gateway-url <partner-gateway-url> \
  --jwks-path /path/to/partner-public.jwk.json \
  [--tls-cert-path <partner-tls.crt>]
```

The script displays the thumbprint. **Check visually that it matches the thumbprint you received from the partner over a separate channel**. If it does not match, a man-in-the-middle attack is possible → undo the added entry with `pnpm trust-list remove`, and contact the partner directly to find the cause.

### 2.3 Applying the change

After editing the trust list, **restart the Gateway**:

```bash
# Stop the running Gateway with Ctrl+C
pnpm gateway config/<your-slug>.json
```

Hot reload may be supported in the future, but the current implementation requires a restart.

### 2.4 Checking

Display the current trust list:

```bash
pnpm trust-list list config/trust-lists/<your-slug>.json
```

The `iss`, `gateway_url`, key information and thumbprint of each member are displayed. Check that the partner is included as expected.

As a simple connectivity test, send a single test enrollment row. If you have not yet set up the partnership configuration (§1.5), use the generic CSV (`spec/csv-formats.md` §3). Use test values only.

```bash
cat > /tmp/enrollment-test.csv <<'CSV'
相手機関,学生ID,姓,名,メールアドレス,学認subjectId,コースID,年度
https://univ-b.example,24K0001,試験,太郎,,u24k0001@univ-a.example,COURSE-101,2026
CSV

pnpm csv-import enrollment /tmp/enrollment-test.csv config/<your-slug>.json
```

The partner writes the received message to CSV with `pnpm csv-export enrollment <out.csv> config/<slug>.json`, or checks it in the audit trail in the UI. The full flow once the partnership configuration is in place (enrollment, cancellation, grades) can be checked with the sample scenario in `examples/csv/scenarios/sample-sis/RUNBOOK.md`.

### 2.5 Overwriting an existing member (key change, URL change)

Running `pnpm trust-list add` again with the same `iss` **replaces** the existing entry. The whole entry is replaced, so if you run it again without `--tls-cert-path`, the registered TLS certificate (`tls_cert_pem`) is removed from the entry. In a configuration that uses mTLS, specify `--tls-cert-path` each time you overwrite.

```bash
# Example: the partner introduced jwks_uri later, so switch to the URL
pnpm trust-list add config/trust-lists/<your-slug>.json \
  --iss https://univ-b.example \
  --name "University B" \
  --gateway-url https://gateway.univ-b.example:8443 \
  --jwks-uri https://univ-b.example/.well-known/jwks.json \
  --tls-cert-path /path/to/univ-b-tls.crt
# → "Replacing existing entry for https://univ-b.example"
```

---

## 3. Removing a partner institution from the trust list

The procedure for removing a specific institution from trust, for reasons such as the end of a partnership, detected misuse, or a registration mistake.

```bash
pnpm trust-list remove config/trust-lists/<your-slug>.json --iss <partner-iss>
```

**Example**:

```bash
pnpm trust-list remove config/trust-lists/univ-a.json \
  --iss https://univ-b.example
# → "✓ Removed https://univ-b.example from config/trust-lists/univ-a.json"
```

### 3.1 Behavior after removal

- A JWS with `iss=https://univ-b.example` that arrives after the removal is **rejected with an `unknown iss` error** (`POST /messages` returns 400)
- In a configuration that uses mTLS, the TLS certificate of the removed institution is no longer in the receiver's set of CAs, so connections from that institution fail at the TLS handshake
- Past messages already recorded in the audit trail **remain as they are** (it is an append-only log, so the history is not altered)
- Workflows in progress (state `ENROLLED` and so on) end as they stand in the audit trail. No new messages arrive

### 3.2 Applying the change

As with adding, the change takes effect when you **restart the Gateway**.

### 3.3 Emergency revocation of trust (suspected key compromise)

When the partner notifies you that its private key may have been compromised:

1. **Run `pnpm trust-list remove --iss <partner-iss>` immediately**
2. Restart the Gateway
3. If the JWKS cache is a concern, stop the Gateway process completely → start it again to clear the cache (the in-memory cache is cleared by the restart)
4. The partner generates a new key pair, and it is added again after a **thumbprint check over a separate channel with the new `kid`** (carry out step 2 with the new key)
5. Unprocessed messages signed with the old key are discarded, or their handling is decided in a separate discussion

With the `jwks_uri` method, once the partner removes the old key from `.well-known/jwks.json`, your Gateway stops trusting the old key automatically after the next TTL expiry (the cache TTL is 5 minutes). If immediate revocation is needed, remove the whole member from the trust list with the procedure above.

---

## 4. Rotating your institution's keys

Regular rotation (yearly) or emergency rotation after a compromise.

### 4.1 Generating a new key pair

`keys/<slug>/` holds both the JWS keys and the TLS key and certificate. `pnpm generate-keys` rewrites only the JWS keys (`private.jwk.json` / `public.jwk.json`), so do not move the directory. Back up a copy instead.

```bash
# First back up a copy of the existing keys/<slug>/
cp -r keys/<slug> keys/<slug>.bak-$(date +%Y%m%d)

# Regenerate with a new kid (overwrites the 2 JWS key files)
pnpm generate-keys <slug> gw-2027-01
```

To renew the TLS certificate as well, recreate `tls.key` / `tls.crt` with `pnpm generate-tls-cert <slug> --iss <iss> --hostname <gateway-hostname>`, give the new `tls.crt` to the partner institutions, and have each of them register it again in its trust list with `--tls-cert-path` (§1.4b, §2.5).

### 4.2 Distributing the public key

With the **`.well-known/jwks.json` method**:

- Instead of updating `keys/`, list **both the new and the old key** in the `keys` array of `.well-known/jwks.json` (overlap period)
- Later (once the partner institutions have likely refreshed their caches), remove the old key from `.well-known/jwks.json`
- **No trust list edits are needed on the partner side**

With the **direct sending method**:

- Send the new `keys/<slug>/public.jwk.json` to the partner institutions
- Each institution updates its own trust list with `pnpm trust-list add` (same `iss`, so the entry is replaced; see the note in §2.5)

### 4.3 Updating your Gateway configuration

If `private_key_path` in `config/<slug>.json` points to `keys/<slug>/private.jwk.json`, generating the new key is enough for the Gateway to sign with the new key (the same path is used). **Restart the Gateway to apply it**.

If it points to a different path, update `private_key_path` and then restart.

---

## 5. Troubleshooting

The response of `POST /messages` is JSON, and `error` holds one of the strings in the table below. For the order of the receiver checks, see `spec/state-management.md` §3.

| Symptom | Possible cause | Action |
|---|---|---|
| The sender gets a TLS connection error | The partner's `tls_cert_pem` is not in your trust list, your `tls.crt` is not in the partner's trust list, the Gateway has not been restarted after registration, or `gateway_url` does not point to the partner's `messages_port` | Check both trust lists with `pnpm trust-list list`, register the certificates following §1.4b, and restart |
| `POST /messages` returns 400 `unknown iss: …` | The sender's `iss` is not in your trust list | Check that the sender's `iss` string is exact, and add it with `pnpm trust-list add` |
| `POST /messages` returns 400 `signature verification failed …` or `no key for iss=…, kid=…` | The public key does not match (an update missed after key rotation, tampering, a `kid` mismatch) | Compare the key in your trust list with the key the partner publishes, using `pnpm jwk-thumbprint` |
| `POST /messages` returns 400 `aud_mismatch` | The recipient of the message (`aud`) does not match the `iss` of the institution that received it | Check `provider_iss` in the sender's course map, or the `相手機関` (partner institution) column of the generic CSV |
| `POST /messages` returns 400 `course_not_offered` | The course and year of the enrollment are not in the receiver's offered-course list | Compare the sender's course map (`course1`, `term`) with the receiver's offered-course list |
| `POST /messages` returns 400 `msg_type_disabled` | The message type is not in the receiver's `enabled_msg_types` | Align the message types used on both sides |
| `POST /messages` returns 400 `no_matching_outgoing` | There is no workflow in the receiver's audit trail that corresponds to the reply (`inquiry_response`, `grade_report`) or the cancellation | Check the history with `grep <request_id>` on the receiver's `audit.jsonl`. If the audit trail was deleted on one side only, see `spec/state-management.md` §7.3 and §7.4 |
| `POST /messages` returns 400 `invalid_state_transition` | The workflow state of the `request_id` and the type of the arriving message are inconsistent | Check the history with `grep <request_id>` on `audit.jsonl`. If the behavior is as designed, the partner sent the message in error |
| `POST /messages` returns 409 `duplicate_message` | The same `request_id` × `msg_type` has already been received | The receiver records only the first arrival. The message has already been received, so resending is not needed |
| `POST /messages` returns 409 `duplicate_enrollment` | An enrollment for the same student, course and year has already been received from the same sender and has not been cancelled | If it is a duplicate send, no action is needed. To register again, send a cancellation first |
| `pnpm gateway` fails at startup with an `agreement_list_path` read error | The path is wrong, or the JSON is broken | Validate with `pnpm trust-list list <path>`, and check `agreement_list_path` in the Gateway configuration |
| `pnpm pilot-csv enroll` prints `course_map_path と shared_id_domain の設定が必要です` (course_map_path and shared_id_domain must be set) | The partnership configuration on the home side is missing | Add the items in §1.5 to the Gateway configuration |
| `pnpm pilot-csv enroll` prints `course_key「…」がコース対応表にありません` (course_key "…" is not in the course map) | The `course_key` in the CSV is not in the course map | Add the row to the course map and restart the Gateway |
| `pnpm csv-import grade` prints `対応する受講登録が audit に見つかりません` (no corresponding enrollment found in the audit) | The sender has not received enrollment_confirmation, or `(相手機関, 学生ID, コースID, 年度)` does not match | Search the sender's audit trail with `grep enrollment_confirmation`, and check for notation differences in the student ID, course and year |

---

## 6. Checklist (when starting operation)

- [ ] Generated your institution's keys, TLS certificate, config and initial trust list with `pnpm setup-gateway`
- [ ] **Have not sent `keys/<slug>/private.jwk.json` or `keys/<slug>/tls.key` outside the institution at any point**
- [ ] Published the public key in `.well-known/jwks.json` (or sent it directly to the partner and checked the thumbprint)
- [ ] Received the partner institution's public key and checked the thumbprint over a separate channel
- [ ] When using mTLS, exchanged TLS certificates (`tls.crt`) with each other
- [ ] Added the partner to the trust list with `pnpm trust-list add` (with `--tls-cert-path` when using mTLS)
- [ ] Checked visually with `pnpm trust-list list` that the list contains two members, your institution and the partner
- [ ] Restarted the Gateway → confirmed with `curl /health` that it is running
- [ ] Sent a one-row test CSV with the partner institution and confirmed connectivity in both directions
- [ ] Confirmed that the expected entries are appended to `data/<slug>/audit.jsonl`
- [ ] Shared the key rotation and emergency revocation procedures within the team

---

## 7. Related documents

- `spec/architecture.md`: Design decisions and future work
- `spec/messages.md`: Message specifications
- `spec/invariants.md`: List of the receiver and sender checks
- `spec/state-management.md`: State management and preconditions
- `spec/csv-formats.md`: Column definitions of the generic CSV
- `spec/sample-sis-format.md`: CSV formats of the sample student information system handled by the institution-format adapters
- `examples/course-maps/README.md`: Examples of the course map and the offered-course list
- `examples/csv/scenarios/sample-sis/RUNBOOK.md`: Sample scenario
