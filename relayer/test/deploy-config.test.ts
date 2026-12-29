/**
 * OBS-794 deploy-config guards (supersedes the OBS-676/OBS-701 Fly.io guards):
 * the deploy reference set must stay coherent with the decided Vultr
 * deployment model (board direction 2026-11-05, OBS-598) — no stale Fly.io
 * references, the Vultr reference configs exist with the required shape, the
 * runbook carries the Vultr provisioning steps, and the quoted cost line
 * stays inside the board-approved $25.00/mo cap.
 *
 * OBS-1646 (CISO release gate, OBS-1640 verdict F1–F9): the guard additionally
 * pins the CISO-required controls in the reference set — the client-IP
 * spoofing fix (F1), the Vultr KMS credential model of record (F2), host
 * hardening in cloud-init (F3), the build-source rule (F4), the backup/snapshot
 * scope + residual (F5), the pinned Caddy digest + HSTS + no access logging
 * (F6), /data ownership alignment (F7), and the pre-traffic gates incl. the
 * OBS-237 verifyReconciliation round-trip smoke (F8/OBS-237).
 *
 * Docs-only edits that drop or rename a reference config fail here — change
 * the configs, docs, and this guard together, as one change.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const deployDir = join(repoRoot, "deploy");
const read = (rel: string): string => readFileSync(join(repoRoot, rel), "utf8");

// OBS-1646 F4: the frozen pair of record (CISO verdict F4 + gate 3). If any
// code lands on origin/main past FROZEN_MAIN_TIP, the re-entry rule applies —
// bump this pair only after re-verification is recorded in deploy/README.md.
const FROZEN_RELAYER_TIP = "b4504c4";
const FROZEN_MAIN_TIP = "39c1e54";

describe("OBS-794: Fly.io reference is fully retired", () => {
  it("deploy/fly.toml no longer exists (replaced by docker-compose.yml)", () => {
    expect(existsSync(join(deployDir, "fly.toml"))).toBe(false);
  });

  it("no active Fly.io commands or artifacts remain in the reference set", () => {
    const files = [
      "deploy/README.md",
      "docs/PRODUCTION-DEPLOYMENT.md",
      "docs/PRODUCTION-DEPLOY-MODEL.md",
      "docs/PRODUCTION-DOMAIN-DECISION.md",
      "docs/PRODUCTION-IAM.md",
      "relayer/.env.production.example",
      // NOTE (OBS-1646 F1): relayer/src/server.ts is deliberately NOT in this
      // list. The in-code OBS-760 default (clientIpHeader ?? "fly-client-ip")
      // is part of the audited surface frozen at the F4 pair; the Vultr deploy
      // config disables that path (RELAYER_CLIENT_IP_HEADER="" + Caddy strips),
      // which the F1 assertions below pin. Guarding the deploy set here, not
      // the frozen code default.
    ];
    // Active lines only: comments (#) and explicit historical/supersession
    // notes (OBS-598 board-direction record) are allowed to name Fly.io.
    // OBS-1646 F1: `fly-client-ip` is intentionally NOT a stale token — on the
    // Vultr set the name is a legitimate strip target (Caddy `header_up
    // -Fly-Client-IP`) and a disabled code default (RELAYER_CLIENT_IP_HEADER="");
    // its spoof-safety is pinned by the F1 assertions below + the hardening
    // regression test, not by name avoidance.
    const active = (txt: string) =>
      txt
        .split("\n")
        .filter((l) => !l.trim().startsWith("#"))
        .filter((l) => !/supersed|retired|replaces|OBS-598|board direction/i.test(l))
        .join("\n");
    const stale = files.filter((f) =>
      /fly\.toml|fly (launch|deploy|secrets|volumes|certs) |flyctl|\*\.fly\.dev/i.test(
        active(read(f)),
      ),
    );
    expect(stale).toEqual([]);
  });
});

describe("OBS-794: Vultr reference configs exist with the decided shape", () => {
  const compose = read("deploy/docker-compose.yml");
  const caddy = read("deploy/Caddyfile");
  const cloudInit = read("deploy/cloud-init.yml");

  it("single relayer service (single-writer topology, CISO OBS-234)", () => {
    expect(compose).toMatch(/^\s{2}relayer:\n/m);
    // No replicas/scaling anywhere in the compose reference.
    expect(compose).not.toMatch(/^\s*replicas:/m);
  });

  it("persistent volume mounted at /data (F3 single-writer WAL)", () => {
    expect(compose).toMatch(/- \/data:\/data/);
    expect(compose).toMatch(/RELAYER_DB_PATH: "\/data\/mydaywas-relayer\.db"/);
  });

  it("secrets reach the container only via the root-owned EnvironmentFile", () => {
    expect(compose).toMatch(/env_file:\s*\n\s+- \/etc\/mydaywas-relayer\/env/);
    expect(compose).not.toMatch(/RELAYER_ALERT_WEBHOOK\s*[:=]\s*\S/);
    expect(compose).not.toMatch(/RELAYER_EOA_SECRET_KEY\s*[:=]\s*\S/);
  });

  it("TLS edge is on-host Caddy honoring x-forwarded-proto (decision 3)", () => {
    expect(caddy).toMatch(/reverse_proxy relayer:8081/);
    expect(compose).toMatch(/RELAYER_REQUIRE_TLS: "1"/);
    expect(compose).toMatch(/caddy:2/);
    // No Load Balancer service in the reference (rejected for the
    // single-writer beta; Caddy on-host is the TLS edge).
    expect(compose).not.toMatch(/^\s{2}[a-z-]*load.?balancer/m);
  });

  it("cloud-init mounts the Block Storage volume at /data (decision 2)", () => {
    expect(cloudInit).toMatch(/#cloud-config/);
    expect(cloudInit).toMatch(/\/data/);
    expect(cloudInit).toMatch(/mkfs\.ext4/);
    // The secrets directory of record exists host-side; the container env
    // mechanism itself is compose env_file (asserted above) — cloud-init does
    // not duplicate it (OBS-1639 F5).
    expect(cloudInit).toMatch(/\/etc\/mydaywas-relayer/);
  });
});

describe("OBS-794: runbook + cost line stay coherent", () => {
  it("deploy/README.md carries the Vultr provisioning/deploy runbook", () => {
    const runbook = read("deploy/README.md");
    expect(runbook).toMatch(/vultr-cli instance create/);
    expect(runbook).toMatch(/vultr-cli block-storage create/);
    expect(runbook).toMatch(/docker compose --file deploy\/docker-compose\.yml build relayer/);
    expect(runbook).toMatch(/OBS-237/);
  });

  it("quoted Vultr hosting line stays inside the board-approved cap", () => {
    const model = read("docs/PRODUCTION-DEPLOY-MODEL.md");
    const plan = /\*\*\$([\d.]+)\/mo planned\*\*/.exec(model);
    expect(plan).not.toBeNull();
    const planned = Number(plan![1]);
    const cap = /\$25\.00\/mo cap/.exec(model);
    expect(cap).not.toBeNull();
    expect(planned).toBeGreaterThan(0);
    // Cap (board-approved ceiling, approvals 063d6679 + a04b7903): $25.00/mo.
    expect(planned).toBeLessThanOrEqual(25.0);
    expect(model).toMatch(/Vultr/);
    expect(model).toMatch(/\$7\.00\/mo/);
  });
});

