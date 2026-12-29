# deploy/ — relayer deploy, verify, rollback, incident runbook (OBS-313 D3, OBS-794)

**Owner:** CTO (+ SRE). **Gates:** provisioning/deployment below is **[gated]**
— none of it may execute before the OBS-237 external written sign-off and the
stage-6 CISO control sign-off (see `docs/PRODUCTION-DEPLOYMENT.md` §6), nor
before the OBS-1640 CISO verdict's required controls (OBS-1646 F1–F9) landed:
F1–F4 before **provisioning**, F5–F9 + the OBS-237 round-trip smoke before
**production traffic**.
See `docs/PRODUCTION-DEPLOYMENT.md` §Deploy-freeze notice (OBS-511) for the
freeze that gates all app.mydaywas.com publish paths.
No mainnet. No secrets anywhere in this directory — values are injected from
the Paperclip secret store at deploy time.

**Provider (OBS-794, board direction 2026-11-05 / OBS-598):** Vultr Cloud
Compute + Block Storage + on-host Caddy TLS edge. This runbook replaces the
superseded Fly.io reference (`fly.toml`, `fly launch`, `fly secrets set`,
`fly certs add` — retired; OBS-598 records the board direction).

## Artifacts in this directory

| File | Purpose |
| --- | --- |
| `docker-compose.yml` | Reference platform config for the chosen model (single container instance + persistent local volume + on-host Caddy TLS edge). Placeholders only. |
| `Caddyfile` | TLS edge: managed Let's Encrypt cert for `relayer.mydaywas.com`, reverse-proxy to the relayer, trusted `x-forwarded-for` last hop. |
| `cloud-init.yml` | Instance bootstrap: Docker, Block Storage volume formatted + mounted at `/data`, secrets EnvironmentFile path, systemd env drop-in. |

Supporting artifacts elsewhere:
`relayer/Dockerfile` (image build; typecheck + vitest run inside the build),
`relayer/.env.production.example` (the full production env contract),
`.github/workflows/ci.yml` (CI: relayer typecheck+tests+image, diary, landing,
contracts compile check), `docs/PRODUCTION-DEPLOY-MODEL.md` (decision record),
`docs/PRODUCTION-IAM.md` (least-privilege policy), `docs/PRODUCTION-CHECKLIST.md`
(binding checklist incl. rotation runbook + incident `pause()` brake).

## Env injection contract (no secrets in repo)

Every value reaches the running relayer through one of exactly three paths:

1. **Platform env (non-secret config):** `RELAYER_PORT`, `RELAYER_REQUIRE_TLS`,
   `RELAYER_RATE_PER_MIN`, `RELAYER_DB_PATH`, `RELAYER_CLIENT_IP_HEADER` (empty
   on Vultr — OBS-1646 F1), `RELAYER_ALLOWED_ORIGINS`, `RELAYER_SUBMITTER`,
   `RELAYER_CHAIN_ID`, `RELAYER_CHAIN_ADDRESS`, `RELAYER_EOA_ADDRESS`,
   `RELAYER_KMS_PROVIDER`, `RELAYER_KMS_BLINDER_KEY_ARN`,
   `RELAYER_KMS_SIGNER_KEY_ARN`, `RELAYER_KMS_*_VERSION` — every one of these
   keys is declared in `deploy/docker-compose.yml` (`environment:`) with
   provision-time placeholders (OBS-1639 F5: compose is the single mechanism
   for non-secret config; placeholders are filled at provisioning and recorded
   on the deploy record). `RELAYER_BUILD_REVISION` is set by the runbook deploy
   step (git sha) via the compose `${RELAYER_BUILD_REVISION:-unversioned}`
   default.
2. **Instance secrets (secret values):** `RELAYER_ALERT_WEBHOOK`,
   `RELAYER_EOA_SECRET_KEY`, **`RELAYER_PUBLISH_SECRET` (mandatory in the
   production profile — fail-closed boot without it, OBS-770 H1/OBS-300)**, and
   the **KMS provider credential of the Vultr-only IAM principal
   (`docs/PRODUCTION-IAM.md` §3a / OBS-1646 F2)** — written to the root-owned
   `EnvironmentFile=/etc/mydaywas-relayer/env` (mode 0600) at provision time
   from the Paperclip secret store, read by compose via `env_file:`. Never in
   the repo, never in the image, never on the compose command line. Fail-closed
   boot contract unchanged: the process refuses to start on an inconsistent env
   contract (OBS-300 custody guard).
