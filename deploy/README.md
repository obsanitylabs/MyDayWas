# deploy/ — relayer deploy, verify, rollback, incident runbook (OBS-313 D3, OBS-794, OBS-1648)

**Owner:** CTO (+ SRE). **Gates:** provisioning/deployment below is **[gated]**
— none of it may execute before the OBS-237 external written sign-off and the
stage-6 CISO control sign-off (see `docs/PRODUCTION-DEPLOYMENT.md` §6), the
closed OBS-1640 security-verdict conditions (OBS-1648), and the CFO Vultr
re-quote. See `docs/PRODUCTION-DEPLOYMENT.md` §Deploy-freeze notice (OBS-511)
for the freeze that gates all app.mydaywas.com publish paths.
No mainnet. No secrets anywhere in this directory — values are injected from
the Paperclip secret store at deploy time.

**Provider (OBS-794, board direction 2026-11-05 / OBS-598):** Vultr Cloud
Compute + Block Storage + on-host Caddy TLS edge. This runbook replaces the
superseded Fly.io reference (`fly.toml`, `fly launch`, `fly secrets set`,
`fly certs add` — retired; OBS-598 records the board direction).
Deploy artifacts are re-based on main's relayer; the audited frozen pair
(`b4504c4` relayer source + `39c1e54` main integration) is re-verified and
the audited-surface delta classified for the Chief Auditor (OBS-1638
re-entry rule, OBS-1648 R9).

## Artifacts in this directory

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | Reference platform config (single relayer container + persistent local volume + on-host Caddy TLS edge). R1 client-IP pin, R8 container hardening + adapter mount. Placeholders only. |
| `Caddyfile` | TLS edge: managed Let's Encrypt cert for `relayer.mydaywas.com`, reverse-proxy to the relayer, trusted `x-forwarded-for` last hop + forced `X-Real-Client-IP` (R1), access logging OFF (R5). |
| `cloud-init.yml` | Instance bootstrap: Docker, Block Storage volume at `/data`, secrets EnvironmentFile path, R4 SSH/host-firewall/unattended-upgrades hardening, R3 Roles Anywhere credential refresher. |

Supporting artifacts elsewhere:
`relayer/Dockerfile` (image build; typecheck + vitest run inside the build),
`relayer/.env.production.example` (the full production env contract),
`.github/workflows/ci.yml` (CI: relayer typecheck+tests+image, diary, landing,
contracts compile check), `docs/PRODUCTION-DEPLOY-MODEL.md` (decision record),
`docs/PRODUCTION-IAM.md` (least-privilege policy + R3 credential binding),
`docs/PRODUCTION-CHECKLIST.md`
(binding checklist incl. rotation runbooks + incident `pause()` brake +
§6a host-compromise branch).

## Vultr shape (decided, OBS-794)

- **Instance:** 1 Cloud Compute VM (Regular Performance, 1 vCPU / 1 GB / 25 GB
  NVMe — placeholder plan `vc2-1c-1gb`; region placeholder `ewr`), single
  instance, single-writer topology.
- **Volume:** Block Storage 10 GB attached + mounted at `/data`
  (`RELAYER_DB_PATH=/data/mydaywas-relayer.db`) via `cloud-init.yml`.
- **TLS edge:** Caddy container on the same instance (managed Let's Encrypt,
  `x-forwarded-proto: https` enforced in-process via
  `RELAYER_REQUIRE_TLS=1`). No Vultr Load Balancer (would breach the quoted
  hosting line; adds nothing to a single-writer topology).
- **Client IP (R1/OBS-1648):** `RELAYER_CLIENT_IP_HEADER=""` is pinned in
  `docker-compose.yml` — rate shaping keys on the TRUSTED LAST hop of
  `x-forwarded-for`, which Caddy (no `trusted_proxies`) overwrites with the
  direct socket peer, so it is spoof-safe. The code default
  `fly-client-ip` is attacker-settable on Vultr and is REFUSED at boot by the
  production guard (`relayer/src/server.ts`): the durable profile refuses to
  start with the var unset or set to `fly-client-ip`. Caddy additionally
  forces `X-Real-Client-IP: {remote_host}` (verification path; not read while
  the pin is `""`).
- **Image:** built on-instance from the pinned git revision
  (`relayer/Dockerfile`; the build itself runs typecheck + full vitest).

