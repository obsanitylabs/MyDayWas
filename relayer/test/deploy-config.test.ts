/**
 * Deployment-config guards for the relayer.
 *
 * OBS-628 regression guard (browser CORS path): OBS-549 implemented the
 * relayer's exact-origin CORS contract and OBS-603 pointed the diary's
 * transport at `<origin>/v1/signals`, but the reference platform config the
 * deploy runbook points at must actually set `RELAYER_ALLOWED_ORIGINS`. The
 * server defaults to CLOSED when the key is unset/empty, so the beta would
 * ship with every browser preflight answered without
 * `access-control-allow-origin` — the diary's only network call blocked, with
 * both code layers green. These assertions fail on that unpatched config and
 * pass only when the deploy config sets the app origin of record.
 *
 * OBS-794 + OBS-1648 (Vultr reference set): the chosen provider is Vultr
 * Cloud Compute + Block Storage + on-host Caddy TLS edge (board direction
 * OBS-598; Fly.io retired). The reference config of record is
 * `deploy/docker-compose.yml` (+ `deploy/Caddyfile`, `deploy/cloud-init.yml`),
 * re-based on main's relayer (frozen audit pair `b4504c4` + `39c1e54`,
 * OBS-1638 re-entry rule). The guards below keep the CISO-required controls
 * of the OBS-1640 security verdict LANDING and LANDING CORRECTLY:
 *   - R1: the rate-shaping client-IP source is PINNED
 *     (`RELAYER_CLIENT_IP_HEADER=""` in compose — deterministic trusted-last-
 *     hop XFF; the attacker-settable `fly-client-ip` is refused at boot by
 *     the server guard) and Caddy forces `X-Real-Client-IP {remote_host}`.
 *   - R3: the KMS credential binding of record (Roles Anywhere primary,
 *     static-key fallback + rotation runbook) is named in the runbook and
 *     the IAM policy.
 *   - R4: cloud-init carries the host hardening (SSH key-only, no root/
 *     password login, management-CIDR-restricted SSH, ufw 80/443(+udp),
 *     unattended-upgrades) and the runbook carries the patch SLA.
 *   - R5: Caddy access logging stays OFF and the auth-header redaction
 *     requirement is documented.
 *   - R8: the relayer container drops all capabilities, sets
 *     no-new-privileges, mounts a read-only rootfs, and the KMS ops adapter
 *     is provisioned via the read-only host mount.
 *
 * The file assertions are skipped when the deploy docs are not reachable: the
 * production image build uses `context: relayer`, so neither `deploy/` nor
 * `docs/` is in the image build context. The guard is enforced by the repo CI
 * job, where those trees are present (and where the app-level CORS contract is
 * additionally covered by `test/cors.test.ts`).
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, relative, resolve } from "node:path";
import { LocalDevCustody } from "../src/keycustody.ts";
import { createSignalServer } from "../src/server.ts";

const APP_ORIGIN = "https://app.mydaywas.com";
const DENIED_ORIGIN = "https://not-allowed.example.com";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const relayerDir = resolve(repoRoot, "relayer");

const COMPOSE = resolve(repoRoot, "deploy/docker-compose.yml"); // the config of record
const CADDYFILE = resolve(repoRoot, "deploy/Caddyfile");
const CLOUD_INIT = resolve(repoRoot, "deploy/cloud-init.yml");
const DEPLOY_README = resolve(repoRoot, "deploy/README.md");
const DOCKERFILE = resolve(relayerDir, "Dockerfile");
const RELAYER_MANIFEST = resolve(relayerDir, "package.json");
const ROOT_MANIFEST = resolve(repoRoot, "package.json");
const ENV_TEMPLATE = resolve(repoRoot, "relayer/.env.production.example");
const DEPLOY_DOC = resolve(repoRoot, "docs/PRODUCTION-DEPLOYMENT.md");
const IAM_DOC = resolve(repoRoot, "docs/PRODUCTION-IAM.md");
const CHECKLIST_DOC = resolve(repoRoot, "docs/PRODUCTION-CHECKLIST.md");
const DEPLOY_MODEL_DOC = resolve(repoRoot, "docs/PRODUCTION-DEPLOY-MODEL.md");
const CI_WORKFLOW = resolve(repoRoot, ".github/workflows/ci.yml");

// The relayer origin of record (docs/PRODUCTION-DOMAIN-DECISION.md) and the
// zone that serves it. The zone is a Netlify DNS zone — NOT the registrar —
// so the record-creation step must say where the record goes and with which
// managed secret name.
const RELAYER_HOSTNAME = "relayer.mydaywas.com";
const APP_ZONE = "mydaywas.com";
const NETLIFY_DNS_ZONE_ID_PREFIX = "6ad5a320";
const NETLIFY_TOKEN_SECRET_NAME = "netlify-obsanity-token";

// Sentinel: the deploy docs exist only in a full repo checkout (the image
// build copies neither deploy/ nor docs/). Keying the skip on this — rather
// than on the config file itself — keeps the guard SKIPPED inside the image
// while still RUNNING (and failing) against a tree that has the docs but a
// missing or wrong config, which is exactly the regression this catches.
const DEPLOY_DOCS_PRESENT = existsSync(DEPLOY_DOC);
const describeIfDeploy = DEPLOY_DOCS_PRESENT ? describe : describe.skip;

/** Every `KEY: "value"` string entry of the relayer service `environment:` block. */
function composeRelayerEnvironment(compose: string): Record<string, string> {
  const lines = compose.split(/\r?\n/);
  const serviceAt = lines.findIndex((l) => l === "  relayer:");
  expect(serviceAt).toBeGreaterThan(-1);
  const out: Record<string, string> = {};
  let inEnv = false;
  for (let i = serviceAt + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^ {2}[A-Za-z0-9_-]+:/.test(line)) break; // next service / top-level key
    if (/^\s+environment:\s*$/.test(line)) {
      inEnv = true;
      continue;
    }
    if (!inEnv) continue;
    if (line.trim() !== "" && !/^ {6}/.test(line)) inEnv = false; // dedent → block over
    const m = line.match(/^ {6}([A-Z0-9_]+):\s*"([^"]*)"/);
    if (m) out[m[1] ?? ""] = m[2] ?? "";
  }
  return out;
}

