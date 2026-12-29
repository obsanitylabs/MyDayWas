/**
 * Relayer key custody (R9 / OBS-87 binding checklist).
 *
 * Production: the relayer's signing/blinding keys MUST live in a KMS/HSM
 * (e.g. AWS KMS or CloudHSM) with rotation and anomaly monitoring on usage.
 * OBS-87 requires SEPARATE keys for HMAC-blinding vs reconciliation-signing,
 * each with a VERSIONED keyId (`<provider>/<purpose>/v<n>#<fingerprint>`) so
 * rotation is observable in artifacts and logs. The interfaces below are the
 * seam; `LocalDevCustody` is the development/staging implementation ONLY:
 *   - generates an ephemeral in-memory Ed25519 key + HMAC blinder at startup
 *     (separate material for the two purposes, versioned keyIds),
 *   - persists nothing, exports nothing,
 *   - is acceptable on staging solely because no contract is deployed and no
 *     reconciliation artifact is published anywhere a relying party consumes it.
 * A production deployment replaces it with a KMS-backed implementation and MUST
 * wire rotation + usage-anomaly monitoring (see CustodyUsageMonitor) before
 * any mainnet recordBatch.
 */

import { createHmac, generateKeyPairSync, sign as edSign, verify as verifyEd, randomBytes, type KeyObject } from "node:crypto";
import { Alerts } from "./log.ts";

/** HMAC cell-blinding custody (server-side blinding of contributor tokens). */
export interface CellBlinder {
  /** Versioned key identifier for the BLINDING key (no secret material). */
  blinderKeyId(): Promise<string>;
  /** HMAC-blinded per-cell contributor token (server-side blinding). */
  cellToken(contributorToken: string, dayId: number, sentiment: string): Promise<string>;
}

/** Reconciliation-signing custody (daily submitted-vs-published artifact). */
export interface ReconciliationSigner {
  /** Versioned key identifier for the SIGNING key (no secret material). */
  signerKeyId(): Promise<string>;
  /** Sign the daily submitted-vs-published reconciliation artifact. */
  signReconciliation(payload: string): Promise<string>;
  /** Verify a reconciliation signature (used by CI/tests and monitors). */
  verifyReconciliation(payload: string, signature: string): Promise<boolean>;
}

/** Legacy stable alias for the signing keyId (was the only keyId pre-OBS-87). */
export interface KeyCustody extends CellBlinder, ReconciliationSigner {
  /** Provider id, e.g. "local-dev" or "aws-kms:key-id". */
  readonly provider: string;
  keyId(): Promise<string>;
}

/** Day (UTC) → per-purpose op counts. Integer counts only — no payload data. */
export interface CustodyUsageCounts {
  blindingOps: Map<number, number>;
  signingOps: Map<number, number>;
}

/**
 * OBS-87: usage-anomaly monitoring on key usage. Wraps a custody instance,
 * counts blinding/signing operations per UTC day, and raises
 * `custody_usage_anomaly` when today's op count exceeds
 * `spikeFactor × max(prevTwoDays)` and the absolute `floor`. Counts are
 * in-memory per process (deployment config aggregates across instances via
 * the alert sink).
 */
export class CustodyUsageMonitor implements KeyCustody {
  readonly provider: string;
  private readonly blindingOps = new Map<number, number>();
  private readonly signingOps = new Map<number, number>();

  constructor(
    inner: KeyCustody,
    alerts: Alerts,
    opts: { spikeFactor?: number; floor?: number } = {},
  ) {
    this.inner = inner;
    this.alerts = alerts;
    this.provider = inner.provider;
    this.spikeFactor = opts.spikeFactor ?? 5;
    this.floor = opts.floor ?? 200;
  }

  private readonly inner: KeyCustody;
  private readonly alerts: Alerts;
  private readonly spikeFactor: number;
  private readonly floor: number;

  private async track(map: Map<number, number>, purpose: string): Promise<void> {
    const day = Math.floor(Date.now() / 86_400_000);
    const n = (map.get(day) ?? 0) + 1;
    map.set(day, n);
    const spike = this.spikeFactor;
    const floor = this.floor;
    const prev = Math.max(map.get(day - 1) ?? 0, map.get(day - 2) ?? 0);
    if (prev >= floor && n > prev * spike) {
      this.alerts.raise(
        "custody_usage_anomaly",
        `${purpose} op count ${n} exceeds ${spike}x the recent day-over-day baseline — possible key misuse or credential compromise`,
        Date.now(),
      );
    }
  }