## Env injection contract (no secrets in repo)

Every value reaches the running relayer through one of exactly three paths:

1. **Platform env (non-secret config):** `RELAYER_PORT`, `RELAYER_REQUIRE_TLS`,
   `RELAYER_RATE_PER_MIN`, `RELAYER_CLIENT_IP_HEADER` (**pinned `""`**,
   compose), `RELAYER_DB_PATH`, `RELAYER_SUBMITTER`,
   `RELAYER_CHAIN_ID`, `RELAYER_CHAIN_ADDRESS`, `RELAYER_EOA_ADDRESS`,
   `RELAYER_KMS_PROVIDER`, `RELAYER_KMS_BLINDER_KEY_ARN`,
   `RELAYER_KMS_SIGNER_KEY_ARN`, `RELAYER_KMS_*_VERSION`,
   `RELAYER_KMS_OPS_MODULE` (pinned to the mounted adapter path), 
   `RELAYER_ALLOWED_ORIGINS`, `RELAYER_BUILD_REVISION` — set in
   `deploy/docker-compose.yml` (`environment:`) + the runbook deploy step
   (`RELAYER_BUILD_REVISION` = git sha).

   `RELAYER_ALLOWED_ORIGINS` (OBS-549) is the browser CORS allow-list: a
   comma-separated list of **exact** origins permitted to POST to the relayer
   from a browser. The diary app posts `application/json`, which is not
   CORS-safelisted, so the browser sends an `OPTIONS` preflight first; the
   relayer answers it (204) only when the request `Origin` exactly matches an
   entry here. **Unset or empty = closed** (no origin is allowed). Never `*`,
   never a reflected `Origin`. Read once at server construction. The compose
   config sets it to the app origin of record,
   `https://app.mydaywas.com`; if that key is dropped the browser path is
   CLOSED and the diary's only network call fails.

   `RELAYER_CLIENT_IP_HEADER` (M1/OBS-760, R1/OBS-1648) names the header the
   relayer reads for the **client IP** used by rate shaping. On Vultr it is
   pinned to `""`: the deterministic **trusted last hop of
   `x-forwarded-for`** (Caddy overwrites XFF with the direct socket peer) —
   and falling back further, the socket address. The production boot guard
   refuses to start when the durable profile boots with this var **unset**
   (implicit-default drift) or set to **`fly-client-ip`** (Fly-only header;
   attacker-settable on any other edge, which would bypass per-IP flood
   protection).
2. **Instance secrets (secret values):** `RELAYER_ALERT_WEBHOOK`,
   `RELAYER_EOA_SECRET_KEY`, and **`RELAYER_PUBLISH_SECRET`** — written to
   the root-owned `EnvironmentFile=/etc/mydaywas-relayer/env` (mode 0600) at
   provision time from the Paperclip secret store, read by compose via
   `env_file:`. Never in the repo, never in the image, never on the compose
   command line. Fail-closed boot contract unchanged: the process refuses to
   start on an inconsistent env contract (OBS-300 custody guard).

   **`RELAYER_PUBLISH_SECRET` is mandatory in production** (H1/OBS-760): the
   shared secret the operator publish endpoint `POST /v1/publish` requires in
   the `x-relayer-auth` request header. The app ingest path `POST /v1/signals`
   does **not** use this header. The relayer compares the secret constant-time
   and returns `401` on a missing or invalid value. With the durable
   production profile (`RELAYER_DB_PATH` set) the relayer **refuses to start
   without it** (fail closed) — provision it through the secret store
   **before the first deploy**, not after a failed boot.
   `RELAYER_PUBLISH_AUTH_HEADER` is an **optional** override of the header
   name (default `x-relayer-auth`). Only the secret **name** appears in the
   repo — never a value. **Rotation:** set the new value in
   `/etc/mydaywas-relayer/env` and `docker compose up -d` (recreate);
   requests still carrying the old header get `401` until the calling
   operator is updated.
3. **Host image (deploy-time adapter):** `RELAYER_KMS_OPS_MODULE` — path to
   the KMS adapter module implementing `KmsKeyOperations {mac, sign, verify}`
   against the provider SDK (AWS KMS `GenerateMac`/`Sign`/`Verify` or
   equivalent). The adapter carries provider SDK config only; key material
   stays inside the provider and provider credentials reach the adapter via
   the R3 credential binding (`docs/PRODUCTION-IAM.md` §3), never committed
   to the repo. Provisioning: §"KMS ops adapter provisioning" below.