3. **Host image (deploy-time adapter):** `RELAYER_KMS_OPS_MODULE` — path to the
   KMS adapter module implementing `KmsKeyOperations {mac, sign, verify}`
   against the provider SDK (AWS KMS `GenerateMac`/`Sign`/`Verify` or
   equivalent). The adapter carries provider SDK config only; key material
   stays inside the provider and provider credentials reach the adapter via
   the **dedicated Vultr-only IAM principal recorded in
   `docs/PRODUCTION-IAM.md` §3a (OBS-1646 F2)** — read from the same
   root-owned EnvironmentFile as the other instance secrets (Vultr provides no
   workload-identity federation; the §3a decision of record supersedes the
   old federation wording).

The app build gets `VITE_RELAYER_URL=https://relayer.mydaywas.com` at **build**
time (Netlify env) per `docs/PRODUCTION-DOMAIN-DECISION.md`.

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
- **Client IP (OBS-1646 F1):** trusted-last-hop `x-forwarded-for` — Caddy (no
  `trusted_proxies`) overwrites XFF with the direct-socket peer, so per-IP
  rate shaping keys on a spoof-safe value. Vultr has no provider edge header:
  `RELAYER_CLIENT_IP_HEADER=""` in `deploy/docker-compose.yml` (overriding the
  in-code OBS-760 default) plus `header_up -Fly-Client-IP` + explicit
  X-Forwarded-* sets in `deploy/Caddyfile`. Behavioral regression:
  `relayer/test/hardening.test.ts`.
- **Image:** built on-instance from the pinned git revision
  (`relayer/Dockerfile`; the build itself runs typecheck + full vitest) —
  build-source rule of record below (OBS-1646 F4).

## Build source (OBS-1646 F4 — rule of record)

The Vultr reference branch `origin/obs-794-vultr-reference` is a **scaffold**
branch: its `relayer/src` predates OBS-760 (`x-relayer-auth` operator auth on
`/v1/publish`), OBS-775 (the `publication_missing` sweep), OBS-783, and
OBS-549 CORS. Building the relayer image from it would ship a relayer without
the operator auth that protects the one-shot publish claim — a regression
against the audited surface. The rule:

1. **Relayer image source:** `relayer/` from the **frozen pair on
   `origin/main`** — `b4504c4` (the tip the CISO reviewed at code level) and
   `39c1e54` (the `origin/main` tip of record when the verdict landed). The
   pair is verified as of 2026-12-29: `b4504c4` is an ancestor of `39c1e54`;
   `origin/main` is still at `39c1e54` (no code has landed after it); the
   `relayer/` delta between the two is exactly the OBS-778 hardening pair
   (`chainrpc.ts` definite-revert classification, `server.ts` client-IP header
   lower-casing, and their tests) — already inside the verdict's frozen pair.
   Build with the runbook deploy step pinned to a recorded sha
   (`RELAYER_BUILD_REVISION`).
2. **Deploy scaffold source:** ONLY `deploy/Caddyfile`,
   `deploy/docker-compose.yml`, `deploy/cloud-init.yml` (+ this runbook and
   the four production docs) taken from `origin/obs-794-vultr-reference` tip
   `9bbe876` — never its `relayer/` tree.
3. **Re-entry rule (binding, verdict gate 3):** any code landing on
   `origin/main` after `39c1e54` re-enters the review pipeline and must
   re-verify the frozen pair before an image built from the new tip may
   deploy. The build record must state the exact sha used.

## Host hardening (OBS-1646 F3) and ops access

`deploy/cloud-init.yml` provisions: SSH key-only (`PasswordAuthentication no`,
`PermitRootLogin prohibit-password`, platform `ssh_pwauth: false`), the named
non-root sudo ops user `relayerops` (key material from the Paperclip secret
store, never committed), host firewall `ufw` default-deny inbound allowing
only 22/tcp from the recorded ops source CIDR, 80/tcp (ACME HTTP-01) and
443/tcp, `unattended-upgrades` for security patches, and the Block Storage
volume at `/data`. The Vultr **firewall group** applied at provisioning must
mirror the same rule set (defense in depth). Verify the posture at
provisioning (below) before the instance is considered stood up.

## Backups, snapshots, and secrets-on-host (OBS-1646 F5)

- **Backups snapshot the Block Storage volume only** (`/data`). The database
  holds blinded tokens + integer counts only (`relayer/src/durable.ts`), so a
  volume snapshot carries no content secrets.
