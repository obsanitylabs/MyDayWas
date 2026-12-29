# MyDayWas v1 — production deployment decision record + runbook (OBS-264)

**Stage:** 7/9 of the OBS-257 delivery checklist. **Owner:** CTO, with SRE.
**Status:** decisions recorded 2026-10-31. **All provisioning/deployment steps
below are [gated] and MUST NOT execute before the OBS-237 external written
sign-off lands** (see Gates). No mainnet deployment without its own written
approval.

## 1. Decisions (recorded)

### 1.1 Relayer deployment model: **container/VM** (CFO option 2)

Chosen over serverless (option 1) and managed automation (option 3):

- **Durable SQLite store requires a persistent local volume.** The CISO F3
  re-verification (OBS-234) pinned `RELAYER_DB_PATH` to a single-writer,
  local-disk WAL topology. Serverless functions have ephemeral filesystems —
  incompatible without a redesign the audit did not review.
- **Stable KMS-backed blinder across restarts** is a CISO precondition
  (`docs/PRODUCTION-CHECKLIST.md` §1); a long-lived container holds warm KMS
  sessions and the day-over-day custody-usage/Sybil baselines
  (`CustodyUsageMonitor`, `SybilEarlyWarning`) in ways per-request cold starts
  would not.
- **Fixed cost** ($3.86/mo quoted for the relayer host, inside the
  board-approved lean envelope — $9.44/mo planned, $25.00/mo cap; approvals
  `063d6679` + `a04b7903`, OBS-357 `lean-envelope` rev 1) with margin; managed relayer
  (Gelato/Chainlink) forfeits control of the submitter + signed reconciliation
  artifact path that OBS-237 is auditing.

Target shape (OBS-794, board direction OBS-598): 1 Vultr Cloud Compute VM +
Block Storage persistent volume, with the TLS edge on-host (Caddy container)
honoring `x-forwarded-proto` (`RELAYER_REQUIRE_TLS=1` enforced in-process).
Reference config of record: `deploy/docker-compose.yml` (+ `deploy/Caddyfile`,
`deploy/cloud-init.yml`). Provisioning additionally waits on the CFO Vultr
re-quote and the closed OBS-1640 verdict conditions (OBS-1648).

### 1.2 Custody: **Cloud KMS** (not dedicated HSM) for the beta

Cloud KMS (quoted **$4.01/mo** for the two customer-managed keys —
board-approved lean envelope, approvals `063d6679` + `a04b7903`) meets the
CISO checklist; dedicated HSM (~$2,100–2,300/mo) is a **named exclusion** of
the envelope and needs a fresh board decision. Two key objects per `docs/PRODUCTION-CHECKLIST.md` §1:
`<provider>/blinder/vN#…` and `<provider>/signer/vN#…`, least-privilege IAM
(`sign`/`mac-generate` on exactly those two objects).

### 1.3 Chain: **staging stays Sepolia; production chain choice is L2-by-default,
subject to its own written approval.** No mainnet deployment is authorized by
this document. `AggregateSentimentSignals` production deploy waits for OBS-237
sign-off + the explicit written mainnet approval required by the constraints.

### 1.4 Domain: **`app.mydaywas.com`** (app, carry-over OBS-77 — the landing-page
CTA already points there) + **`relayer.mydaywas.com`** (relayer, behind the
TLS LB). Static app hosting stays Netlify (already in production use —
OBS-125/163) with the custom domain attached once DNS resolves.

### 1.5 LM Studio key (M6 D2, from OBS-227): **done** — the key is stored as a
Paperclip managed secret (`lmstudio116-api-key`, env delivery, secret-store
ref fe66…c328); no plaintext copy is required in any repo/config path. Rotation
continues per the secret-store versioning.

## 2. Production environment (template only — no secrets in repo)

See `relayer/.env.production.example`. Values are injected at provision time
from the Paperclip secret store / provider secret manager, never committed.