The app build gets `VITE_RELAYER_URL=https://relayer.mydaywas.com` at
**build** time (Netlify env) per `docs/PRODUCTION-DOMAIN-DECISION.md`.

## KMS credential binding (R3/OBS-1648) — how the adapter authenticates to AWS

Vultr has no AWS workload identity, so the binding is explicit:

- **Primary — AWS IAM Roles Anywhere (no long-lived AWS keys):** the host
  holds an X.509 instance certificate (private key 0600 in
  `/etc/mydaywas-relayer/roles-anywhere/`, provisioned by the runbook, never
  committed). `cloud-init.yml` installs `aws_signing_helper` + a systemd
  timer that every 15 minutes exchanges the certificate against the Roles
  Anywhere trust anchor for **short-lived credentials scoped to the
  least-privilege role** (policy = `docs/PRODUCTION-IAM.md` §1 exactly:
  `sign`/`mac-generate`/`mac-verify`/`GetPublicKey` on the two key objects,
  nothing else) and writes them to `/etc/mydaywas-relayer/aws-credentials`
  (0600, atomic replace). `docker-compose.yml` bind-mounts that file
  read-only; the ops adapter resolves it via `AWS_SHARED_CREDENTIALS_FILE`.
  Compromise blast radius: credentials expire within the session duration and
  are revocable by revoking the instance certificate — no static key to
  rotate.
- **Fallback — narrowly-scoped static IAM key in the 0600 EnvironmentFile:**
  if Roles Anywhere is not usable at provisioning, create one IAM user whose
  ONLY policy is the §1 statement, write `AWS_ACCESS_KEY_ID` /
  `AWS_SECRET_ACCESS_KEY` into `/etc/mydaywas-relayer/env` (mode 0600,
  Paperclip secret store as the source), and run the **rotation runbook**
  (`docs/PRODUCTION-CHECKLIST.md` §2): rotate ≤ every 90 days, on suspicion
  immediately, via secret-store update → env-file rewrite → container
  recreate, recording the change on the deploy record.

## KMS ops adapter provisioning (R8/OBS-1648)

The adapter module is **deploy-time configuration, never committed to the
repo** (no provider SDK ships in the image):

1. On the instance, from the Paperclip-approved adapter source, provision
   `/opt/relayer/kms-ops/`: the adapter module `kms-ops.mjs` +
   `npm install --prefix /opt/relayer/kms-ops <provider sdk>` so its imports
   resolve from `/opt/relayer/kms-ops/node_modules`.
2. `docker-compose.yml` bind-mounts `/opt/relayer/kms-ops:/opt/relayer/kms-ops:ro`
   and pins `RELAYER_KMS_OPS_MODULE=/opt/relayer/kms-ops/kms-ops.mjs`.
3. Record the adapter source revision on the deploy record (OBS-264
   evidence). Updating the adapter = update the host directory + recreate
   the container; the image itself is unchanged.

## Host hardening + patch SLA (R4/OBS-1648)

Applied by `deploy/cloud-init.yml`; verified in the deploy-config guard
suite:

- **SSH:** key-only; `PasswordAuthentication no`, `PermitRootLogin no`,
  no keyboard-interactive fallback.
- **Management surface:** SSH (22/tcp) allowed ONLY from the provision-time
  management CIDR (`MGMT_CIDR` in `/etc/mydaywas-relayer/provision.env`).
  Fail closed: the CIDR missing ⇒ 22 stays blocked (Vultr web console is the
  break-glass path). The host is never reachable on 22 from `0.0.0.0/0`.
- **Host firewall (ufw):** default-deny incoming; allow **80/tcp, 443/tcp,
  443/udp** only. Mirror the same shape as a Vultr Firewall Group at
  provisioning (defense in depth).
- **unattended-upgrades:** enabled, daily security updates
  (`/etc/apt/apt.conf.d/20auto-upgrades`).