/** A `#`-stripped view of a config file (comments carry requirements too). */
function codeLines(path: string): string[] {
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, ""));
}

function fileText(path: string): string {
  return readFileSync(path, "utf8");
}

/**
 * An allow-list entry must be a canonical https origin, not a wildcard/scheme.
 */
function assertExactOrigin(entry: string): void {
  expect(entry).not.toBe("*");
  expect(entry).not.toBe("null");
  expect(entry.startsWith("https://")).toBe(true);
  const url = new URL(entry);
  expect(url.origin).toBe(entry);
  expect(url.pathname).toBe("/");
  expect(url.search).toBe("");
  expect(url.hash).toBe("");
}

async function withServer<T>(
  allowed: string | undefined,
  fn: (port: number) => Promise<T>,
): Promise<T> {
  const prev = process.env.RELAYER_ALLOWED_ORIGINS;
  if (allowed === undefined) delete process.env.RELAYER_ALLOWED_ORIGINS;
  else process.env.RELAYER_ALLOWED_ORIGINS = allowed;
  const custody = new LocalDevCustody();
  const { server } = createSignalServer(custody, {
    kThreshold: 1,
    delayMs: 0,
    requireTls: true,
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return await fn(port);
  } finally {
    server.close();
    server.closeAllConnections?.();
    if (prev === undefined) delete process.env.RELAYER_ALLOWED_ORIGINS;
    else process.env.RELAYER_ALLOWED_ORIGINS = prev;
  }
}

function preflight(port: number, path: string, origin: string) {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
      "x-forwarded-proto": "https",
    },
  });
}