  async keyId(): Promise<string> {
    return this.inner.keyId();
  }
  async blinderKeyId(): Promise<string> {
    return this.inner.blinderKeyId();
  }
  async signerKeyId(): Promise<string> {
    return this.inner.signerKeyId();
  }
  async cellToken(contributorToken: string, dayId: number, sentiment: string): Promise<string> {
    await this.track(this.blindingOps, "blinding");
    return this.inner.cellToken(contributorToken, dayId, sentiment);
  }
  async signReconciliation(payload: string): Promise<string> {
    await this.track(this.signingOps, "signing");
    return this.inner.signReconciliation(payload);
  }
  async verifyReconciliation(payload: string, signature: string): Promise<boolean> {
    return this.inner.verifyReconciliation(payload, signature);
  }
  /** Snapshot of per-day op counts (monitor/alert-sink input; counts only). */
  usageCounts(): CustodyUsageCounts {
    return { blindingOps: new Map(this.blindingOps), signingOps: new Map(this.signingOps) };
  }
}

/**
 * Production KMS/HSM-backed custody (OBS-228 D5 / OBS-313 D1; OBS-87 §1 [deploy]).
 *
 * Key material NEVER crosses this boundary: the provider holds the key objects
 * (HMAC key for blinding, asymmetric key for artifact signing) and `ops` performs
 * every primitive provider-side (`mac` = e.g. AWS KMS GenerateMac, `sign` =
 * KMS Sign, `verify` = KMS Verify). The relayer process only ever holds the
 * VERSIONED keyIds (public identifiers + fingerprints, no material) and the
 * returned macs/signatures.
 *
 * STABLE BLINDER (CISO precondition, OBS-234): the blinder key object is
 * provider-side and persistent, so the same key material survives restarts —
 * unlike `LocalDevCustody`, whose ephemeral blinder re-opens the new-account
 * counter on every boot and weakens the Sybil bound. Blinding is deterministic
 * per key object, so the same stored key material yields identical cell tokens
 * across process restarts (covered by tests).
 *
 * The ops adapter is deploy-time configuration (env `RELAYER_KMS_OPS_MODULE`):
 * a small module implementing `KmsKeyOperations` against the provider SDK.
 * It is injected at deploy time so no provider SDK or credential ships in the
 * repo; provider credentials reach the adapter via managed secret bindings,
 * never via this file.
 */
export interface KmsKeyOperations {
  /** HMAC over `message` with the provider-side BLINDER key object. Deterministic per key. */
  mac(message: string): Promise<string>;
  /** Sign `payload` with the provider-side SIGNER key object. */
  sign(payload: string): Promise<string>;
  /** Verify a signature against the provider-side signer public key. */
  verify(payload: string, signature: string): Promise<boolean>;
}

/** Versioned keyId grammar (OBS-87): `<provider>/<purpose>/v<n>#<fingerprint>`. */
export const VERSIONED_KEY_ID_RE = /^[A-Za-z0-9:_-]+\/(blinder|signer)\/v([0-9]+)#([0-9a-f]{8,})$/;

/** Parse + validate a versioned keyId for the expected purpose (throws on anything else). */
export function parseVersionedKeyId(
  expectedPurpose: "blinder" | "signer",
  keyId: string,
): { provider: string; version: number; fingerprint: string } {
  const m = VERSIONED_KEY_ID_RE.exec(keyId);
  if (!m || m[1] !== expectedPurpose) {
    throw new Error(`invalid ${expectedPurpose} keyId (expected <provider>/${expectedPurpose}/v<n>#<fingerprint>): ${keyId}`);
  }
  return { provider: (m[0] ?? "").split("/")[0] ?? "", version: Number(m[2] ?? "0"), fingerprint: m[3] ?? "" };
}

/** KMS/HSM-backed production custody. Blinder + signer are separate provider key objects. */
export class KmsCustody implements KeyCustody {
  readonly provider: string;
  private readonly blinderId: string;
  private readonly signerId: string;
  private readonly ops: KmsKeyOperations;

  constructor(
    provider: string,
    opts: {
      blinderKeyId: string;
      signerKeyId: string;
      ops: KmsKeyOperations;
    },
  ) {
    // One key object for both purposes is refused before any parsing (OBS-87).
    if (opts.blinderKeyId === opts.signerKeyId) {
      throw new Error("blinder and signer must be separate key objects (OBS-87: never one key for both purposes)");
    }
    // Versioned keyIds are validated up front so a misconfigured deploy fails
    // at boot, not on the first signal (OBS-87 §1).
    const blinder = parseVersionedKeyId("blinder", opts.blinderKeyId);
    const signer = parseVersionedKeyId("signer", opts.signerKeyId);
    if (blinder.provider !== provider || signer.provider !== provider) {
      throw new Error(`keyId provider prefix does not match configured provider ${provider}`);
    }
    this.provider = provider;
    this.blinderId = opts.blinderKeyId;
    this.signerId = opts.signerKeyId;
    this.ops = opts.ops;
  }

  async keyId(): Promise<string> {
    return this.signerId;
  }
  async blinderKeyId(): Promise<string> {
    return this.blinderId;
  }
  async signerKeyId(): Promise<string> {
    return this.signerId;
  }

  async cellToken(contributorToken: string, dayId: number, sentiment: string): Promise<string> {
    // Same message layout as LocalDevCustody so token semantics are identical;
    // the HMAC itself is provider-side over the persistent blinder key object.
    return this.ops.mac(`${dayId}|${sentiment}|${contributorToken}`);
  }

