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
- **`443/tcp` (TLS) at the on-host Caddy edge** (Vultr model, OBS-794) →
  `8081/tcp` internal to the relayer container. The process itself enforces
  `x-forwarded-proto: https` (`RELAYER_REQUIRE_TLS=1`, `426` otherwise).
- **Host firewall (R4/OBS-1648):** default-deny incoming; `80/tcp`, `443/tcp`
  (+ `443/udp` HTTP/3) public; **SSH (22/tcp) only from the provision-time
  management CIDR** — never from `0.0.0.0/0`. Mirror the shape as a Vultr
  Firewall Group (defense in depth).
- **`/healthz`** is the only probe surface (TLS-exempt by design so plain
  local HTTP probes succeed; carries readiness data only — no payload data,
  no secrets).
- No other ports, no direct instance exposure (SSH is key-only, no root, no
  password; management CIDR-restricted per `deploy/cloud-init.yml`).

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
| `RELAYER_ALERT_WEBHOOK` | Paperclip secret store → root-owned 0600 EnvironmentFile | runtime env, never logged (alert sink sends reason+day only) |
| `RELAYER_EOA_SECRET_KEY` | Paperclip secret store (CISO custody handover per checklist §7) → 0600 EnvironmentFile | in-memory only: signs EIP-155 legacy txs; validated against `RELAYER_EOA_ADDRESS` at boot, never printed |
| KMS provider credentials | **R3/OBS-1648 binding of record (below)** — the Vultr host has no AWS workload identity, so the binding is explicit | the ops adapter (`RELAYER_KMS_OPS_MODULE`) resolves them per the binding |
| `RELAYER_KMS_OPS_MODULE` | Provisioned on the host at `/opt/relayer/kms-ops` (module + node_modules) and bind-mounted read-only into the container (R8); SDK config only, no key material, never committed to the repo | filesystem path (compose-pinned) |

### 3a. KMS credential binding of record (R3/OBS-1648)

**Primary — AWS IAM Roles Anywhere (no long-lived AWS key material on the
host):**

1. The host holds an X.509 **instance certificate** (private key `0600` in
   `/etc/mydaywas-relayer/roles-anywhere/`, provisioned at provisioning from
   the Paperclip secret store, never committed).
2. The certificate is registered against an AWS **Roles Anywhere trust
   anchor**; the mapped role's policy is EXACTLY the §1 statement —
   `sign` / `mac-generate` (+ `mac-verify`) / `GetPublicKey` on the two key
   ARNs, nothing else, no admin plane.
3. `deploy/cloud-init.yml` installs `aws_signing_helper` and a systemd timer
   (`relayer-aws-cred.timer`, every 15 minutes) that exchanges the
   certificate for **short-lived credentials** and writes them atomically to
   `/etc/mydaywas-relayer/aws-credentials` (`0600`, root-only).
4. `deploy/docker-compose.yml` bind-mounts that file read-only into the
   container; the ops adapter resolves it via `AWS_SHARED_CREDENTIALS_FILE`.
5. Blast radius: credentials expire within the session duration; revocation
   = revoke the instance certificate (no static key rotation needed).
   Certificate renewal/expiry is part of the checklist §2 rotation runbook.

**Fallback — narrowly-scoped static IAM key in the 0600 EnvironmentFile**
(when Roles Anywhere is not usable at provisioning):

1. One IAM user whose ONLY policy is the §1 statement; its access key pair is
   written from the Paperclip secret store into
   `/etc/mydaywas-relayer/env` (mode `0600`, root-owned) as
   `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` — never in the repo, never
   in compose, never on a command line.
2. **Rotation runbook** (`docs/PRODUCTION-CHECKLIST.md` §2): rotate ≤ every
   90 days and on any suspicion — create the new key in the secret store →
   rewrite the env file (atomic, `0600`) → `docker compose up -d` (recreate)
   → deactivate the old key → record the change on the deploy record.
3. The static-key mode is an explicit exception to "no static keys": it is
   acceptable ONLY because the policy is scoped to the two key objects and
   the key never leaves the root-owned 0600 file on a single-purpose host.

Non-secret config (`RELAYER_PORT`, `RELAYER_REQUIRE_TLS`,
`RELAYER_RATE_PER_MIN`, `RELAYER_DB_PATH`, `RELAYER_SUBMITTER`,
`RELAYER_CHAIN_ID`, `RELAYER_CHAIN_ADDRESS`, `RELAYER_EOA_ADDRESS`,
`RELAYER_KMS_*`, `RELAYER_BUILD_REVISION`) is platform env, injected at deploy
time per `deploy/README.md`.

## 4. Storage

- `RELAYER_DB_PATH` on the **persistent local volume only** (`/data`,
  single-writer topology — CISO OBS-234). No network filesystems. The
  database contains blinded tokens + integer counts only
  (`relayer/src/durable.ts`), so a volume snapshot carries no content.
- Volume access is instance-scoped; snapshot/restore operations are
  administrator-plane, not workload-identity permissions.