- **Volume snapshots are encrypted** (Vultr snapshot encryption enabled at
  provisioning; keys handled in the ops runbook).
- **Host-image / whole-instance snapshots are out of scope by design** — they
  would capture `/etc/mydaywas-relayer/env` (mode 0600) holding the EOA hot
  key, the alert webhook, and the KMS credential (per
  `docs/PRODUCTION-IAM.md` §3a). Exclude `/etc/mydaywas-relayer` from any
  host-image snapshot policy; prefer never taking host-image snapshots at all.
- **Accepted residual (recorded):** the hot EOA key + alert webhook + KMS
  credential sit in one root-owned file on a single VPS (single-writer
  topology is the deployment model, CISO OBS-234). Loss of the box is an
  incident: `pause()` brake first, then rotate the EOA key + both KMS key
  versions per `docs/PRODUCTION-CHECKLIST.md` §1/§6. The KMS credential's
  own reach is bounded by §3a (two key ARNs, mac/sign/verify only, `aws:SourceIp`
  pinned to the box it lives on).

## Patching & reboot policy (OBS-1646 F3)

- `unattended-upgrades` applies **security** updates daily (no automatic
  reboot — `Unattended-Upgrade::Automatic-Reboot "false"`).
- **Reboots are manual, scheduled maintenance**: apply after kernel/glibc
  security updates within 7 days of release, coordinated with the alert
  rota (a relayer restart is an operational event — custody baselines warm up
  day-over-day; see OBS-234). Record each reboot on the ops log.
- The Caddy image is pinned by digest (F6); refreshing it is a deliberate,
  recorded bump of `deploy/docker-compose.yml` (new digest verified from the
  registry, then redeploy) — never a silent re-pull. The same deliberate-bump
  policy applies to the `node:24-slim` base and the Ubuntu `docker.io`
  package, which update through `unattended-upgrades`/image rebuilds.

## Deploy [gated]

1. **Pre-flight gates:** OBS-237 written sign-off recorded; CISO stage-6
   sign-off recorded; **OBS-1646 F1–F4 controls landed + the frozen pair
   re-verified** (this runbook, §Build source); IAM policy applied per
   `docs/PRODUCTION-IAM.md` incl. the **F2 Vultr-only IAM principal** (two key
   ARNs, mac/sign/verify only, `aws:SourceIp` = the instance's reserved static
   IP, 90-day rotation in the rotation cadence); KMS key objects provisioned
   (blinder + signer, versioned keyIds); `RELAYER_KMS_OPS_MODULE` adapter
   installed on the image; secrets (incl. the F2 KMS credential) written to
   `/etc/mydaywas-relayer/env` from the Paperclip secret store; the Vultr
   firewall group mirrors `deploy/cloud-init.yml`'s `ufw` rules; the ops SSH
   source CIDR is recorded and matches the `ufw` placeholder replaced at
   provisioning.
2. **Build image** from `relayer/Dockerfile` (CI already gates: the build runs
   `npm run typecheck && npm test` inside — a red suite produces no image)
   **from the pinned frozen-pair revision only** (F4 rule above).
3. **Deploy** one instance (single-writer topology) with the Block Storage
   volume mounted at `/data` (`RELAYER_DB_PATH=/data/mydaywas-relayer.db`).
   Keep `RELAYER_SUBMITTER=dry-run` — the real-submitter cutover is CISO-gated
   (OBS-166) and additionally requires the OBS-237 sign-off.
4. **Verify** (below) — including the F1 spoofing check, the F7 uid
   alignment check, and the F3 hardening posture check on first provisioning.
5. **Record** the deployed revision (`RELAYER_BUILD_REVISION`),
   instance/volume ids, and keyIds on the deploy record (OBS-264 evidence),
   plus the F5 residual acceptance.

### Reference commands (placeholders — plan ids/regions set at provisioning)