- **Patch SLA** (owner: CTO/SRE, checked in the weekly ops review):
  - OS security patches: automatic (unattended-upgrades); kernel updates
    requiring reboot applied within **7 days** (single-writer host: roll the
    reboot into a low-traffic window; the durable store survives restarts).
  - Docker engine + Compose plugin: security releases within **7 days**.
  - Caddy: security releases within **7 days** (`docker compose pull caddy &&
    docker compose up -d caddy`).
  - `node:24-slim` base image + relayer dependencies: rebuild + redeploy the
    image within **7 days** of a HIGH/critical fix affecting the base image
    or runtime dependencies (`docker compose build relayer` re-runs the
    typecheck+test gate; the runbook deploy step pins the new
    `RELAYER_IMAGE_TAG`).
  - Every patch action is recorded on the deploy record (OBS-264 evidence).

## Deploy [gated]

1. **Pre-flight gates:** OBS-237 written sign-off recorded; CISO stage-6
   sign-off recorded; OBS-1640 verdict conditions closed (OBS-1648); CFO
   Vultr re-quote recorded; IAM policy applied per `docs/PRODUCTION-IAM.md`
   (R3 binding in place: Roles Anywhere trust anchor + role, or the scoped
   static key); KMS key objects provisioned (blinder + signer, versioned
   keyIds); `RELAYER_KMS_OPS_MODULE` adapter provisioned per § above; R4
   hardening verified on the instance (sshd config effective, ufw active,
   unattended-upgrades active); secrets written to
   `/etc/mydaywas-relayer/env` from the Paperclip secret store —
   **including the mandatory `RELAYER_PUBLISH_SECRET`** (fail-closed boot).
2. **Build image** from `relayer/Dockerfile` (the build runs
   `npm run typecheck && npm test` inside — a red suite produces no image).
3. **Deploy** one instance (single-writer topology) with the Block Storage
   volume mounted at `/data` (`RELAYER_DB_PATH=/data/mydaywas-relayer.db`).
   Keep `RELAYER_SUBMITTER=dry-run` — the real-submitter cutover is
   CISO-gated (OBS-166) and additionally requires the OBS-237 sign-off.
4. **R2/OBS-1648 pre-traffic KMS smoke:** on `kms` custody the process runs
   a `mac` + `sign` + `verify` round-trip through the ops adapter BEFORE the
   listener opens (`runKmsSmoke`, `relayer/src/keycustody.ts`) and **exits
   non-zero on any mismatch** — no production traffic until it passes.
   Verify: `docker compose logs relayer | grep "KMS smoke ok"`. The
   container restart-looping on smoke failure is the fail-closed signal.
5. **Verify** (below).
6. **Record** the deployed revision (`RELAYER_BUILD_REVISION`),
   instance/volume ids, and keyIds on the deploy record (OBS-264 evidence).

### Reference commands (placeholders — plan ids/regions set at provisioning)

```bash
# Instance + volume (provisioning is OBS-468, gated on OBS-237 + CFO re-quote):
vultr-cli instance create --label mydaywas-relayer --plan vc2-1c-1gb \
  --region ewr --os "Ubuntu 24.04 LTS x64" \
  --user-data "$(base64 -w0 deploy/cloud-init.yml)"
vultr-cli block-storage create --label mydaywas-relayer-data --size-gb 10 \
  --region ewr --type nvme
vultr-cli block-storage attach <volume-id> --instance-id <instance-id>
# On the instance (after cloud-init + a reboot so the volume attaches):
#   - verify R4 hardening: `sudo sshd -T | grep -E 'passwordauth|permitrootlogin'`,
#     `sudo ufw status`, `systemctl is-active unattended-upgrades`
#   - provision /etc/mydaywas-relayer/{env,provision.env} (0600) from the
#     Paperclip secret store (MGMT_CIDR + secret values; names only here)
#   - provision /opt/relayer/kms-ops (adapter) + roles-anywhere certificate
git fetch --tags && git checkout <pinned-revision>
RELAYER_BUILD_REVISION=<pinned-revision> RELAYER_IMAGE_TAG=<pinned-revision> \
  docker compose --file deploy/docker-compose.yml build relayer
docker compose --file deploy/docker-compose.yml up -d
docker compose --file deploy/docker-compose.yml logs relayer | grep "KMS smoke ok"
# DNS (with the registrar, at LB/edge provisioning — OBS-264 steps 2–3):
#   A record relayer.mydaywas.com -> <instance-ip> in the **Netlify DNS**
#   zone `mydaywas.com` (zone id `6ad5a320…`, managed `netlify-obsanity-token`
#   secret) — NOT at the registrar. Caddy answers ACME HTTP-01 on port 80.
```