| Var | Prod value shape | Source |
| --- | --- | --- |
| `RELAYER_PORT` | 8081 (behind LB) | config |
| `RELAYER_REQUIRE_TLS` | `1` | checklist §3 |
| `RELAYER_RATE_PER_MIN` | `60` | checklist §4 runbook default |
| `RELAYER_ALLOWED_ORIGINS` | `https://app.mydaywas.com` (exact app origin; comma-separated list; unset/empty = closed) | config (`deploy/docker-compose.yml`) |
| `RELAYER_CLIENT_IP_HEADER` | **`""` pinned on Vultr (R1/OBS-1648)** — deterministic trusted-last-hop of `x-forwarded-for` (the on-host Caddy edge overwrites XFF with the direct socket peer); the production boot guard REFUSES unset or `fly-client-ip` (attacker-settable off-Fly) | config (`deploy/docker-compose.yml`) |
| `RELAYER_ALERT_WEBHOOK` | ops SNS/PagerDuty ingress URL | secret store |
| `RELAYER_PUBLISH_SECRET` | **mandatory** in the production profile — shared secret for the `x-relayer-auth` header on `POST /v1/publish` (fail-closed boot without it) | secret store |
| `RELAYER_DB_PATH` | local persistent volume path | checklist §2 |
| `RELAYER_CUSTODY` | `kms` (+ `RELAYER_KMS_*` per `docs/PRODUCTION-IAM.md`) | config + secret store |
| `RELAYER_SUBMITTER` | `dry-run` (default; real cutover CISO-gated) | config |
| `RELAYER_CHAIN_RPC` / `RELAYER_CHAIN_ID` / `RELAYER_CHAIN_ADDRESS` | production L2 RPC + expected chain id + address | config (§1.3) |
| `RELAYER_BUILD_REVISION` | git sha | CI/deploy |
| `VITE_RELAYER_URL` (app build) | `https://relayer.mydaywas.com` | §1.4 |
| `VITE_COLLECT_URL` (app build) | `https://mydaywas.com/api/collect` (cross-origin to the OBS-125 collector on the landing site; the CSP `connect-src` allow-list carries `https://mydaywas.com`) | §1.4/§9 |

### 2.1 Operator publish auth and client-IP header (M1/H1, OBS-760)

- **`RELAYER_PUBLISH_SECRET`** — the shared secret the operator publish endpoint
  `POST /v1/publish` requires in the **`x-relayer-auth`** request header. The
  app ingest path `POST /v1/signals` does **not** use this header. The relayer
  compares the value constant-time and returns `401` on a missing or invalid
  header. **It is mandatory in the production profile:** with the durable
  profile (`RELAYER_DB_PATH` set) the relayer **refuses to start** without it
  (`refusing to start: production profile … requires RELAYER_PUBLISH_SECRET`).
  Provision it through the platform secret store — **not** a file, **not** a
  committed value; only the secret **name** appears in the repo.
  `RELAYER_PUBLISH_AUTH_HEADER` optionally overrides the header name (default
  `x-relayer-auth`). **Rotation:** set the new secret in the platform secret
  store and restart the machine; in-flight requests still carrying the old
  header get `401` until the calling operator is updated.
- **`RELAYER_CLIENT_IP_HEADER`** — the header the relayer reads for
  the client IP used by rate shaping. **On Vultr it is PINNED to `""`**
  (R1/OBS-1648): rate shaping keys on the **trusted last hop** of
  `x-forwarded-for` — the value the on-host Caddy edge overwrites with the
  direct socket peer — and the client cannot spoof it; falling back further,
  the socket address. The production profile **refuses to start** with the
  var unset or set to `fly-client-ip` (the old Fly-edge default is
  attacker-settable on Vultr, where nothing sets it — Caddy would pass an
  attacker-supplied value through and per-IP flood protection would be
  bypassable).

Full contract + injection paths: `relayer/.env.production.example` and
`deploy/README.md`. Decision records: `docs/PRODUCTION-DEPLOY-MODEL.md`,
`docs/PRODUCTION-DOMAIN-DECISION.md`; IAM policy:
`docs/PRODUCTION-IAM.md`.

## 3. Runbook (deployment)

All commands [gated] per §6; placeholders (plan `vc2-1c-1gb`, region `ewr`,
labels) come from `deploy/README.md` and are substituted at provisioning.
The ordered sequence of record is `deploy/README.md` → Deploy [gated]
(Vultr runbook); the same steps, condensed:

1. **Pre-flight gates:** OBS-237 written sign-off recorded; OBS-228 M6
   complete; CISO control sign-off (stage 6) complete; OBS-1640 verdict
   conditions closed (OBS-1648: R1–R9 landed + verified); CFO Vultr re-quote
   recorded. Abort if any missing.
2. **Provision (Vultr):** create the Cloud Compute instance with
   `deploy/cloud-init.yml` as user-data (`vultr-cli instance create …`) and
   the Block Storage volume attached (`vultr-cli block-storage create/attach`,
   mounted at `/data` by cloud-init) — inside the envelope; the CFO re-quote
   is a gate. Apply the IAM/R3 credential binding (Roles Anywhere trust
   anchor + role, or the scoped static key per `docs/PRODUCTION-IAM.md` §3a);
   attach the KMS key objects (§1.2); write `/etc/mydaywas-relayer/env`
   (0600) from the secret store — **including the mandatory
   `RELAYER_PUBLISH_SECRET`** (the production profile refuses to start
   without it) — and `provision.env` (MGMT_CIDR + RA ARNs). Verify the R4
   host hardening took effect (sshd key-only, ufw 80/443 + restricted SSH,
   unattended-upgrades) before proceeding.