describe("OBS-1646 F1: client-IP spoofing is closed at the deploy layer", () => {
  const compose = read("deploy/docker-compose.yml");
  const caddy = read("deploy/Caddyfile");
  const envExample = read("relayer/.env.production.example");

  it("compose disables the platform client-IP header (empty string, not unset)", () => {
    // Empty string (not absent) so it overrides the in-code OBS-760 default
    // ("fly-client-ip") and clientIp() falls back to the trusted XFF last hop.
    expect(compose).toMatch(/RELAYER_CLIENT_IP_HEADER: ""/);
    // …and the compose reference never re-points the header at a real name.
    expect(compose).not.toMatch(/RELAYER_CLIENT_IP_HEADER:\s*"[^"]+"/);
  });

  it("the env template documents the Vultr default (empty) and its fallback", () => {
    const block = envExample.match(
      /# ---- Trusted client-IP header[\s\S]*?RELAYER_CLIENT_IP_HEADER=/,
    );
    expect(block).not.toBeNull();
    expect(block![0]).toMatch(/Vultr/i);
    expect(block![0]).toMatch(/x-forwarded-for/i);
  });

  it("Caddy deletes the Fly header and pins the forwarded trio to edge-observed values", () => {
    expect(caddy).toMatch(/^\s*header_up -Fly-Client-IP$/m);
    expect(caddy).toMatch(/^\s*header_up X-Forwarded-For "\{http\.request\.remote\.host\}"$/m);
    expect(caddy).toMatch(/^\s*header_up X-Forwarded-Proto "\{http\.request\.scheme\}"$/m);
    // The strip is documented as the pairing of the compose env (belt) and
    // this file (braces) with the behavioral regression in hardening.test.ts.
    expect(caddy).toMatch(/OBS-1646 F1/);
  });
});