## Verify (after every deploy)

```bash
curl -fsS https://relayer.mydaywas.com/healthz | jq .
# expect: ok=true; custody.provider set; blinderKeyId/signerKeyId present and
# versioned (<provider>/<purpose>/v<n>#<fp>); submitter=dry-run… (until the
# gated cutover); db.backend=sqlite, db.reachable=true; buildRevision=sha.
# Plain local HTTP probe also returns 200 (healthz is TLS-exempt by design).
curl -fsS -X POST https://relayer.mydaywas.com/v1/publish \
  -H 'content-type: application/json' \
  -H "x-relayer-auth: $RELAYER_PUBLISH_SECRET" \
  -d '{"dayId":<yesterday>}' | jq .
# expect: signed reconciliation artifact; dry-run submitter name; and NO
# reconciliation_mismatch alert on the ops sink.
# The operator publish endpoint requires the x-relayer-auth header carrying
# RELAYER_PUBLISH_SECRET; a missing or stale value returns 401. The app ingest
# path POST /v1/signals does NOT use this header.
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://relayer.mydaywas.com/v1/publish \
  -H 'content-type: application/json' -d '{"dayId":<yesterday>}'
# expect: 401 (fail closed without the operator secret).
```

Browser CORS preflight (OBS-549/OBS-628) — the deployed config must actually
answer the diary's origin; a 204 without `access-control-allow-origin` means
the allow-list is empty and the beta ships with the POST blocked:

```bash
curl -sS -o /dev/null -D - -X OPTIONS https://relayer.mydaywas.com/v1/signals \
  -H 'Origin: https://app.mydaywas.com' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type'
# expect: 204; access-control-allow-origin: https://app.mydaywas.com;
# vary: Origin; access-control-allow-methods contains POST; max-age 600.
curl -sS -o /dev/null -D - -X OPTIONS https://relayer.mydaywas.com/v1/signals \
  -H 'Origin: https://not-allowed.example.com'
# expect: 204 but NO access-control-allow-origin (disallowed origin is blocked).
```

Alert-sink check: trigger a harmless alert reason (e.g. a malformed submission
`400`) on staging first and confirm `{reason, raisedDay, detail}` arrives at
the ops webhook. The sink carries **nine** reason codes (a superset of the
required seven), including the new `publication_missing` reason. The CISO
OBS-235 condition: **the reconciliation-vs-`BatchRecorded` monitor must be
live before any production traffic** — verify the monitor fires (test on
staging) before opening traffic.

## Rollback

- **App:** Netlify instant rollback to the previous immutable deploy
  (static bundle); DNS/edge unchanged.
- **Relayer:** redeploy the previous image tag (`docker compose up -d` with
  the prior `RELAYER_IMAGE_TAG`); the durable SQLite store
  (dayId → blinded tokens + counts only) survives on the Block Storage
  volume.
- **Contract:** non-upgradeable — rollback is the `pause()` brake
  (`docs/PRODUCTION-CHECKLIST.md` §6): `onlyOwner` `pause()`, verify
  `paused == true`, rotate affected custody keys, preserve alert log + store +
  reconciliation artifacts for the Chief Auditor, resume only after CISO +
  Chief Auditor sign-off.
- **Volume:** snapshots/restores are the storage-layer primitive — restore a
  pre-incident snapshot only with the Chief Auditor informed (the store is
  replay-prevention state; see `docs/PRODUCTION-DEPLOY-MODEL.md` §backup).

## Incident

Follow `docs/PRODUCTION-CHECKLIST.md` §6 — and for a compromised or
suspected-compromised HOST, §6a (isolate the host, snapshot/hold the volume,
rebuild from `cloud-init.yml`, rotate host-resident secrets, inform the Chief
Auditor). Brake first: `pause()`; rotate; preserve; notify CISO + Chief
Auditor; resume only on sign-off. Page ops via the alert sink. Do not paste
payloads or key material into tickets — reason codes + day resolution only.