3. **KMS ops adapter [before first deploy]:** provision `/opt/relayer/kms-ops`
   (adapter module + node_modules) on the host per
   `deploy/README.md` §"KMS ops adapter provisioning" (R8; compose mounts it
   read-only and pins `RELAYER_KMS_OPS_MODULE`).
4. **Build + deploy the relayer on the instance:** check out the pinned
   revision, `docker compose --file deploy/docker-compose.yml build relayer`
   (the build runs `npm run typecheck && npm test` inside — a red suite
   produces no image), then `up -d`.
   **R2/OBS-1648:** on `kms` custody the process runs the mac + sign +
   verify KMS smoke through the ops adapter BEFORE the listener opens and
   exits non-zero on mismatch — no production traffic until
   `docker compose logs relayer` shows `KMS smoke ok`.
   Then `GET /healthz` returns 200 over TLS via the Caddy edge with
   the readiness body (`docs/PRODUCTION-DEPLOYMENT.md` → OBS-313 D2):
   `ok`, `service`, `buildRevision`, `uptimeSec`, `submitter` (dry-run/real),
   `custody` (provider + versioned `blinderKeyId`/`signerKeyId`), `db`
   (backend + reachable); internal probe on plain HTTP also 200 (healthz is
   TLS-exempt by design). No secrets or payload data in the body.
5. **DNS record [Netlify DNS, not the registrar]:** create
   `relayer.mydaywas.com` as an **A record → the instance IPv4** in the
   **Netlify DNS** zone `mydaywas.com` (zone id `6ad5a320…`) with the managed
   `netlify-obsanity-token` secret. Wait for resolution; Caddy provisions the
   Let's Encrypt certificate (HTTP-01 on port 80) and serves TLS on 443.
   Verify `https://relayer.mydaywas.com/healthz` returns **200 over TLS**
   before any traffic (`docs/PRODUCTION-DOMAIN-DECISION.md`).
6. **Deploy contract** to the approved production chain via
   `contracts/deploy.mjs` (Sepolia-gated key path today; production chain per
   §1.3 written approval). Record address + tx + block in
   `docs/CONTRACT-ADDRESSES.md`.
7. **Verify on-chain address matches repo source:** recompile with
   `contracts/compile.mjs` (solc 0.8.24, optimizer 200, cancun) and diff the
   runtime bytecode at the deployed address against the compiled artifact —
   the same procedure used for the 2026-10-31 staging redeploy (first-divergence
   check). Selector `recordBatch` == `0x0f4d576c`.
8. **Wire the app:** set `VITE_RELAYER_URL=https://relayer.mydaywas.com` and
   `VITE_COLLECT_URL=https://mydaywas.com/api/collect` in the diary production
   build (both are Netlify build-environment variables on the `mydaywas-app`
   site — the same mechanism, not a committed value); attach
   `app.mydaywas.com` to Netlify; confirm the landing CTA resolves. App URL
   must return 200 over TLS. **`VITE_COLLECT_URL` unset ⇒ the mdw analytics
   emitter is dormant** (no endpoint ⇒ no event; the D7/D13 pre-launch guard),
   and the collector accepts the app origin `https://app.mydaywas.com` as its
   only CORS origin — an absent/other origin gets no `Access-Control-Allow-Origin`.
9. **Monitoring:** uptime probe on `GET /healthz`; alert sink
    (`RELAYER_ALERT_WEBHOOK`) wired for all alert reasons — the sink now
    carries **nine** reason codes (a superset of the required seven),
    including the new `publication_missing` reason (checklist §5);
    reconciliation-vs-`BatchRecorded` monitor live **before traffic** (CISO
    OBS-235 condition).

## 4. Rollback path

- **App:** Netlify instant rollback to the previous immutable deploy of the
  static bundle; DNS/LB unchanged.
- **Relayer:** redeploy previous container image; the durable SQLite store
  (dayId → counts only) survives on the persistent volume.
- **Contract:** `AggregateSentimentSignals` is non-upgradeable — rollback is
  the `pause()` brake (`docs/PRODUCTION-CHECKLIST.md` §6): `onlyOwner` call,
  verify `paused == true`, rotate affected custody keys, preserve alert log +
  store + reconciliation artifacts for the Chief Auditor, resume only after
  CISO + Chief Auditor sign-off.
- **Rehearsal [gated]:** run the pause/unpause drill on Sepolia staging
  against `0xEdeAC98…5f35C` before production cutover; record tx hashes +
  timings as the rehearsal artifact on OBS-264.

## 5. Vendor quotes — recorded (OBS-357 `lean-envelope` rev 1)

> **2026-12 status (OBS-794/OBS-1648):** the provider was migrated to Vultr
> (board direction OBS-598). The Fly.io relayer-hosting line below is
> SUPERSEDED — the **Vultr re-quote is pending and is a provisioning gate**
> (CFO-routed; OBS-1648). The other quoted lines are unchanged. The envelope
> stays a ceiling, not a purchase.