describe("OBS-1646 F2: Vultr→KMS credential model is decided in the IAM policy", () => {
  const iam = read("docs/PRODUCTION-IAM.md");

  it("records the dedicated Vultr-only IAM principal decision (§3a)", () => {
    expect(iam).toMatch(/## 3a\. Vultr → AWS KMS credential model \(OBS-1646 F2/);
    expect(iam).toMatch(/mydaywas-relayer-vultr/);
    expect(iam).toMatch(/aws:SourceIp/);
    expect(iam).toMatch(/90-day/);
    // Scoped to the two key ARNs' operations only — never admin/decrypt.
    expect(iam).toMatch(/GenerateMac/);
    expect(iam).toMatch(/VerifyMac/);
    expect(iam).toMatch(/no `decrypt`\/`encrypt`|No `decrypt`\/`encrypt`/);
  });

  it("no longer claims workload-identity federation as the live secret source", () => {
    const iam = read("docs/PRODUCTION-IAM.md");
    // The §3 table row (the live policy of record) must point at the §3a
    // decision, not at federation.
    expect(iam).toMatch(
      /\|\s*KMS provider credentials\s*\|\s*\*\*Dedicated Vultr-only AWS IAM principal\*\*/,
    );
    // The supersession is recorded explicitly, and federation survives only as
    // named-and-rejected context.
    expect(iam).toMatch(/superseded by this section/);
    expect(iam).toMatch(/\*\*Rejected alternatives/);
  });

  it("runbook + env template point the adapter at the §3a credential path", () => {
    expect(read("deploy/README.md")).toMatch(/PRODUCTION-IAM\.md` §3a/);
    expect(read("deploy/README.md")).toMatch(/F2 Vultr-only IAM principal/);
  });
});

describe("OBS-1646 F3: host hardening is provisioned in cloud-init", () => {
  const cloudInit = read("deploy/cloud-init.yml");
  const runbook = read("deploy/README.md");

  it("SSH is key-only with no root password path and a named ops user", () => {
    expect(cloudInit).toMatch(/ssh_pwauth: false/);
    expect(cloudInit).toMatch(/PasswordAuthentication no/);
    expect(cloudInit).toMatch(/KbdInteractiveAuthentication no/);
    expect(cloudInit).toMatch(/PermitRootLogin prohibit-password/);
    expect(cloudInit).toMatch(/name: relayerops/);
    expect(cloudInit).toMatch(/lock_passwd: true/);
    // Ops key material is a placeholder, never a real key value.
    expect(cloudInit).toMatch(/PLACEHOLDER-OPS-KEY/);
    expect(cloudInit).not.toMatch(/ssh-(ed25519|rsa) [A-Za-z0-9+/]{40,}(?!-)/);
  });

  it("host firewall is default-deny inbound allowing only ops-22/80/443", () => {
    expect(cloudInit).toMatch(/ufw default deny incoming/);
    expect(cloudInit).toMatch(/ufw allow from .* port 22 proto tcp/);
    expect(cloudInit).toMatch(/ufw allow 80\/tcp/);
    expect(cloudInit).toMatch(/ufw allow 443\/tcp/);
    expect(cloudInit).toMatch(/ufw --force enable/);
    // The Vultr firewall group must mirror the host rules (runbook commands).
    expect(runbook).toMatch(/vultr-cli firewall (group|rule) create/);
    expect(runbook).toMatch(/--port 22 --subnet/);
  });

  it("security patching is automated; reboots stay a manual, documented policy", () => {
    expect(cloudInit).toMatch(/unattended-upgrades/);
    expect(cloudInit).toMatch(/APT::Periodic::Unattended-Upgrade "1"/);
    expect(cloudInit).toMatch(/Automatic-Reboot "false"/);
    expect(runbook).toMatch(/Patching & reboot policy \(OBS-1646 F3\)/);
    expect(runbook).toMatch(/Reboots are manual/);
  });
});

describe("OBS-1646 F4: the build-source rule of record is pinned", () => {
  const runbook = read("deploy/README.md");

  it("records the frozen pair and forbids building relayer/src from the reference branch", () => {
    expect(runbook).toContain(FROZEN_RELAYER_TIP);
    expect(runbook).toContain(FROZEN_MAIN_TIP);
    expect(runbook).toMatch(/never its `relayer\/` tree/);
    expect(runbook).toMatch(/re-enters the review pipeline/);
  });

  it("the scaffold of record comes from the Vultr reference tip", () => {
    // Wrap-tolerant (the runbook prose may break the line between the branch
    // name and the pinned tip).
    expect(runbook).toMatch(/origin\/obs-794-vultr-reference` tip\s+`9bbe876`/);
  });
});

describe("OBS-1646 F5/F6/F7: backup scope, edge pinning, /data ownership", () => {
  const compose = read("deploy/docker-compose.yml");
  const caddy = read("deploy/Caddyfile");
  const cloudInit = read("deploy/cloud-init.yml");
  const runbook = read("deploy/README.md");

  it("F5: backups are volume-only, encrypted, /etc excluded, residual recorded", () => {
    expect(runbook).toMatch(/Backups, snapshots, and secrets-on-host \(OBS-1646 F5\)/);
    expect(runbook).toMatch(/Block Storage volume only/);
    expect(runbook).toMatch(/snapshots are encrypted|snapshot encryption/i);
    expect(runbook).toMatch(/Exclude `\/etc\/mydaywas-relayer`/);
    expect(runbook).toMatch(/Accepted residual \(recorded\)/);
  });

  it("F6: the Caddy image is pinned by digest and HSTS is set at the edge", () => {
    expect(compose).toMatch(/image: caddy:2@sha256:[0-9a-f]{64}/);
    expect(caddy).toMatch(/Strict-Transport-Security/);
    // Access logging stays off: no log directive may appear in the site block.
    expect(caddy).not.toMatch(/^\s*log\b/m);
    expect(caddy).toMatch(/Access logging stays OFF/);
  });

  it("F7: the runtime uid/gid and /data ownership are aligned by construction", () => {
    expect(compose).toMatch(/user: "999:999"/);
    expect(cloudInit).toMatch(/install -d -o 999 -g 999 -m 0750 \/data/);
    expect(runbook).toMatch(/stat -c '%u:%g' \/data/);
    expect(runbook).toMatch(/exec relayer id -u/);
  });

  it("F8/OBS-237: pre-traffic gates incl. the real-custody round-trip smoke", () => {
    expect(runbook).toMatch(/## Pre-traffic gates \(OBS-1646 F8 \+ OBS-237 condition\)/);
    expect(runbook).toMatch(/Reconciliation monitor live/);
    expect(runbook).toMatch(/verifyReconciliation round-trip smoke|sign\/verify round trip/);
    expect(runbook).toMatch(/verifyReconciliation\(payload \+ "x", sig\)/);
    expect(runbook).toMatch(/A production publish may not run until this PASS/);
  });
});

describe("OBS-1639 folds: integration-commit requirements carried into the Vultr set", () => {
  const compose = read("deploy/docker-compose.yml");
  const cloudInit = read("deploy/cloud-init.yml");
  const runbook = read("deploy/README.md");
  const envExample = read("relayer/.env.production.example");

  it("F1: RELAYER_PUBLISH_SECRET is in the mandatory secret list and the publish verify carries x-relayer-auth", () => {
    expect(runbook).toMatch(/`RELAYER_PUBLISH_SECRET` \(mandatory in the\n\s+production profile — fail-closed boot without it/);
    expect(runbook).toMatch(/x-relayer-auth/);
    expect(runbook).toMatch(/RELAYER_PUBLISH_SECRET:\?\$?|RELAYER_PUBLISH_SECRET/);
  });

  it("F3: the CORS allow-list is carried into compose (no CORS-closed boot) and reconciled with OBS-789", () => {
    expect(compose).toMatch(/RELAYER_ALLOWED_ORIGINS: "https:\/\/mydaywas\.com"/);
    // The env template agrees with compose (single origin of record).
    expect(envExample).toMatch(/^RELAYER_ALLOWED_ORIGINS=https:\/\/mydaywas\.com$/m);
    expect(envExample).toMatch(/OBS-789 retired app\.mydaywas\.com/);
  });

  it("F5: compose declares the complete non-secret key set; env_file is the only secret mechanism", () => {
    for (const key of [
      "RELAYER_PORT",
      "RELAYER_REQUIRE_TLS",
      "RELAYER_RATE_PER_MIN",
      "RELAYER_DB_PATH",
      "RELAYER_CLIENT_IP_HEADER",
      "RELAYER_ALLOWED_ORIGINS",
      "RELAYER_SUBMITTER",
      "RELAYER_CHAIN_RPC",
      "RELAYER_CHAIN_ID",
      "RELAYER_CHAIN_ADDRESS",
      "RELAYER_EOA_ADDRESS",
      "RELAYER_KMS_PROVIDER",
      "RELAYER_KMS_BLINDER_KEY_ARN",
      "RELAYER_KMS_SIGNER_KEY_ARN",
      "RELAYER_KMS_BLINDER_VERSION",
      "RELAYER_KMS_SIGNER_VERSION",
      "RELAYER_BUILD_REVISION",
    ]) {
      expect(compose).toMatch(new RegExp(`${key}:`));
    }
    // Single env mechanism: compose env_file; NO systemd env drop-in.
    expect(compose).toMatch(/env_file:\s*\n\s+- \/etc\/mydaywas-relayer\/env/);
    expect(cloudInit).not.toMatch(/10-env\.conf/);
    expect(cloudInit).not.toMatch(/mydaywas-relayer\.service\.d/);
    expect(cloudInit).toMatch(/SINGLE/);
  });

  it("F2 supersession is recorded (empty header, not raw passthrough; code default frozen)", () => {
    expect(compose).toMatch(/OBS-1639 F2's "pin x-forwarded-for explicitly" is\n\s+#\s*superseded by the OBS-1640 F1 control/);
  });
});