describeIfDeploy(
  "OBS-628: the reference config (deploy/docker-compose.yml) enables the browser CORS path",
  () => {
    const env = () => composeRelayerEnvironment(fileText(COMPOSE));

    it("sets RELAYER_ALLOWED_ORIGINS in the relayer environment to the app origin of record", () => {
      expect(env().RELAYER_ALLOWED_ORIGINS).toBe(APP_ORIGIN);
    });

    it("keeps the value a literal exact-origin list (no wildcard/scheme/path/dup)", () => {
      const raw = env().RELAYER_ALLOWED_ORIGINS ?? "";
      expect(raw.length).toBeGreaterThan(0);
      expect(raw).not.toContain("${");
      expect(raw).not.toContain("<");
      expect(raw).not.toContain("changeme");
      const parts = raw.split(",");
      expect(parts.every((p) => p.trim().length > 0)).toBe(true);
      const entries = parts.map((p) => p.trim());
      expect(new Set(entries).size).toBe(entries.length);
      for (const entry of entries) assertExactOrigin(entry);
    });

    it("does not drift from the production env template", () => {
      const template = fileText(ENV_TEMPLATE);
      const match = template.match(/^RELAYER_ALLOWED_ORIGINS=(.*)$/m);
      expect(match).not.toBeNull();
      expect(match?.[1]?.trim()).toBe(env().RELAYER_ALLOWED_ORIGINS);
    });

    it("is documented in the production deployment record", () => {
      const doc = fileText(DEPLOY_DOC);
      expect(doc).toContain("RELAYER_ALLOWED_ORIGINS");
      expect(doc).toContain(APP_ORIGIN);
    });

    it("answers the deployed origin's preflight and blocks a disallowed origin at runtime", async () => {
      const allowList = env().RELAYER_ALLOWED_ORIGINS ?? "";
      expect(allowList).not.toBe("");
      await withServer(allowList, async (port) => {
        const allowed = await preflight(port, "/v1/signals", APP_ORIGIN);
        expect(allowed.status).toBe(204);
        expect(await allowed.text()).toBe("");
        expect(allowed.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN);
        expect(allowed.headers.get("vary")).toBe("Origin");
        expect(allowed.headers.get("access-control-allow-methods")).toContain("POST");
        expect(allowed.headers.get("access-control-max-age")).toBe("600");

        const denied = await preflight(port, "/v1/signals", DENIED_ORIGIN);
        expect(denied.status).toBe(204);
        expect(denied.headers.get("access-control-allow-origin")).toBeNull();
      });
    });

    it("is CLOSED when the key is dropped (the regression this guard exists to catch)", async () => {
      await withServer(undefined, async (port) => {
        const res = await preflight(port, "/v1/signals", APP_ORIGIN);
        expect(res.status).toBe(204);
        expect(res.headers.get("access-control-allow-origin")).toBeNull();
      });
    });
  },
);

describeIfDeploy(
  "OBS-794: the Fly.io reference is fully retired and the Vultr reference set exists",
  () => {
    it("no fly.toml remains anywhere (replaced by deploy/docker-compose.yml)", () => {
      const skip = new Set(["node_modules", ".git", "dist", "out", "cache", ".paperclip"]);
      const found: string[] = [];
      const walk = (dir: string): void => {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (entry.isDirectory()) {
            if (!skip.has(entry.name)) walk(resolve(dir, entry.name));
          } else if (entry.isFile() && entry.name === "fly.toml") {
            found.push(resolve(dir, entry.name));
          }
        }
      };
      walk(repoRoot);
      expect(found).toEqual([]);
      expect(existsSync(resolve(repoRoot, "deploy/fly.toml"))).toBe(false);
      expect(existsSync(COMPOSE)).toBe(true);
      expect(existsSync(CADDYFILE)).toBe(true);
      expect(existsSync(CLOUD_INIT)).toBe(true);
    });

    it("the runbook + decision records carry no OPERATIVE fly commands (retirement prose excepted)", () => {
      for (const doc of [DEPLOY_README, DEPLOY_MODEL_DOC]) {
        // A line of command context starting with a flyctl subcommand would be
        // an operative step; inline prose mentions of the retired flow are fine.
        expect(fileText(doc)).not.toMatch(/^\s*fly\s+(deploy|launch|secrets|certs|volumes)\b/m);
      }
    });
  },
);

