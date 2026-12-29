# Least-privilege IAM policy — relayer service identity (OBS-313 D5 / OBS-87 §2)

**Owner:** CTO (+ CISO review on apply). **Applies to:** the production relayer
workload identity (container/VM instance role / service account) on the chosen
provider (see `docs/PRODUCTION-DEPLOY-MODEL.md`). Provisioning is [gated] on
the OBS-237 sign-off; this document is the policy of record to apply then.

## 1. KMS — exactly two key objects, two operations, nothing else

The workload identity may perform **`sign`** and **`mac-generate`** on
**exactly two key objects**:

| Key object | Purpose | Operations | keyId (observable form) |
| --- | --- | --- | --- |
| `RELAYER_KMS_BLINDER_KEY_ARN` | HMAC cell-blinding (`CellBlinder`) | `mac-generate` (+ `mac-verify` if the provider splits it) | `<provider>/blinder/v<n>#<fingerprint>` |
| `RELAYER_KMS_SIGNER_KEY_ARN` | Reconciliation artifact signing (`ReconciliationSigner`) | `sign` (+ `verify` for `verifyReconciliation`) | `<provider>/signer/v<n>#<fingerprint>` |

**Explicitly denied / not granted:**
- `decrypt` / `encrypt` — the relayer has no envelope-decryption duty.
- KMS admin plane: `CreateKey`, `DeleteKey`, `RotateKey*`, `PutKeyPolicy`,
  `UpdateKey*`, `ScheduleKeyDeletion`, `TagResource` — **no key-create, no
  admin, no self-service rotation** (rotation is a human + runbook action;
  see `docs/PRODUCTION-CHECKLIST.md` §1).
- `GetKeyPolicy`/`ListKeys` beyond what the provider needs to resolve the two
  ARNs (scope the statement to the two ARNs, not the account).
- Export of key material (`GetPublicKey` **only** on the signer key object —
  needed for artifact verification by relying parties; never on the blinder,
  which is symmetric and must be exportable by nobody, including us).

Rotation changes the ARN version → the policy of record pins the **keyIds'**
version numbers in config, and the IAM statement follows the new ARN. The
OBS-300 custody guard fails the process closed if the env contract is
inconsistent.

## 2. Network surface

### Ingress
- **`443/tcp` (TLS) at the on-host Caddy edge** (Vultr Cloud Compute
  instance, `deploy/Caddyfile`; OBS-794 — no Vultr Load Balancer) →
  `8081/tcp` internal to the relayer container. The process itself enforces
  `x-forwarded-proto: https` (`RELAYER_REQUIRE_TLS=1`, `426` otherwise).
- **Client IP:** trusted-last-hop `x-forwarded-for` — Caddy (no
  `trusted_proxies`) overwrites XFF with the direct-socket peer, so per-IP
  rate shaping keys on a spoof-safe value (OBS-794 decision; Vultr has no
  provider edge header).
- **Instance secrets:** Paperclip secret store → root-owned
  `EnvironmentFile=/etc/mydaywas-relayer/env` (mode 0600) → compose
  `env_file:` (OBS-794; replaces the retired platform secret-store CLI
  path).
- **`/healthz`** is the only probe surface (TLS-exempt by design so plain
  local HTTP edge probes succeed; carries readiness data only — no payload data,
  no secrets).
- **Ops SSH (OBS-1646 F3, CISO release gate):** Vultr has no audited
  session-tooling equivalent, so ops access is **plain SSH, governed
  explicitly**: key-only (`PasswordAuthentication no`,
  `KbdInteractiveAuthentication no`), root login `prohibit-password`, a single
  named non-root sudo user (`relayerops`, key material from the Paperclip
  secret store at provision time), `22/tcp` allowed **only from the recorded
  ops source CIDR** — enforced twice (host `ufw` in `deploy/cloud-init.yml`
  and the Vultr firewall group), default-deny inbound otherwise.
  No password path exists: platform-side `ssh_pwauth: false` closes the Vultr
  rebuild/reset password route.

### Egress (allow-list)
| Destination | Purpose |
| --- | --- |
| Provider KMS endpoint (TLS) | `mac-generate` / `sign` / `verify` on the two key objects |
| Chain RPC endpoint (`RELAYER_CHAIN_RPC`, TLS) | `eth_call` (`getCounts`), and `eth_sendRawTransaction` **only after the gated real-submitter cutover** (`RELAYER_SUBMITTER=real`; default dry-run makes no tx calls) |
| Ops alert sink (`RELAYER_ALERT_WEBHOOK`, TLS) | POST `{reason, raisedDay, detail}` on alerts |
| Package/registry pull at image build | build-time only (CI/builder), not runtime egress |

Default-deny everything else; in particular **no general Internet egress**
from the runtime identity (the workload needs exactly the three endpoints
above + DNS).

## 3. Secret sources (nothing in the repo, ever)