The five production lines are **already quoted** (vendor + list price, board
approvals `063d6679` + `a04b7903`, envelope **$9.44/mo planned / $25.00/mo
cap**):

| Line | Vendor | Quoted |
| --- | --- | --- |
| Relayer hosting (1 container/VM + persistent volume) | ~~Fly.io~~ → Vultr (re-quote pending, CFO gate OBS-1648) | superseded |
| KMS (2 customer-managed keys: HMAC blinder + P-256 signer) | AWS | $4.01/mo |
| Chain RPC (PAYG, inside the 30M CU free allowance) | Alchemy | $0.00/mo |
| Monitoring/alerting (free tier + Slack incoming webhook) | Better Stack | $0.00/mo |
| Inference (local LM Studio on shared internal hardware) | internal | $0.00/mo |
| **Subtotal** | | **$7.87/mo** |
| **Planned (subtotal + 20% contingency) / cap** | | **$9.44/mo / $25.00/mo** |

**Named exclusions — each requires a fresh board decision before any spend:**
dedicated HSM (~$2,100–2,400/mo), L1 chain (+$150–750/mo), live curated partner
network (+$1,000–2,500/mo), Better Stack paid Responder seat (+$34/mo), any
external inference API, and anything outside the five quoted lines above (L2
gas, app hosting, domain/email, support/ops, audits, legal, taxes, salaries,
marketing). The envelope is a **ceiling, not a purchase** — no procurement, no
vendor commitment until a signed quote is in place.

## 6. Gates (hard)

- **No production traffic before the OBS-237 external written sign-off.**
- No mainnet deployment without its own written approval.
- Chain submitter stays dry-run until the Chief Auditor review of the
  real-submitter cutover.
- No secrets in issues, comments, documents, or code — managed secret
  bindings only.

## Deploy-freeze notice (OBS-511)

**Freeze:** No deploy of the diary app to `app.mydaywas.com` is permitted
until the following sign-offs land:
1. **OBS-237** — external written sign-off (launch-readiness, OBS-227 §2.4)
2. **OBS-301** — stage-6 CISO control sign-off

**Superseding coordinated change:** The CSP allow-list (connect-src
'self' + the production relayer origin) and the relayer DNS/LB must be
published as a single coordinated change after both sign-offs land. The
widened CSP (`connect-src 'self' https://relayer.mydaywas.com`) that
shipped on commit `b511b66` must not be published to `app.mydaywas.com`.

**Scope:** This freeze applies to all publish paths to `app.mydaywas.com`:
- Netlify site `mydaywas-app` (branch-linked deploy / build hooks /
  continuous deploy settings / deploy API token or webhook)
- CI workflow (any Netlify deploy step — currently none; app was deployed
  by hand from a digest build)
- Local/scripted deploy paths (`deploy/README.md`, `docs/PRODUCTION-DEPLOYMENT.md`,
  and the Netlify CLI config in the workspace)
- **The landing site and the `m4/signals-v1` → `main` merge path** — the
  second half of the funnel, and the same hazard class. The apex landing
  site (`mydaywas`, builds `main` → landing `dist`) currently serves the
  `main` bundle `index-K5EuV2sz.js`, whose CTA is the resolving staging
  URL `https://obsanitylabs.github.io/MyDayWas/recovered/`. On
  `m4/signals-v1`, `src/config.js` has `APP_URL = 'https://app.mydaywas.com/'`
  (PM-verified: `main` → staging URL, `m4/signals-v1` → `https://app.mydaywas.com/`;
  `origin/main` is a direct ancestor of `origin/m4/signals-v1`). A merge of
  `m4/signals-v1` → `main` followed by a landing deploy flips the public
  CTA onto `app.mydaywas.com` — whose signals path is currently dead. The
  freeze must cover it, with the OBS-227 go/no-go as the gate for the CTA
  switch.

**Deploy id:** The currently published deploy id is `6ae6223747930d130d68763f`
(branch `m4/signals-v1`, deployed with the inert baseline
`connect-src 'self'`). The widened CSP deploy `6ae6201d1d56cce297fe0ece` was
rolled back and is not live.

**Commit status:** The freeze notice is committed and pushed to `origin/m4/signals-v1`
(tip `22835cf`; any later sha pushed with the same tip). The notice is live in
`docs/PRODUCTION-DEPLOYMENT.md` section "Deploy-freeze notice (OBS-511)" and
referenced from `deploy/README.md`.

**Status:** Freeze in effect and verified; live app confirmed inert
(`connect-src 'self'`); relayer host absent (NXDOMAIN) by design; the widened
CSP and the relayer DNS/LB land as one coordinated change after OBS-237 +
OBS-301 sign-offs, with the OBS-227 go/no-go gating the landing CTA switch.