describeIfDeploy(
  "OBS-794 + OBS-1648: the Vultr reference config keeps the decided shape",
  () => {
    const compose = fileText(COMPOSE);
    const env = () => composeRelayerEnvironment(compose);

    it("single relayer service with the durable profile (single-writer topology, CISO OBS-234)", () => {
      expect(compose).toMatch(/^ {2}relayer:$/m);
      expect(compose).not.toMatch(/^ {2,6}deploy:\s*replicas/m);
      expect(env().RELAYER_DB_PATH).toBe("/data/mydaywas-relayer.db");
    });

    it("secrets reach the container ONLY via the root-owned 0600 EnvironmentFile", () => {
      expect(compose).toContain("/etc/mydaywas-relayer/env");
      // No secret VALUES in the public file — only the env_file indirection.
      expect(compose).not.toMatch(/RELAYER_(ALERT_WEBHOOK|EOA_SECRET_KEY|PUBLISH_SECRET):\s*"[^"]+"/);
    });

    it("the image is built from relayer/Dockerfile with the in-build gate, and CI builds the same image", () => {
      expect(compose).toMatch(/context:\s*\.\.\/relayer/);
      const dockerfile = fileText(DOCKERFILE);
      expect(dockerfile).toContain("RUN npm run typecheck && npm test");
      expect(dockerfile).toMatch(/CMD \["node", "--no-warnings", "src\/server\.ts"\]/);
      expect(dockerfile).toContain("HEALTHCHECK");
      const ci = fileText(CI_WORKFLOW);
      expect(ci).toMatch(/context:\s*relayer\b/);
    });

    it("R8 (OBS-1648): the relayer container drops all capabilities, sets no-new-privileges, and runs a read-only rootfs", () => {
      const relayerSection = compose.slice(compose.indexOf("  relayer:"), compose.indexOf("  caddy:"));
      expect(relayerSection).toMatch(/cap_drop:\s*\n\s*-\s*ALL/);
      expect(relayerSection).toMatch(/no-new-privileges:true/);
      expect(relayerSection).toMatch(/read_only:\s*true/);
      expect(relayerSection).toMatch(/tmpfs:[\s\S]*\/tmp/);
    });

    it("R8 (OBS-1648): the KMS ops adapter is provisioned via the read-only host mount and a pinned module path", () => {
      const relayerSection = compose.slice(compose.indexOf("  relayer:"), compose.indexOf("  caddy:"));
      expect(relayerSection).toContain("/opt/relayer/kms-ops:/opt/relayer/kms-ops:ro");
      expect(env().RELAYER_KMS_OPS_MODULE).toBe("/opt/relayer/kms-ops/kms-ops.mjs");
      expect(fileText(DEPLOY_README)).toContain("KMS ops adapter provisioning");
    });

    it("F-AUD-1 (OBS-1648): the relayer uid/gid is pinned to 999 on both the image and host side", () => {
      const dockerfile = fileText(DOCKERFILE);
      expect(dockerfile).toMatch(/groupadd --system --gid 999 relayer/);
      expect(dockerfile).toMatch(/useradd --system --uid 999 --gid relayer/);
      const cloudInit = fileText(CLOUD_INIT);
      expect(cloudInit).toContain("install -d -o 999 -g 999 -m 0750 /data");
      expect(cloudInit).toContain("install -d -o 999 -g 999 -m 0750 /opt/relayer/kms-ops");
      expect(cloudInit).toMatch(/groupadd --system --gid 999 relayer/);
    });

    it("R1 (OBS-1648): compose pins RELAYER_CLIENT_IP_HEADER to the empty string", () => {
      expect(env().RELAYER_CLIENT_IP_HEADER).toBe("");
      expect(fileText(DEPLOY_README)).toContain('RELAYER_CLIENT_IP_HEADER=""');
    });

    it("R1 (OBS-1648): the server boot guard refuses an unset pin and fly-client-ip in production", () => {
      // The behavior guard lives in test/hardening.test.ts; here we assert the
      // guard is part of the shipped server source (no silent regression).
      const server = fileText(resolve(relayerDir, "src/server.ts"));
      expect(server).toContain("clientIpSourceError");
      expect(server).toContain("fly-client-ip");
    });

    it("R1 (OBS-1648): Caddy forces the dedicated client-IP header from the socket peer", () => {
      expect(fileText(CADDYFILE)).toContain("header_up X-Real-Client-IP {remote_host}");
    });

    it("R5 (OBS-1648): Caddy access logging stays OFF and the x-relayer-auth redaction requirement is documented", () => {
      const caddyfile = fileText(CADDYFILE);
      // No operative `log {` directive in the site block (comments excluded).
      expect(codeLines(CADDYFILE).join("\n")).not.toMatch(/^\s*log\s*\{/m);
      expect(caddyfile).toContain("x-relayer-auth");
      expect(caddyfile).toContain("REDACTED");
    });

    it("R4 (OBS-1648): cloud-init hardens the host (SSH key-only, restricted management, ufw 80/443, unattended-upgrades)", () => {
      const init = fileText(CLOUD_INIT);
      expect(init).toContain("PasswordAuthentication no");
      expect(init).toContain("PermitRootLogin no");
      expect(init).toContain("MGMT_CIDR");
      expect(init).toContain("ufw allow 80/tcp");
      expect(init).toContain("ufw allow 443/tcp");
      expect(init).toContain("ufw allow 443/udp");
      expect(init).toContain("ufw --force enable");
      expect(init).toContain("unattended-upgrades");
      // Fail-closed SSH: without the management CIDR, 22 is never opened to all.
      expect(init).not.toMatch(/ufw allow\s+22\/tcp\s*$/m);
    });

    it("R4 (OBS-1648): the runbook carries the patch SLA (OS/Docker/Caddy/node base image)", () => {
      const readme = fileText(DEPLOY_README);
      expect(readme).toContain("Patch SLA");
      expect(readme).toContain("unattended-upgrades");
      expect(readme).toContain("node:24-slim");
      expect(readme).toContain("Caddy");
    });

    it("R3 (OBS-1648): the KMS credential binding of record is named and implemented (Roles Anywhere primary, static fallback + rotation)", () => {
      expect(fileText(IAM_DOC)).toContain("Roles Anywhere");
      expect(fileText(CLOUD_INIT)).toContain("aws_signing_helper");
      expect(fileText(CLOUD_INIT)).toContain("relayer-aws-cred");
      const readme = fileText(DEPLOY_README);
      expect(readme).toContain("Roles Anywhere");
      expect(readme).toContain("static");
      expect(fileText(CHECKLIST_DOC)).toContain("Roles Anywhere");
    });

    it("R2 (OBS-1648): the runbook gates traffic on the boot KMS smoke (fail closed, pre-listener)", () => {
      const readme = fileText(DEPLOY_README);
      expect(readme).toContain("KMS smoke");
      expect(readme).toContain("runKmsSmoke");
    });

    it("R6 (OBS-1648): the checklist incident runbook carries the host-compromise branch", () => {
      const checklist = fileText(CHECKLIST_DOC);
      expect(checklist).toContain("Host-compromise branch");
      expect(checklist).toContain("snapshot");
      expect(checklist).toContain("Chief Auditor");
    });
  },
);

describeIfDeploy(
  "OBS-794 + OBS-701: the runbook provisions the instance, volume, DNS and TLS the config declares",
  () => {
    const runbook = fileText(DEPLOY_README);

    it("has an instance-creation + block-storage-attach step with cloud-init user-data, before deploy", () => {
      expect(runbook).toContain("vultr-cli instance create");
      expect(runbook).toContain("cloud-init.yml");
      expect(runbook).toContain("vultr-cli block-storage create");
      expect(runbook).toContain("vultr-cli block-storage attach");
      const volumeAt = runbook.indexOf("vultr-cli block-storage attach");
      const deployAt = runbook.indexOf("docker compose --file deploy/docker-compose.yml build relayer");
      expect(volumeAt).toBeGreaterThan(-1);
      expect(deployAt).toBeGreaterThan(-1);
      expect(volumeAt).toBeLessThan(deployAt);
    });

    it("has a DNS-record step in the Netlify DNS zone (not the registrar), with healthz verification", () => {
      expect(runbook).toContain(RELAYER_HOSTNAME);
      expect(runbook).toContain("Netlify DNS");
      expect(runbook).toContain(APP_ZONE);
      expect(runbook).toContain(NETLIFY_DNS_ZONE_ID_PREFIX);
      expect(runbook).toContain(NETLIFY_TOKEN_SECRET_NAME);
      expect(runbook).toContain(`${RELAYER_HOSTNAME}/healthz`);
    });

    it("keeps the production deployment record consistent with the Vultr runbook", () => {
      const doc = fileText(DEPLOY_DOC);
      expect(doc).toContain("vultr-cli");
      expect(doc).toContain(RELAYER_HOSTNAME);
      expect(doc).toContain("Netlify DNS");
      expect(doc).toContain(NETLIFY_TOKEN_SECRET_NAME);
    });
  },
);