```bash
# Instance + volume (provisioning is OBS-468, gated on OBS-237):
# OBS-1646 F3: attach the ops deploy key by Vultr key id (never a key VALUE
# here); ssh_pwauth: false in cloud-init closes the password path.
vultr-cli firewall group create --description mydaywas-relayer (OBS-1646 F3)
vultr-cli firewall rule create --firewall-group-id <group-id> --ip-type v4 \
  --protocol tcp --port 22 --subnet <OPS-CIDR> --subnet-size 24   # ops SSH, source-restricted
vultr-cli firewall rule create --firewall-group-id <group-id> --ip-type v4 \
  --protocol tcp --port 80     # ACME HTTP-01
vultr-cli firewall rule create --firewall-group-id <group-id> --ip-type v4 \
  --protocol tcp --port 443    # TLS edge
# (default-deny inbound is the Vultr firewall-group default once rules are set)
vultr-cli instance create --label mydaywas-relayer --plan vc2-1c-1gb \
  --region ewr --os "Ubuntu 24.04 LTS x64" \
  --ssh-keys <OPS-KEY-ID> --firewall-group-id <group-id> \
  --user-data "$(base64 -w0 deploy/cloud-init.yml)"
vultr-cli block-storage create --label mydaywas-relayer-data --size-gb 10 \
  --region ewr --type nvme
vultr-cli block-storage attach <volume-id> --instance-id <instance-id>
# OBS-1646 F2: reserve the instance static IP FIRST and record it — it is the
# aws:SourceIp condition of the Vultr-only KMS IAM principal (§3a).
# On the instance (after cloud-init + a reboot so the volume attaches):
git fetch --tags && git checkout <pinned-revision>   # F4: frozen-pair sha, recorded
docker compose --file deploy/docker-compose.yml build relayer
install -m 600 /dev/null /etc/mydaywas-relayer/env   # then write secret values
  # from the Paperclip secret store (never via shell history of the repo)
docker compose --file deploy/docker-compose.yml up -d
# DNS (with the registrar, at LB/edge provisioning — OBS-264 steps 2–3):
#   A/ALIAS relayer.mydaywas.com -> <instance-ip>  (Caddy answers ACME HTTP-01)
```

## Verify (after every deploy)

```bash
curl -fsS https://relayer.mydaywas.com/healthz | jq .
# expect: ok=true; custody.provider set; blinderKeyId/signerKeyId present and
# versioned (<provider>/<purpose>/v<n>#<fp>); submitter=dry-run… (until the
# gated cutover); db.backend=sqlite, db.reachable=true; buildRevision=sha.
# Plain local HTTP probe also returns 200 (healthz is TLS-exempt by design).
# OBS-1639 F1: the frozen tip's production profile REQUIRES the operator auth
# secret (fail-closed) — the publish verify must carry the x-relayer-auth
# header or it 401s. Reference the env var; never inline the value.
curl -fsS -X POST https://relayer.mydaywas.com/v1/publish \
  -H 'content-type: application/json' \
  -H "x-relayer-auth: ${RELAYER_PUBLISH_SECRET:?set from /etc/mydaywas-relayer/env}" \
  -d '{"dayId":<yesterday>}' | jq .
# expect: signed reconciliation artifact; dry-run submitter name; and NO
# reconciliation_mismatch alert on the ops sink.
```

### Provisioning-time control checks (OBS-1646)

```bash
# F1 — edge spoofing check (from OUTSIDE, once against the live edge):
# a forged Fly-Client-IP / X-Forwarded-For must NOT create a separate rate
# bucket: send MORE than RELAYER_RATE_PER_MIN requests within a minute, each
# with a DIFFERENT forged Fly-Client-IP / leftmost X-Forwarded-For, all from
# the same source — the 429s must start after the same budget a plain client
# gets (bucket keyed on the edge-observed peer), not after per-forged-IP
# budgets. Confirm the ops sink shows rate_limited keyed on the real source.
for ip in 198.51.100.7 203.0.113.9; do
  curl -s -o /dev/null -w "%{http_code} " -H "Fly-Client-IP: $ip" \
    -H "X-Forwarded-For: $ip, 10.9.9.9" https://relayer.mydaywas.com/v1/signals \
    -H 'content-type: application/json' -d '{"v":1}'; done

# F7 — /data ownership aligned with the container runtime identity:
stat -c '%u:%g' /data                       # expect 999:999
docker compose --file deploy/docker-compose.yml exec relayer id -u   # expect 999

# F3 — hardening posture (first provisioning):
sudo sshd -T | grep -E 'passwordauthentication|permitrootlogin'
#   expect: passwordauthentication no / permitrootlogin prohibit-password
sudo ufw status verbose                     # default deny incoming; 22(ops CIDR)/80/443 only
systemctl is-active unattended-upgrades     # expect active
```

Alert-sink check: trigger a harmless alert reason (e.g. a malformed submission
`400`) on staging first and confirm `{reason, raisedDay, detail}` arrives at
the ops webhook. The CISO OBS-235 condition: **the reconciliation-vs-
`BatchRecorded` monitor must be live before any production traffic** — verify
the monitor fires (test on staging) before opening traffic.