| Secret | Source | Reach |
| --- | --- | --- |
| `RELAYER_ALERT_WEBHOOK` | Paperclip secret store → root-owned EnvironmentFile (mode 0600) | runtime env, never logged (alert sink sends reason+day only) |
| `RELAYER_EOA_SECRET_KEY` | Paperclip secret store (CISO custody handover per checklist §7) → root-owned EnvironmentFile (mode 0600) | in-memory only: signs EIP-155 legacy txs; validated against `RELAYER_EOA_ADDRESS` at boot, never printed |
| KMS provider credentials | **Dedicated Vultr-only AWS IAM principal** (see §3a) → root-owned EnvironmentFile (mode 0600) | consumed by the ops adapter (`RELAYER_KMS_OPS_MODULE`) from the EnvironmentFile env |
| `RELAYER_KMS_OPS_MODULE` | Installed on the image at provision time (deploy-time config; SDK config only, no key material) | filesystem path |

Non-secret config (`RELAYER_PORT`, `RELAYER_REQUIRE_TLS`,
`RELAYER_RATE_PER_MIN`, `RELAYER_DB_PATH`, `RELAYER_SUBMITTER`,
`RELAYER_CHAIN_ID`, `RELAYER_CHAIN_ADDRESS`, `RELAYER_EOA_ADDRESS`,
`RELAYER_KMS_*`, `RELAYER_BUILD_REVISION`) is platform env, injected at deploy
time per `deploy/README.md`.

## 3a. Vultr → AWS KMS credential model (OBS-1646 F2 — decision of record)

**Decision (CTO, 2026-12-29): option (a) — a dedicated, Vultr-only AWS IAM
principal, scoped to the two key ARNs, with 90-day rotation and source-IP
restriction.** Vultr Cloud Compute provides no workload-identity/OIDC
federation and no managed session broker, so the earlier §3 wording ("IAM role
/ workload identity federation — not static keys, not env") is **not
achievable on Vultr** and is superseded by this section (recorded as the
material deviation the CISO verdict requires us to own).

Shape:

- **Principal:** one dedicated AWS IAM *user* `mydaywas-relayer-vultr` (no
  console access, no other policies attached), used **only** by the Vultr
  relayer instance — never by CI, developers, or any other workload.
- **Policy scope:** exactly `kms:GenerateMac` + `kms:VerifyMac` on
  `RELAYER_KMS_BLINDER_KEY_ARN` and `kms:Sign` + `kms:Verify` on
  `RELAYER_KMS_SIGNER_KEY_ARN` — nothing else. No `decrypt`/`encrypt`, no KMS
  admin plane, no account-level `kms:*` (see §1). The statement resource list
  is the two ARNs, not the account.
- **Source-IP restriction:** an `aws:SourceIp` condition on the statement
  limited to the relayer instance's reserved static IP (single IP, /32).
  A stolen credential used from anywhere else is refused by AWS.
- **Credential storage:** the access key pair lives ONLY in the root-owned
  `EnvironmentFile=/etc/mydaywas-relayer/env` (mode 0600, root:root) written
  from the Paperclip secret store at provision time — same path, contract, and
  fail-closed boot guard as the other instance secrets. Never in the repo,
  never in the image, never on a command line.
- **Rotation:** 90-day hard rotation, recorded in
  `docs/PRODUCTION-CHECKLIST.md` §1a cadence: create the new key version,
  update the EnvironmentFile + Paperclip secret store, restart the container,
  verify `/healthz` custody readiness, then deactivate + delete the old key
  after the verification window. Rotation is a human + runbook action (the
  principal has no self-service IAM permissions by construction).
- **Blast-radius statement (required by the verdict):** the host now holds the
  EOA hot key, the alert-sink URL, and the KMS credential in one root-owned
  file on one VPS. Accepted residual (also recorded in `deploy/README.md` →
  Backups & secrets-on-host): the principal can neither decrypt data nor
  administer KMS; its only powers are blind mac/sign/verify on two key
  objects, and `aws:SourceIp` pins it to the box it already lives on. Loss of
  the box triggers the incident runbook (`pause()` brake first, rotate both
  KMS key versions + the EOA key per checklist §1/§6).

**Rejected alternatives (for the record):** (b) a credential broker — adds a
second host + secret store to a single-writer topology and a second
high-value target, with no latency/blast-radius win over (a) + `aws:SourceIp`;
(c) federating to a different KMS provider that supports Vultr-adjacent
workload identity — changes the custody surface the audits reviewed
(`KmsCustody` + keyIds of record), violating the verdict's "no change to the
audited surface" gate condition.

## 4. Storage

- `RELAYER_DB_PATH` on the **persistent local volume only** (`/data`,
  single-writer topology — CISO OBS-234). No network filesystems. The
  database contains blinded tokens + integer counts only
  (`relayer/src/durable.ts`), so a volume snapshot carries no content.
- Volume access is instance-scoped; snapshot/restore operations are
  administrator-plane, not workload-identity permissions.