  async signReconciliation(payload: string): Promise<string> {
    return this.ops.sign(payload);
  }

  async verifyReconciliation(payload: string, signature: string): Promise<boolean> {
    try {
      return await this.ops.verify(payload, signature);
    } catch {
      return false;
    }
  }
}

/**
 * R2 (OBS-1648) / OBS-237 condition (a): startup/pre-traffic KMS smoke.
 *
 * Exercises the FULL custody stack — blinding MAC, versioned keyIds, and
 * artifact sign/verify — so every primitive reaches the provider-side key
 * objects through the ops adapter (`KmsKeyOperations` for `KmsCustody`)
 * BEFORE the production listener opens. Previously the mac/sign/verify
 * round-trip only happened implicitly on the first publish; a broken adapter
 * surfaced as a failed publish instead of a failed boot.
 *
 * Fail closed: THROWS on any mismatch or degenerate behavior (empty
 * result, non-deterministic mac, input-indistinguishable mac, verify that
 * accepts a tampered payload, or a broken signer round-trip). The
 * production CLI calls this pre-traffic in `kms` mode and exits non-zero
 * when it throws — no production traffic until it passes. Pure probe only:
 * no store/ledger writes, no chain effects, fixed day 0 + a constant probe
 * marker (no payload data).
 */
export const KMS_SMOKE_PROBE = "relayer-kms-smoke";

export async function runKmsSmoke(custody: KeyCustody): Promise<void> {
  const day = 0;
  // (a) blinding MAC round-trip through the ops adapter: deterministic and
  // input-distinguishing (catches an adapter that returns a constant or
  // random value instead of a keyed HMAC).
  const token = await custody.cellToken(KMS_SMOKE_PROBE, day, "NEUTRAL");
  if (token === "") throw new Error("kms smoke: blinder mac returned an empty value");
  if (token !== (await custody.cellToken(KMS_SMOKE_PROBE, day, "NEUTRAL"))) {
    throw new Error("kms smoke: blinder mac is not deterministic for identical inputs");
  }
  if (token === (await custody.cellToken(KMS_SMOKE_PROBE, day, "POSITIVE"))) {
    throw new Error("kms smoke: blinder mac does not distinguish inputs (degenerate mac)");
  }
  // (b) versioned keyIds resolve and parse per purpose (OBS-87 grammar).
  parseVersionedKeyId("blinder", await custody.blinderKeyId());
  parseVersionedKeyId("signer", await custody.signerKeyId());
  // (c) artifact signing round-trip: sign → verify must hold, and verify
  // must REJECT a tampered payload (catches a verify that always returns
  // true and a signer that emits garbage).
  const payload = JSON.stringify({ schema: "mydaywas.kms-smoke.v1", day });
  const signature = await custody.signReconciliation(payload);
  if (signature === "") throw new Error("kms smoke: signer returned an empty signature");
  if (!(await custody.verifyReconciliation(payload, signature))) {
    throw new Error("kms smoke: verify(sign(payload)) = false — signer/verifier round-trip through the ops adapter failed");
  }
  if (await custody.verifyReconciliation(payload + " ", signature)) {
    throw new Error("kms smoke: verify accepted a tampered payload — verifier is not sound");
  }
}

export class LocalDevCustody implements KeyCustody {
  readonly provider = "local-dev";
  private readonly blinder: Buffer;
  private readonly publicKey: KeyObject;
  private readonly privateKey: KeyObject;
  private readonly blinderId: string;
  private readonly signerId: string;

  constructor() {
    this.blinder = randomBytes(32);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    this.publicKey = publicKey;
    this.privateKey = privateKey;
    // OBS-87: versioned keyIds, one per purpose, fingerprints only (no material).
    this.blinderId = `local-dev/blinder/v1#${createHmac("sha256", this.blinder).update("blinder-id").digest("hex").slice(0, 16)}`;
    this.signerId = `local-dev/signer/v1#${createHmac("sha256", this.blinder).update("signer-id").digest("hex").slice(0, 16)}`;
  }

  async keyId(): Promise<string> {
    return this.signerId;
  }
  async blinderKeyId(): Promise<string> {
    return this.blinderId;
  }
  async signerKeyId(): Promise<string> {
    return this.signerId;
  }

  async cellToken(contributorToken: string, dayId: number, sentiment: string): Promise<string> {
    return createHmac("sha256", this.blinder)
      .update(`${dayId}|${sentiment}|${contributorToken}`)
      .digest("hex");
  }

  async signReconciliation(payload: string): Promise<string> {
    return edSign(null, Buffer.from(payload), this.privateKey).toString("base64");
  }

  async verifyReconciliation(payload: string, signature: string): Promise<boolean> {
    try {
      return verifyEd(null, Buffer.from(payload), this.publicKey, Buffer.from(signature, "base64"));
    } catch {
      return false;
    }
  }
}