## Pre-traffic gates (OBS-1646 F8 + OBS-237 condition) [gated]

None of the below may be skipped or back-filled; each produces recorded
evidence on the deploy record before the first production publish.

1. **Sepolia RPC + `getCounts` reader configured:** `RELAYER_CHAIN_RPC`,
   `RELAYER_CHAIN_ID=11155111`, `RELAYER_CHAIN_ADDRESS` set; an
   `eth_call` against the deployed `AggregateSentimentSignals` `getCounts`
   returns the expected shape with `RELAYER_SUBMITTER=dry-run` (read-only).
2. **Reconciliation monitor live:** with the real `KmsCustody` wired, the
   reconciliation-vs-`BatchRecorded` monitor is running (OBS-235 condition) —
   confirmed by a staging publish whose artifact passes the monitor and by the
   monitor's health on `/healthz`-adjacent ops tooling.
3. **Alert sink reachable:** egress allows the `RELAYER_ALERT_WEBHOOK` host
   (the F3 allow-list); a staging trigger (malformed submission → `400` →
   `malformed_submission` alert) arrives at the ops webhook with
   `{reason, raisedDay, detail}` — no payload data.
4. **OBS-237 round-trip smoke against the real `KmsCustody` (before the first
   production publish):** on the instance, with the production env contract
   loaded, run the sign/verify round trip through the real KMS key objects —
   sign a reconciliation payload with the signer key, `verifyReconciliation`
   must accept it and reject a tampered payload, and one blinder `mac` must
   round-trip — e.g.:

   ```bash
   set -a; source /etc/mydaywas-relayer/env; set +a
   node --input-type=module - <<'EOF'
   import { KmsCustody } from "./relayer/src/keycustody.ts";
   // Adapter factory export per the deployed RELAYER_KMS_OPS_MODULE contract
   // (KmsKeyOperations {mac, sign, verify} against AWS KMS):
   const ops = (await import(process.env.RELAYER_KMS_OPS_MODULE)).create();
   const custody = new KmsCustody(process.env.RELAYER_KMS_PROVIDER, {
     blinderKeyId: process.env.RELAYER_KMS_BLINDER_KEY_ARN,
     signerKeyId: process.env.RELAYER_KMS_SIGNER_KEY_ARN,
     ops,
   });
   const payload = JSON.stringify({ probe: "obs-237-smoke", at: Date.now() });
   const sig = await custody.signReconciliation(payload);
   if (!(await custody.verifyReconciliation(payload, sig))) throw new Error("round-trip FAILED (verify rejected a genuine signature)");
   if (await custody.verifyReconciliation(payload + "x", sig)) throw new Error("round-trip FAILED (verify accepted a tampered payload)");
   await custody.cellToken("obs-237-smoke-token", 0, "POSITIVE"); // blinder mac round-trip (throws on failure)
   console.log("OBS-237 verifyReconciliation round-trip: PASS (sign→verify true, tampered false, blinder mac ok)");
   EOF
   ```

   Record the output (no keys, no payload content) on the deploy record.
   **A production publish may not run until this PASS is recorded.**

## Rollback

- **App:** Netlify instant rollback to the previous immutable deploy (static
  bundle); DNS unchanged.
- **Relayer:** redeploy the previous image tag (`docker compose up -d` with
  the prior `RELAYER_IMAGE_TAG`); the durable SQLite store
  (dayId → blinded tokens + counts only) survives on the Block Storage volume.
- **Contract:** non-upgradeable — rollback is the `pause()` brake
  (`docs/PRODUCTION-CHECKLIST.md` §6): `onlyOwner` `pause()`, verify
  `paused == true`, rotate affected custody keys, preserve alert log + store +
  reconciliation artifacts for the Chief Auditor, resume only after CISO +
  Chief Auditor sign-off.
- **Volume:** snapshots/restores are the storage-layer primitive — restore a
  pre-incident snapshot only with the Chief Auditor informed (the store is
  replay-prevention state; see `docs/PRODUCTION-DEPLOY-MODEL.md` §backup).

## Incident

Follow `docs/PRODUCTION-CHECKLIST.md` §6 (brake first: `pause()`; rotate;
preserve; notify CISO + Chief Auditor; resume only on sign-off). Page ops via
the alert sink. Do not paste payloads or key material into tickets — reason
codes + day resolution only.