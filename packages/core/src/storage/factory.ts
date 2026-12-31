/**
 * Storage targets: from configuration to a working, checked backend.
 *
 * A tenant's chunk store lives on one primary target and any number of copy
 * targets (docs/ARCHITECTURE.md, Chunk-Store / Backends). A target is either a
 * mounted filesystem (`local`: the Docker volume, an NFS mount) or an
 * S3-compatible bucket (`s3`: Hetzner Object Storage, Garage, Wasabi, Backblaze
 * B2, AWS). This module turns the stored description of a target into a
 * {@link StorageBackend} and answers the questions an operator asks about it:
 *
 *   - validation:  is the addressing well-formed (paths, bucket names, endpoints)?
 *   - opening:     build the backend, with S3 credentials from the secret store
 *   - resolution:  which backends a tenant writes to (primary + copies), with the
 *                  installation default (environment) as the fallback primary
 *   - health:      a write/read/list/delete probe with per-step timings and a
 *                  classified error an operator can act on
 *   - capability:  does the bucket enforce Object Lock (WORM)? A filesystem never does.
 *
 * Nothing here logs or returns credentials; error texts name keys and paths only.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import { access, constants, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  GetObjectLockConfigurationCommand,
  type GetObjectLockConfigurationCommandOutput,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { tenantPrefix } from "../engine/layout.js";
import type { S3CredentialsSecret, SecretReader, StorageTargets } from "../engine/types.js";
import type { StorageBackend } from "./backend.js";
import { parseImmutabilitySettings, withImmutability } from "./immutability.js";
import { LocalStorageBackend } from "./local.js";
import { certificateFingerprint, type NodeCredentials, NodeStorageBackend } from "./node.js";
import { S3StorageBackend } from "./s3.js";
import { S3RetryStrategy } from "./s3-retry.js";
import {
  type WriteOnceFinding,
  type WriteOnceRefusal,
  writeOnceOfConfig,
  writeRefusalCode,
} from "./write-once.js";

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

export type StorageKind = "local" | "s3" | "node";
export type StorageRole = "primary" | "copy";

export const STORAGE_KINDS: readonly StorageKind[] = ["local", "s3", "node"];

/** A mounted filesystem: the Docker volume or an NFS share mounted into the containers. */
export interface LocalStorageLocation {
  readonly kind: "local";
  /** Absolute, normalized directory path (no trailing slash). */
  readonly basePath: string;
}

/** An S3-compatible bucket. */
export interface S3StorageLocation {
  readonly kind: "s3";
  readonly bucket: string;
  /** Key prefix without leading/trailing slashes, or null for the bucket root. */
  readonly prefix: string | null;
  /** Service origin (`https://host[:port]`) for non-AWS services; null for AWS. */
  readonly endpoint: string | null;
  readonly region: string;
  /** Path-style addressing (`endpoint/bucket/key`) instead of virtual-hosted buckets. */
  readonly forcePathStyle: boolean;
}

/**
 * A storage node (docs/STORAGE-NODE.md): the service `restow-store`, reached over HTTPS with a
 * client certificate. Its addressing comes from pairing, never from a form: the address and the
 * node's own certificate, which this instance trusts alone (pinned by its SHA-256).
 */
export interface NodeStorageLocation {
  readonly kind: "node";
  /** `https://host[:port]` of the node. */
  readonly url: string;
  /** The node's certificate (PEM), kept at pairing. */
  readonly certificate: string;
  /** Lowercase hex SHA-256 of the certificate: the node's identity. */
  readonly fingerprint: string;
}

/** Where a target keeps its objects: the validated, normalized addressing of a target. */
export type StorageLocation = LocalStorageLocation | S3StorageLocation | NodeStorageLocation;

/** Region the AWS SDK signs with when none is configured (the S3 default). */
export const DEFAULT_S3_REGION = "us-east-1";

export type StorageConfigField =
  | "kind"
  | "basePath"
  | "bucket"
  | "prefix"
  | "endpoint"
  | "region"
  | "forcePathStyle"
  | "url"
  | "certificate";

/**
 * Why a field was rejected. Short machine reasons: the API returns them as
 * problem details and the UI maps them to translated messages.
 */
export type StorageConfigReason =
  | "required"
  | "type"
  | "too_long"
  | "invalid_characters"
  | "absolute_path"
  | "path_traversal"
  | "root_path"
  | "system_path"
  | "bucket_name"
  | "prefix"
  | "endpoint_url"
  | "endpoint_protocol"
  /** Plain `http://` to a host other than loopback (see {@link endpointTransport}). */
  | "endpoint_insecure"
  | "endpoint_path"
  | "endpoint_credentials"
  | "region"
  /** A storage node's address: `https://host[:port]` only, no path, no credentials. */
  | "node_url"
  /** A storage node's certificate is not a readable PEM certificate. */
  | "certificate"
  | "unknown_kind";

export interface StorageConfigIssue {
  readonly field: StorageConfigField;
  readonly reason: StorageConfigReason;
}

export type StorageLocationValidation =
  | { readonly ok: true; readonly location: StorageLocation }
  | { readonly ok: false; readonly issues: readonly StorageConfigIssue[] };

const MAX_PATH_LENGTH = 1024;
const MAX_PREFIX_LENGTH = 512;

/** C0 control characters and DEL never belong in a path. */
function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Directories a storage target must never point into: the operating system and
 * the Restow installation itself (`/prod` in the runtime image).
 */
const FORBIDDEN_ROOTS = [
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/proc",
  "/prod",
  "/root",
  "/run",
  "/sbin",
  "/sys",
  "/usr",
];

/** S3 bucket naming rules (the strict, DNS-compatible subset every provider accepts). */
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IP_ADDRESS_LIKE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const PREFIX_CHARACTERS = /^[A-Za-z0-9._\-/]+$/;
const REGION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * An optional string field: undefined/null/"" mean "not set" (null). A value of
 * the wrong type is reported and yields undefined, so no second issue follows.
 */
function optionalString(
  config: Record<string, unknown>,
  field: StorageConfigField,
  issues: StorageConfigIssue[],
): string | null | undefined {
  const value = config[field];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    issues.push({ field, reason: "type" });
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** True when `path` is `root` or lies below it (segment-wise, not by string prefix). */
function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

function validateBasePath(
  raw: string | null | undefined,
  issues: StorageConfigIssue[],
): string | null {
  if (raw === undefined) {
    return null;
  }
  if (raw === null) {
    issues.push({ field: "basePath", reason: "required" });
    return null;
  }
  if (raw.length > MAX_PATH_LENGTH) {
    issues.push({ field: "basePath", reason: "too_long" });
    return null;
  }
  if (hasControlCharacters(raw) || raw.includes("\\")) {
    issues.push({ field: "basePath", reason: "invalid_characters" });
    return null;
  }
  if (!raw.startsWith("/") || !isAbsolute(raw)) {
    issues.push({ field: "basePath", reason: "absolute_path" });
    return null;
  }
  const segments = raw.split("/").filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === ".." || segment === ".")) {
    issues.push({ field: "basePath", reason: "path_traversal" });
    return null;
  }
  const normalized = `/${segments.join("/")}`;
  if (normalized === "/") {
    issues.push({ field: "basePath", reason: "root_path" });
    return null;
  }
  if (FORBIDDEN_ROOTS.some((root) => isWithin(normalized, root))) {
    issues.push({ field: "basePath", reason: "system_path" });
    return null;
  }
  return normalized;
}

function validateBucket(
  raw: string | null | undefined,
  issues: StorageConfigIssue[],
): string | null {
  if (raw === undefined) {
    return null;
  }
  if (raw === null) {
    issues.push({ field: "bucket", reason: "required" });
    return null;
  }
  const valid =
    BUCKET_NAME.test(raw) &&
    !raw.includes("..") &&
    !raw.includes(".-") &&
    !raw.includes("-.") &&
    !IP_ADDRESS_LIKE.test(raw);
  if (!valid) {
    issues.push({ field: "bucket", reason: "bucket_name" });
    return null;
  }
  return raw;
}

function validatePrefix(
  raw: string | null | undefined,
  issues: StorageConfigIssue[],
): string | null {
  if (raw === undefined) {
    return null;
  }
  if (raw === null) {
    return null;
  }
  const trimmed = raw.replace(/^\/+|\/+$/g, "");
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > MAX_PREFIX_LENGTH) {
    issues.push({ field: "prefix", reason: "too_long" });
    return null;
  }
  const segments = trimmed.split("/");
  const valid =
    PREFIX_CHARACTERS.test(trimmed) &&
    segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
  if (!valid) {
    issues.push({ field: "prefix", reason: "prefix" });
    return null;
  }
  return trimmed;
}

/**
 * How an S3 endpoint is reached: `https`, plain HTTP on this machine
 * (`loopback_http`: `localhost`, `127.0.0.1`, `[::1]`, nothing leaves the
 * host) or plain HTTP over a network (`insecure_http`: credentials and data
 * travel unencrypted). Null for AWS (no endpoint) and for anything that is
 * not an http(s) URL.
 */
export type EndpointTransport = "https" | "loopback_http" | "insecure_http";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function endpointTransport(endpoint: string | null | undefined): EndpointTransport | null {
  if (!endpoint) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol === "https:") {
    return "https";
  }
  if (url.protocol !== "http:") {
    return null;
  }
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) ? "loopback_http" : "insecure_http";
}

/**
 * S3_ALLOW_INSECURE=true: plain HTTP to any S3 endpoint is accepted, for test
 * and development setups whose object store sits on the compose network
 * (`http://garage:3900`). Never for production (docs/STORAGE.md).
 */
export function insecureS3Allowed(values: Env = process.env): boolean {
  const value = values.S3_ALLOW_INSECURE?.trim().toLowerCase();
  return value === "true" || value === "1";
}

/**
 * True when a location talks plain HTTP over a network without the
 * S3_ALLOW_INSECURE opt-in: a target saved before 0.4.0 required HTTPS. It
 * keeps working (backups must not stop on an upgrade), but the operator is
 * asked to switch it to HTTPS, and it cannot be saved again as it is.
 */
export function endpointNeedsHttps(location: StorageLocation, values: Env = process.env): boolean {
  return (
    location.kind === "s3" &&
    endpointTransport(location.endpoint) === "insecure_http" &&
    !insecureS3Allowed(values)
  );
}

export interface StorageValidationOptions {
  /**
   * Accept plain `http://` to any host. Set when reading addressing that was
   * already saved (a stored target, a saved or environment default), so an
   * upgrade never makes an existing repository unusable; new and changed
   * addressing is validated without it. Defaults to {@link insecureS3Allowed}.
   */
  readonly allowInsecureEndpoint?: boolean;
}

function validateEndpoint(
  raw: string | null | undefined,
  issues: StorageConfigIssue[],
  allowInsecure: boolean,
): string | null {
  if (raw === undefined) {
    return null;
  }
  if (raw === null) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    issues.push({ field: "endpoint", reason: "endpoint_url" });
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    issues.push({ field: "endpoint", reason: "endpoint_protocol" });
    return null;
  }
  if (url.username || url.password) {
    issues.push({ field: "endpoint", reason: "endpoint_credentials" });
    return null;
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    issues.push({ field: "endpoint", reason: "endpoint_path" });
    return null;
  }
  if (!allowInsecure && endpointTransport(url.origin) === "insecure_http") {
    issues.push({ field: "endpoint", reason: "endpoint_insecure" });
    return null;
  }
  return url.origin;
}

function validateRegion(raw: string | null | undefined, issues: StorageConfigIssue[]): string {
  if (raw === null || raw === undefined) {
    return DEFAULT_S3_REGION;
  }
  if (!REGION.test(raw)) {
    issues.push({ field: "region", reason: "region" });
  }
  return raw;
}

function validateForcePathStyle(
  value: unknown,
  endpoint: string | null,
  issues: StorageConfigIssue[],
): boolean {
  if (value === undefined || value === null) {
    // Custom services (Garage, many NAS gateways) expect path style; AWS prefers virtual hosts.
    return endpoint !== null;
  }
  if (typeof value !== "boolean") {
    issues.push({ field: "forcePathStyle", reason: "type" });
    return false;
  }
  return value;
}

/**
 * Validate and normalize the addressing of a target. Unknown keys in `config`
 * (health records, capability detection) are ignored, so a stored row can be
 * passed as is. A stored row is read with `allowInsecureEndpoint` (see
 * {@link StorageValidationOptions}); new or changed addressing without it.
 */
export function validateStorageLocation(
  kind: unknown,
  config: unknown,
  options: StorageValidationOptions = {},
): StorageLocationValidation {
  const allowInsecure = options.allowInsecureEndpoint ?? insecureS3Allowed();
  const issues: StorageConfigIssue[] = [];
  const record = isRecord(config) ? config : {};

  if (kind === "local") {
    const basePath = validateBasePath(optionalString(record, "basePath", issues), issues);
    return basePath !== null && issues.length === 0
      ? { ok: true, location: { kind: "local", basePath } }
      : { ok: false, issues };
  }

  if (kind === "s3") {
    const bucket = validateBucket(optionalString(record, "bucket", issues), issues);
    const prefix = validatePrefix(optionalString(record, "prefix", issues), issues);
    const endpoint = validateEndpoint(
      optionalString(record, "endpoint", issues),
      issues,
      allowInsecure,
    );
    const region = validateRegion(optionalString(record, "region", issues), issues);
    const forcePathStyle = validateForcePathStyle(record.forcePathStyle, endpoint, issues);
    return bucket !== null && issues.length === 0
      ? { ok: true, location: { kind: "s3", bucket, prefix, endpoint, region, forcePathStyle } }
      : { ok: false, issues };
  }

  if (kind === "node") {
    const url = validateNodeUrl(optionalString(record, "url", issues), issues);
    const certificate = validateNodeCertificate(record.certificate, issues);
    return url !== null && certificate !== null && issues.length === 0
      ? { ok: true, location: { kind: "node", url, ...certificate } }
      : { ok: false, issues };
  }

  return { ok: false, issues: [{ field: "kind", reason: "unknown_kind" }] };
}

function validateNodeUrl(
  raw: string | null | undefined,
  issues: StorageConfigIssue[],
): string | null {
  if (raw === undefined) {
    return null;
  }
  if (raw === null) {
    issues.push({ field: "url", reason: "required" });
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    issues.push({ field: "url", reason: "node_url" });
    return null;
  }
  // A node speaks TLS only; plain HTTP is never offered, not even on loopback.
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    issues.push({ field: "url", reason: "node_url" });
    return null;
  }
  return url.origin;
}

const MAX_CERTIFICATE_LENGTH = 16_384;

function validateNodeCertificate(
  raw: unknown,
  issues: StorageConfigIssue[],
): { certificate: string; fingerprint: string } | null {
  if (raw === undefined || raw === null || raw === "") {
    issues.push({ field: "certificate", reason: "required" });
    return null;
  }
  if (typeof raw !== "string") {
    issues.push({ field: "certificate", reason: "type" });
    return null;
  }
  const certificate = raw.trim();
  if (
    certificate.length > MAX_CERTIFICATE_LENGTH ||
    !certificate.startsWith("-----BEGIN CERTIFICATE-----")
  ) {
    issues.push({ field: "certificate", reason: "certificate" });
    return null;
  }
  try {
    return { certificate: `${certificate}\n`, fingerprint: certificateFingerprint(certificate) };
  } catch {
    issues.push({ field: "certificate", reason: "certificate" });
    return null;
  }
}

/** The first characters of a node's fingerprint, as shown next to its address. */
export function shortFingerprint(fingerprint: string): string {
  return fingerprint.slice(0, 16);
}

/** The `storage_targets.config` addressing keys for a location (no credentials, ever). */
export function storageLocationConfig(location: StorageLocation): Record<string, unknown> {
  if (location.kind === "local") {
    return { basePath: location.basePath };
  }
  if (location.kind === "node") {
    return {
      url: location.url,
      certificate: location.certificate,
      fingerprint: location.fingerprint,
    };
  }
  return {
    bucket: location.bucket,
    ...(location.prefix ? { prefix: location.prefix } : {}),
    ...(location.endpoint ? { endpoint: location.endpoint } : {}),
    region: location.region,
    forcePathStyle: location.forcePathStyle,
  };
}

/** A one-line description for logs, audit entries and cards: a path or `s3://bucket/prefix (host)`. */
export function describeStorageLocation(location: StorageLocation): string {
  if (location.kind === "local") {
    return location.basePath;
  }
  if (location.kind === "node") {
    return `node://${new URL(location.url).host} (${shortFingerprint(location.fingerprint)})`;
  }
  const path = location.prefix ? `${location.bucket}/${location.prefix}` : location.bucket;
  const host = location.endpoint ? new URL(location.endpoint).host : "AWS";
  return `s3://${path} (${host})`;
}

function prefixSegmentsOverlap(a: string | null, b: string | null): boolean {
  if (a === null || b === null) {
    return true;
  }
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Whether `next` points at other storage than `current`. Region and addressing
 * style only describe how to talk to the same bucket, so correcting them never
 * moves data; the path, the service (endpoint), the bucket and the prefix do.
 */
export function storageLocationMoves(current: StorageLocation, next: StorageLocation): boolean {
  if (current.kind === "local" && next.kind === "local") {
    return current.basePath !== next.basePath;
  }
  if (current.kind === "s3" && next.kind === "s3") {
    return (
      current.endpoint !== next.endpoint ||
      current.bucket !== next.bucket ||
      current.prefix !== next.prefix
    );
  }
  if (current.kind === "node" && next.kind === "node") {
    // The same node under a new address keeps its data; another node does not.
    return current.fingerprint !== next.fingerprint;
  }
  return true;
}

/**
 * True when two locations share storage: the same place, or one nested inside
 * the other. A copy that overlaps its primary is not an independent copy.
 */
export function storageLocationsOverlap(a: StorageLocation, b: StorageLocation): boolean {
  if (a.kind === "local" && b.kind === "local") {
    return isWithin(a.basePath, b.basePath) || isWithin(b.basePath, a.basePath);
  }
  if (a.kind === "s3" && b.kind === "s3") {
    return (
      (a.endpoint ?? "aws") === (b.endpoint ?? "aws") &&
      a.bucket === b.bucket &&
      prefixSegmentsOverlap(a.prefix, b.prefix)
    );
  }
  if (a.kind === "node" && b.kind === "node") {
    return a.fingerprint === b.fingerprint;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

/** Raised when a target cannot be opened: invalid addressing or unusable credentials. */
export class StorageTargetError extends Error {
  constructor(
    readonly code: "invalid_config" | "credentials_missing" | "credentials_invalid",
    message: string,
    readonly issues: readonly StorageConfigIssue[] = [],
  ) {
    super(message);
    this.name = "StorageTargetError";
  }
}

/** Parse the JSON plaintext of an `s3_credentials` secret. */
export function parseS3CredentialsSecret(raw: string): S3CredentialsSecret {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StorageTargetError("credentials_invalid", "S3 credentials secret is not JSON");
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.accessKeyId !== "string" ||
    typeof parsed.secretAccessKey !== "string" ||
    parsed.accessKeyId.length === 0 ||
    parsed.secretAccessKey.length === 0
  ) {
    throw new StorageTargetError(
      "credentials_invalid",
      "S3 credentials secret lacks accessKeyId/secretAccessKey",
    );
  }
  return {
    accessKeyId: parsed.accessKeyId,
    secretAccessKey: parsed.secretAccessKey,
    ...(typeof parsed.sessionToken === "string" && parsed.sessionToken.length > 0
      ? { sessionToken: parsed.sessionToken }
      : {}),
  };
}

/** Parse the JSON plaintext of a `node_client` secret: this instance's certificate and key for a node. */
export function parseNodeClientSecret(raw: string): NodeCredentials {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new StorageTargetError("credentials_invalid", "node client secret is not JSON");
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.certificate !== "string" ||
    typeof parsed.privateKey !== "string" ||
    parsed.certificate.length === 0 ||
    parsed.privateKey.length === 0
  ) {
    throw new StorageTargetError(
      "credentials_invalid",
      "node client secret lacks certificate/privateKey",
    );
  }
  return { certificate: parsed.certificate, privateKey: parsed.privateKey };
}

/** The plaintext stored for a `node_client` secret. */
export function serializeNodeClientSecret(credentials: NodeCredentials): string {
  return JSON.stringify({
    certificate: credentials.certificate,
    privateKey: credentials.privateKey,
  });
}

/** The plaintext stored for an `s3_credentials` secret. */
export function serializeS3CredentialsSecret(credentials: S3CredentialsSecret): string {
  return JSON.stringify({
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    ...(credentials.sessionToken ? { sessionToken: credentials.sessionToken } : {}),
  });
}

// ---------------------------------------------------------------------------
// Opening targets
// ---------------------------------------------------------------------------

/**
 * `data` clients carry backups (patient: retries, no request deadline, large
 * packs); `probe` clients answer a health check quickly (one attempt, short
 * deadlines) so an unreachable endpoint fails in seconds, not minutes.
 */
export type StorageClientPurpose = "data" | "probe";

const CONNECTION_TIMEOUT_MS = 10_000;
const PROBE_REQUEST_TIMEOUT_MS = 15_000;

/** The retry settings of a `data` client: one strategy per client, so per bucket location. */
function dataRetry(): Pick<S3ClientConfig, "maxAttempts" | "retryStrategy"> {
  const strategy = new S3RetryStrategy();
  return { maxAttempts: strategy.maxAttempts, retryStrategy: strategy };
}

/** The AWS SDK configuration for a bucket location. */
export function s3ClientConfig(
  location: S3StorageLocation,
  credentials: S3CredentialsSecret | undefined,
  purpose: StorageClientPurpose = "data",
): S3ClientConfig {
  return {
    region: location.region,
    // A dotted bucket name cannot be addressed as a host name below the provider's wildcard
    // certificate (`my.bucket.fsn1.your-objectstorage.com`), so it always goes by path.
    forcePathStyle: location.forcePathStyle || location.bucket.includes("."),
    ...(location.endpoint ? { endpoint: location.endpoint } : {}),
    ...(credentials ? { credentials } : {}),
    // A health check fails fast; a data client waits out a provider's brief 503s (s3-retry.ts).
    ...(purpose === "probe" ? { maxAttempts: 1 } : dataRetry()),
    requestHandler: {
      connectionTimeout: CONNECTION_TIMEOUT_MS,
      ...(purpose === "probe" ? { requestTimeout: PROBE_REQUEST_TIMEOUT_MS } : {}),
    },
  };
}

/** A backend together with the checks an operator can run against it. */
export interface OpenedStorageTarget {
  readonly location: StorageLocation;
  readonly backend: StorageBackend;
  /** Write, read, list and delete a small probe object below `keyPrefix`. */
  probe(options: StorageProbeOptions): Promise<StorageProbeResult>;
  /** Whether the target enforces Object Lock (WORM). A filesystem never does. */
  detectObjectLock(now?: () => Date): Promise<ObjectLockCapability>;
}

export interface OpenStorageOptions {
  /** Plaintext S3 credentials; omitted = the SDK's default provider chain. */
  readonly credentials?: S3CredentialsSecret;
  /** This instance's client certificate for a storage node (required for `node`). */
  readonly nodeCredentials?: NodeCredentials;
  readonly purpose?: StorageClientPurpose;
  /** Inject a client (tests); otherwise one is built from the location. */
  readonly s3Client?: S3Client;
  /** Host facts for the local path inspection (tests). */
  readonly host?: HostFacts;
}

/** Build the backend for a validated location. */
export function openStorageLocation(
  location: StorageLocation,
  options: OpenStorageOptions = {},
): OpenedStorageTarget {
  if (location.kind === "local") {
    const backend = new LocalStorageBackend(location.basePath);
    return {
      location,
      backend,
      probe: async (probeOptions) => {
        const started = performance.now();
        const inspection = await inspectLocalPath(location.basePath, {
          requireExisting: probeOptions.requireExistingPath ?? true,
          host: options.host,
        });
        return probeStorageBackend(backend, probeOptions, {
          ...inspection,
          durationMs: elapsed(started),
        });
      },
      detectObjectLock: async (now = () => new Date()) => filesystemObjectLock(now()),
    };
  }

  if (location.kind === "node") {
    if (!options.nodeCredentials) {
      throw new StorageTargetError(
        "credentials_missing",
        "a storage node is opened with this instance's client certificate",
      );
    }
    const backend = new NodeStorageBackend(location, options.nodeCredentials);
    return {
      location,
      backend,
      probe: (probeOptions) => probeStorageBackend(backend, probeOptions),
      detectObjectLock: (now = () => new Date()) => detectNodeObjectLock(backend, now()),
    };
  }

  const client =
    options.s3Client ??
    new S3Client(s3ClientConfig(location, options.credentials, options.purpose ?? "data"));
  const backend = new S3StorageBackend({
    bucket: location.bucket,
    prefix: location.prefix ?? undefined,
    client,
  });
  // Plain HTTP on loopback never leaves the machine; over a network it is
  // only possible for a target saved before 0.4.0 or with S3_ALLOW_INSECURE.
  const insecure = endpointTransport(location.endpoint) === "insecure_http";
  return {
    location,
    backend,
    probe: async (probeOptions) => {
      const result = await probeStorageBackend(backend, probeOptions);
      return insecure ? withWarning(result, "insecure_endpoint") : result;
    },
    detectObjectLock: (now = () => new Date()) =>
      detectS3ObjectLock(client, location.bucket, now()),
  };
}

/** A `storage_targets` row as far as opening it is concerned. */
export interface StorageTargetRecord {
  readonly id: string;
  readonly kind: string;
  readonly config: unknown;
  readonly secretRef: string | null;
  /**
   * `storage_targets.immutability` (storage/immutability.ts): when set, the
   * opened backend locks backup objects and refuses to delete locked ones.
   */
  readonly immutability?: unknown;
}

/**
 * Open a stored target: validate its addressing, read its S3 credentials from
 * the tenant's secret store and build the backend.
 */
export async function openStorageTarget(
  record: StorageTargetRecord,
  secrets: SecretReader,
  options: Omit<OpenStorageOptions, "credentials"> = {},
): Promise<OpenedStorageTarget> {
  // Saved addressing: plain HTTP stays usable (see endpointNeedsHttps).
  const validation = validateStorageLocation(record.kind, record.config, {
    allowInsecureEndpoint: true,
  });
  if (!validation.ok) {
    const fields = validation.issues.map((issue) => `${issue.field}: ${issue.reason}`).join(", ");
    throw new StorageTargetError(
      "invalid_config",
      `storage target ${record.id} has an invalid configuration (${fields})`,
      validation.issues,
    );
  }
  let credentials: S3CredentialsSecret | undefined;
  let nodeCredentials: NodeCredentials | undefined;
  if (validation.location.kind !== "local" && record.secretRef) {
    const raw = await secrets.get(record.secretRef);
    if (raw === null) {
      throw new StorageTargetError(
        "credentials_missing",
        `storage target ${record.id} references a secret that does not exist`,
      );
    }
    if (validation.location.kind === "s3") {
      credentials = parseS3CredentialsSecret(raw);
    } else {
      nodeCredentials = parseNodeClientSecret(raw);
    }
  }
  const opened = openStorageLocation(validation.location, {
    ...options,
    credentials,
    nodeCredentials,
  });
  const settings = parseImmutabilitySettings(record.immutability);
  return settings
    ? { ...opened, backend: withImmutability(opened.backend, settings, { targetId: record.id }) }
    : opened;
}

// ---------------------------------------------------------------------------
// Installation default and per-tenant resolution
// ---------------------------------------------------------------------------

/** The installation-wide storage from the environment, used by tenants without a primary target. */
export interface InstallationDefaultStorage {
  readonly primary: StorageLocation;
  /** Credentials for an S3 primary from S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY. */
  readonly credentials: S3CredentialsSecret | undefined;
  /** STORAGE_COPY_LOCAL_PATH, a mounted share every default write is copied to. */
  readonly copy: LocalStorageLocation | null;
}

type Env = Readonly<Record<string, string | undefined>>;

function env(values: Env, name: string): string | undefined {
  const value = values[name]?.trim();
  return value ? value : undefined;
}

function requireValid(kind: StorageKind, config: Record<string, unknown>, variable: string) {
  // The environment is the operator's existing configuration: an S3_ENDPOINT
  // over plain HTTP keeps working after an upgrade and is reported instead
  // (endpointNeedsHttps, docs/STORAGE.md).
  const validation = validateStorageLocation(kind, config, { allowInsecureEndpoint: true });
  if (!validation.ok) {
    const fields = validation.issues.map((issue) => `${issue.field}: ${issue.reason}`).join(", ");
    throw new StorageTargetError("invalid_config", `${variable} is invalid (${fields})`);
  }
  return validation.location;
}

/**
 * STORAGE_COPY_LOCAL_PATH, the mounted share every write to the installation
 * default is copied to, or null when it is not set. It belongs to the server
 * (a mount), so it comes from the environment even when the default itself is
 * configured in the web UI (installation-default.ts).
 */
export function environmentDefaultCopy(values: Env = process.env): LocalStorageLocation | null {
  const copyPath = env(values, "STORAGE_COPY_LOCAL_PATH");
  return copyPath
    ? (requireValid(
        "local",
        { basePath: copyPath },
        "STORAGE_COPY_LOCAL_PATH",
      ) as LocalStorageLocation)
    : null;
}

/**
 * Read the installation default exactly as the worker does: STORAGE_TARGET
 * (`local` | `s3`, default local), STORAGE_LOCAL_PATH (default /data/chunks),
 * S3_* and the optional STORAGE_COPY_LOCAL_PATH.
 */
export function installationDefaultStorage(values: Env = process.env): InstallationDefaultStorage {
  const target = env(values, "STORAGE_TARGET") ?? "local";
  if (target !== "local" && target !== "s3") {
    throw new StorageTargetError(
      "invalid_config",
      `STORAGE_TARGET must be "local" or "s3", got "${target}"`,
    );
  }
  const copy = environmentDefaultCopy(values);

  if (target === "local") {
    return {
      primary: requireValid(
        "local",
        { basePath: env(values, "STORAGE_LOCAL_PATH") ?? "/data/chunks" },
        "STORAGE_LOCAL_PATH",
      ),
      credentials: undefined,
      copy,
    };
  }

  const accessKeyId = env(values, "S3_ACCESS_KEY_ID");
  const secretAccessKey = env(values, "S3_SECRET_ACCESS_KEY");
  return {
    primary: requireValid(
      "s3",
      {
        bucket: env(values, "S3_BUCKET"),
        prefix: env(values, "S3_PREFIX"),
        endpoint: env(values, "S3_ENDPOINT"),
        region: env(values, "S3_REGION"),
        forcePathStyle: (env(values, "S3_FORCE_PATH_STYLE") ?? "true").toLowerCase() !== "false",
      },
      "S3_BUCKET/S3_ENDPOINT/S3_PREFIX/S3_REGION",
    ),
    credentials: accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
    copy,
  };
}

/** Open the installation default targets. */
export function openInstallationDefault(
  defaults: InstallationDefaultStorage,
  purpose: StorageClientPurpose = "data",
): { readonly primary: OpenedStorageTarget; readonly copy: OpenedStorageTarget | null } {
  return {
    primary: openStorageLocation(defaults.primary, { credentials: defaults.credentials, purpose }),
    copy: defaults.copy ? openStorageLocation(defaults.copy, { purpose }) : null,
  };
}

/** A `storage_targets` row as far as resolution is concerned. */
export interface StorageTargetRow extends StorageTargetRecord {
  readonly role: string;
  readonly name?: string | null;
}

/** What a run records as its target when that is the installation default (no row of its own). */
export const INSTALLATION_DEFAULT_TARGET_ID = "installation_default";

/** One opened target of a tenant, by the id a run records for it (docs/STORAGE.md). */
export interface ResolvedStorageTarget {
  /** The row id, {@link INSTALLATION_DEFAULT_TARGET_ID}, or `installation_default:copy:<n>`. */
  readonly id: string;
  readonly name: string | null;
  readonly role: "primary" | "copy" | "previous";
  readonly backend: StorageBackend;
  /**
   * The target's last probe found it write-once (write-once.ts): nothing on it is deleted,
   * overwritten or moved. False when it was not, or never probed since 0.5.0.
   */
  readonly writeOnce?: boolean;
}

/** Whether a `storage_targets` row's last probe found it write-once. */
export function rowWriteOnce(row: Pick<StorageTargetRecord, "config">): boolean {
  return writeOnceOfConfig(row.config)?.writeOnce === true;
}

export interface ResolvedStorageTargets extends StorageTargets {
  /** True when the primary is the installation default (the tenant has no primary row). */
  readonly usesInstallationDefault: boolean;
  /**
   * Retired primary targets a storage migration replaced (`role: "previous"`,
   * see docs/STORAGE.md): read-only fallbacks for restore, verify and
   * download, so a snapshot that still lives only there stays restorable
   * until retention removes it. Never part of {@link StorageTargets.copies},
   * so the write path (new packs, manifests, wrapped keys) never reaches one.
   */
  readonly previous: readonly StorageBackend[];
  /**
   * Every target above with the id a run records for it (`pve_runs.storage_target`): the
   * primary first, then the copies and the retired targets in row order. A retired
   * installation default appears under {@link INSTALLATION_DEFAULT_TARGET_ID}.
   */
  readonly targets: readonly ResolvedStorageTarget[];
  /** The id of the primary: its row id, or {@link INSTALLATION_DEFAULT_TARGET_ID}. */
  readonly primaryTarget: string;
}

/** The backend a run recorded (`storage_target`), or null when the tenant has no such target. */
export function storageTargetById(
  resolved: Pick<ResolvedStorageTargets, "targets">,
  id: string,
): StorageBackend | null {
  return resolved.targets.find((target) => target.id === id)?.backend ?? null;
}

/**
 * The backends a tenant writes to. The tenant's primary row wins; without one
 * the installation default is the primary (and its configured copy applies).
 * Copy rows always apply, so an offsite copy can be added to a tenant that
 * still lives on the installation default. Rows are used in the given order
 * (callers pass them by creation time, so copy indexes are stable).
 *
 * A `previous` row is opened read-only into {@link ResolvedStorageTargets.previous}
 * instead: the retired primary of a completed storage migration (docs/
 * STORAGE.md). Its `kind` is `installation_default` when the tenant's primary
 * was the environment default before the migration retired it (the row itself
 * carries no addressing); such a row opens to `defaults.primary` exactly as an
 * absent primary row does above, so it keeps working even if the environment's
 * S3 credentials rotate (the same secret-free config that made it usable as
 * the primary before).
 */
export async function resolveStorageTargets(
  rows: readonly StorageTargetRow[],
  options: {
    readonly secrets: SecretReader;
    /**
     * The installation default: fixed targets, or a function that resolves
     * them (the environment, or the default saved in the web UI, see
     * installation-default.ts), called at most once and only when needed.
     */
    readonly defaults: StorageTargets | (() => StorageTargets | Promise<StorageTargets>);
    /**
     * Whether the installation default's last probe found it write-once
     * (`settings.default_storage_write_once`); asked only when the default is one of the
     * tenant's targets. Without it the default counts as not write-once.
     */
    readonly defaultWriteOnce?: () => Promise<boolean>;
  },
): Promise<ResolvedStorageTargets> {
  const primaryRow = rows.find((row) => row.role === "primary");
  const copies: StorageBackend[] = [];
  const previous: StorageBackend[] = [];
  let primary: StorageBackend;
  // Resolved once, lazily: most tenants have a primary row and no `previous`
  // one, so the default (and its S3 credentials) need not be read at all.
  let defaultsCache: StorageTargets | undefined;
  const defaults = async (): Promise<StorageTargets> => {
    if (!defaultsCache) {
      defaultsCache =
        typeof options.defaults === "function" ? await options.defaults() : options.defaults;
    }
    return defaultsCache;
  };
  let defaultWriteOnceCache: boolean | undefined;
  const defaultWriteOnce = async (): Promise<boolean> => {
    if (defaultWriteOnceCache === undefined) {
      defaultWriteOnceCache = options.defaultWriteOnce
        ? await options.defaultWriteOnce().catch(() => false)
        : false;
    }
    return defaultWriteOnceCache;
  };
  const targets: ResolvedStorageTarget[] = [];
  if (primaryRow) {
    primary = (await openStorageTarget(primaryRow, options.secrets)).backend;
    targets.push({
      id: primaryRow.id,
      name: primaryRow.name ?? null,
      role: "primary",
      backend: primary,
      writeOnce: rowWriteOnce(primaryRow),
    });
  } else {
    const resolved = await defaults();
    primary = resolved.primary;
    copies.push(...resolved.copies);
    targets.push({
      id: INSTALLATION_DEFAULT_TARGET_ID,
      name: null,
      role: "primary",
      backend: primary,
      writeOnce: await defaultWriteOnce(),
    });
    resolved.copies.forEach((backend, index) => {
      targets.push({
        id: `${INSTALLATION_DEFAULT_TARGET_ID}:copy:${index}`,
        name: null,
        role: "copy",
        backend,
      });
    });
  }
  for (const row of rows) {
    if (row.role === "copy") {
      const backend = (await openStorageTarget(row, options.secrets)).backend;
      copies.push(backend);
      targets.push({
        id: row.id,
        name: row.name ?? null,
        role: "copy",
        backend,
        writeOnce: rowWriteOnce(row),
      });
    } else if (row.role === "previous") {
      const retiredDefault = row.kind === "installation_default";
      const backend = retiredDefault
        ? (await defaults()).primary
        : (await openStorageTarget(row, options.secrets)).backend;
      previous.push(backend);
      targets.push({
        id: retiredDefault ? INSTALLATION_DEFAULT_TARGET_ID : row.id,
        name: row.name ?? null,
        role: "previous",
        backend,
        writeOnce: retiredDefault ? await defaultWriteOnce() : rowWriteOnce(row),
      });
    }
  }
  return {
    primary,
    copies,
    previous,
    usesInstallationDefault: primaryRow === undefined,
    targets,
    primaryTarget: primaryRow ? primaryRow.id : INSTALLATION_DEFAULT_TARGET_ID,
  };
}

// ---------------------------------------------------------------------------
// Errors an operator can act on
// ---------------------------------------------------------------------------

export type StorageErrorCode =
  | "path_missing"
  | "not_a_directory"
  | "not_writable"
  | "no_space"
  | "access_denied"
  | "invalid_credentials"
  | "bucket_missing"
  | "wrong_region"
  | "unreachable"
  | "tls"
  | "timeout"
  | "integrity"
  | "unknown";

const LOCAL_CODES: Record<string, StorageErrorCode> = {
  ENOENT: "path_missing",
  ENOTDIR: "not_a_directory",
  EISDIR: "not_a_directory",
  EACCES: "not_writable",
  EPERM: "not_writable",
  EROFS: "not_writable",
  ENOSPC: "no_space",
  EDQUOT: "no_space",
};

const NETWORK_CODES: Record<string, StorageErrorCode> = {
  ENOTFOUND: "unreachable",
  EAI_AGAIN: "unreachable",
  ECONNREFUSED: "unreachable",
  ECONNRESET: "unreachable",
  EHOSTUNREACH: "unreachable",
  ENETUNREACH: "unreachable",
  EPIPE: "unreachable",
  ETIMEDOUT: "timeout",
  ESOCKETTIMEDOUT: "timeout",
  CERT_HAS_EXPIRED: "tls",
  DEPTH_ZERO_SELF_SIGNED_CERT: "tls",
  SELF_SIGNED_CERT_IN_CHAIN: "tls",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "tls",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "tls",
  ERR_TLS_CERT_ALTNAME_INVALID: "tls",
  EPROTO: "tls",
  ERR_NODE_CERTIFICATE: "tls",
};

const S3_NAMES: Record<string, StorageErrorCode> = {
  AccessDenied: "access_denied",
  Forbidden: "access_denied",
  AllAccessDisabled: "access_denied",
  InvalidAccessKeyId: "invalid_credentials",
  SignatureDoesNotMatch: "invalid_credentials",
  InvalidToken: "invalid_credentials",
  ExpiredToken: "invalid_credentials",
  CredentialsProviderError: "invalid_credentials",
  NoSuchBucket: "bucket_missing",
  PermanentRedirect: "wrong_region",
  AuthorizationHeaderMalformed: "wrong_region",
  IllegalLocationConstraintException: "wrong_region",
  TimeoutError: "timeout",
  RequestTimeout: "timeout",
  RequestTimeoutException: "timeout",
  StorageProbeTimeout: "timeout",
  StorageIntegrityError: "integrity",
  QuotaExceeded: "no_space",
  StorageFull: "no_space",
  XMinioStorageFull: "no_space",
  InsufficientStorage: "no_space",
  // A storage node's answers (agent/internal/store/server.go).
  not_paired: "access_denied",
  read_only: "access_denied",
  no_space: "no_space",
};

interface ErrorShape {
  name?: unknown;
  code?: unknown;
  Code?: unknown;
  cause?: unknown;
  $metadata?: { httpStatusCode?: number };
}

function errorChain(error: unknown): ErrorShape[] {
  const chain: ErrorShape[] = [];
  let current: unknown = error;
  while (isRecord(current) && chain.length < 5) {
    chain.push(current as ErrorShape);
    current = (current as ErrorShape).cause;
  }
  return chain;
}

/** Map a thrown value from a backend onto a code the UI explains. */
export function classifyStorageError(error: unknown): StorageErrorCode {
  for (const shape of errorChain(error)) {
    for (const candidate of [shape.code, shape.Code, shape.name]) {
      if (typeof candidate !== "string") {
        continue;
      }
      const code = S3_NAMES[candidate] ?? NETWORK_CODES[candidate] ?? LOCAL_CODES[candidate];
      if (code) {
        return code;
      }
    }
  }
  const status = errorChain(error)[0]?.$metadata?.httpStatusCode;
  if (status === 301 || status === 307) {
    return "wrong_region";
  }
  if (status === 401 || status === 403) {
    return "access_denied";
  }
  return "unknown";
}

const MAX_ERROR_LENGTH = 300;

/** A short diagnostic for the operator. Backend messages name keys and paths, never credentials. */
export function describeStorageError(error: unknown): string {
  const message =
    error instanceof Error && error.message.length > 0
      ? error.message
      : isRecord(error) && typeof error.name === "string"
        ? error.name
        : String(error);
  return message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH)}…` : message;
}

// ---------------------------------------------------------------------------
// Local path inspection
// ---------------------------------------------------------------------------

/** Facts about the machine the process runs on (injectable for tests). */
export interface HostFacts {
  /** Running inside a container (Docker/Podman). */
  readonly inContainer: boolean;
  /** Device id of the root filesystem (`stat("/").dev`). */
  readonly rootDevice: number;
}

async function currentHost(): Promise<HostFacts> {
  return {
    inContainer: existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
    rootDevice: (await stat("/")).dev,
  };
}

export interface LocalPathInspection {
  readonly ok: boolean;
  readonly errorCode: StorageErrorCode | null;
  readonly error: string | null;
  /**
   * The directory is on the container's own root filesystem rather than a
   * volume or mount: its data disappears when the container is recreated.
   */
  readonly ephemeral: boolean;
  /** How long the inspection took, when the caller measured it. */
  readonly durationMs?: number;
}

/**
 * Check a local target's directory before writing to it: it must exist (a
 * missing mount must not silently become a directory inside the container),
 * be a directory and be writable.
 */
export async function inspectLocalPath(
  basePath: string,
  options: { readonly requireExisting?: boolean; readonly host?: HostFacts } = {},
): Promise<LocalPathInspection> {
  const host = options.host ?? (await currentHost());
  let info: Stats;
  try {
    info = await stat(basePath);
  } catch (error) {
    if (classifyStorageError(error) === "path_missing" && options.requireExisting === false) {
      return { ok: true, errorCode: null, error: null, ephemeral: false };
    }
    return {
      ok: false,
      errorCode: classifyStorageError(error),
      error: describeStorageError(error),
      ephemeral: false,
    };
  }
  const ephemeral = host.inContainer && info.dev === host.rootDevice;
  if (!info.isDirectory()) {
    return {
      ok: false,
      errorCode: "not_a_directory",
      error: `${basePath} is not a directory`,
      ephemeral,
    };
  }
  try {
    await access(basePath, constants.W_OK | constants.R_OK);
  } catch (error) {
    return {
      ok: false,
      errorCode: "not_writable",
      error: describeStorageError(error),
      ephemeral,
    };
  }
  return { ok: true, errorCode: null, error: null, ephemeral };
}

// ---------------------------------------------------------------------------
// Health probe
// ---------------------------------------------------------------------------

export type StorageProbeStep = "location" | "write" | "read" | "list" | "delete";

/** Findings that do not fail the probe but that an operator must know about. */
export type StorageProbeWarning =
  /** A local directory on the container's root filesystem (lost on recreate). */
  | "ephemeral_path"
  /**
   * An S3 endpoint over plain HTTP to another host: credentials and data
   * travel unencrypted (a target saved before 0.4.0, or S3_ALLOW_INSECURE).
   */
  | "insecure_endpoint"
  /** The probe object could not be removed again. */
  | "cleanup_failed"
  /**
   * The storage refuses to overwrite or delete what it holds (write-once, write-once.ts): no
   * retention, lock files stay, a new restic chain goes to a fresh prefix.
   */
  | "write_once";

export interface StorageProbeStepResult {
  readonly step: StorageProbeStep;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly errorCode: StorageErrorCode | null;
  readonly error: string | null;
}

export interface StorageProbeResult {
  readonly ok: boolean;
  readonly checkedAt: string;
  /** Wall time of the whole probe. */
  readonly durationMs: number;
  readonly steps: readonly StorageProbeStepResult[];
  readonly failedStep: StorageProbeStep | null;
  readonly errorCode: StorageErrorCode | null;
  readonly error: string | null;
  readonly warnings: readonly StorageProbeWarning[];
  /**
   * Whether the storage refused to overwrite or delete the probe object (write-once.ts). Null
   * when the probe did not get that far (an earlier step failed), and in probes recorded
   * before 0.5.0.
   */
  readonly writeOnce?: WriteOnceFinding | null;
}

export interface StorageProbeOptions {
  /** Where the probe object goes, ending in `/` (see {@link storageProbePrefix}). */
  readonly keyPrefix: string;
  /** Local targets: fail when the directory does not exist yet (default true). */
  readonly requireExistingPath?: boolean;
  /** Deadline per step (default 15 s). */
  readonly stepTimeoutMs?: number;
  readonly now?: () => Date;
}

/** The probe area of a tenant: `tenants/<tid>/probes/`. */
export function storageProbePrefix(tenantId: string): string {
  return `${tenantPrefix(tenantId)}probes/`;
}

/**
 * The probe area of the installation itself (a test of the default storage
 * that belongs to no tenant): `installation/probes/`. It never overlaps a
 * tenant's area, so the probe object cannot be mistaken for tenant data.
 */
export function installationProbePrefix(): string {
  return "installation/probes/";
}

const DEFAULT_STEP_TIMEOUT_MS = 15_000;
const PROBE_PAYLOAD_BYTES = 256;

class StorageProbeTimeout extends Error {
  constructor(step: StorageProbeStep, ms: number) {
    super(`${step} did not complete within ${ms} ms`);
    this.name = "StorageProbeTimeout";
  }
}

class StorageIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageIntegrityError";
  }
}

async function timed<T>(
  step: StorageProbeStep,
  timeoutMs: number,
  action: () => Promise<T>,
): Promise<{ result: StorageProbeStepResult; value: T | undefined }> {
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StorageProbeTimeout(step, timeoutMs)), timeoutMs);
  });
  try {
    const value = await Promise.race([action(), deadline]);
    return {
      result: { step, ok: true, durationMs: elapsed(started), errorCode: null, error: null },
      value,
    };
  } catch (error) {
    return {
      result: {
        step,
        ok: false,
        durationMs: elapsed(started),
        errorCode: classifyStorageError(error),
        error: describeStorageError(error),
      },
      value: undefined,
    };
  } finally {
    clearTimeout(timer);
  }
}

function elapsed(started: number): number {
  return Math.round(performance.now() - started);
}

function withWarning(result: StorageProbeResult, warning: StorageProbeWarning): StorageProbeResult {
  return result.warnings.includes(warning)
    ? result
    : { ...result, warnings: [...result.warnings, warning] };
}

/**
 * Prove a target works end to end: write a small random object, read it back
 * byte for byte, find it in a listing, delete it and confirm it is gone. Stops
 * at the first failing step (after trying to clean up what it wrote).
 */
export async function probeStorageBackend(
  backend: StorageBackend,
  options: StorageProbeOptions,
  localPath?: LocalPathInspection,
): Promise<StorageProbeResult> {
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const checkedAt = now().toISOString();
  const started = performance.now();
  const steps: StorageProbeStepResult[] = [];
  const warnings: StorageProbeWarning[] = localPath?.ephemeral ? ["ephemeral_path"] : [];

  const finish = (): StorageProbeResult => {
    const failed = steps.find((step) => !step.ok) ?? null;
    return {
      ok: failed === null,
      checkedAt,
      durationMs: elapsed(started),
      steps,
      failedStep: failed?.step ?? null,
      errorCode: failed?.errorCode ?? null,
      error: failed?.error ?? null,
      warnings,
    };
  };

  if (localPath) {
    steps.push({
      step: "location",
      ok: localPath.ok,
      durationMs: localPath.durationMs ?? 0,
      errorCode: localPath.errorCode,
      error: localPath.error,
    });
    if (!localPath.ok) {
      return finish();
    }
  }

  const key = `${options.keyPrefix}${randomUUID()}`;
  const payload = randomBytes(PROBE_PAYLOAD_BYTES);

  const write = await timed("write", timeoutMs, () => backend.put(key, payload));
  steps.push(write.result);
  if (!write.result.ok) {
    return finish();
  }

  const cleanUp = async () => {
    const removed = await timed("delete", timeoutMs, () => backend.delete(key));
    if (!removed.result.ok) {
      warnings.push("cleanup_failed");
    }
  };

  const read = await timed("read", timeoutMs, async () => {
    const bytes = await backend.get(key);
    if (!bytes.equals(payload)) {
      throw new StorageIntegrityError(`${key} read back ${bytes.length} bytes that differ`);
    }
  });
  steps.push(read.result);
  if (!read.result.ok) {
    await cleanUp();
    return finish();
  }

  const list = await timed("list", timeoutMs, async () => {
    const keys = await backend.list(options.keyPrefix);
    if (!keys.includes(key)) {
      throw new StorageIntegrityError(`${key} is missing from the listing of ${options.keyPrefix}`);
    }
  });
  steps.push(list.result);
  if (!list.result.ok) {
    await cleanUp();
    return finish();
  }

  // Write-once (write-once.ts): overwrite the probe object, then delete it. A refusal of either
  // is no failure of the probe: such a target takes backups, it only keeps everything.
  const refused: WriteOnceRefusal[] = [];
  let refusalCode: string | null = null;
  const replacement = randomBytes(PROBE_PAYLOAD_BYTES);
  const overwrite = await timed("write", timeoutMs, async () => {
    try {
      await backend.put(key, replacement);
    } catch (error) {
      const code = writeRefusalCode(error);
      if (code === null) {
        throw error;
      }
      return code;
    }
    // Accepted, but the old content stayed: a share that keeps the first version.
    return (await backend.get(key)).equals(replacement) ? null : "ignored";
  });
  if (overwrite.value) {
    refused.push("overwrite");
    refusalCode = overwrite.value;
  }

  const remove = await timed("delete", timeoutMs, async () => {
    try {
      await backend.delete(key);
    } catch (error) {
      const code = writeRefusalCode(error);
      if (code === null) {
        throw error;
      }
      refused.push("delete");
      refusalCode ??= code;
      return;
    }
    if ((await backend.head(key)) !== null) {
      throw new StorageIntegrityError(`${key} still exists after deletion`);
    }
  });
  steps.push(remove.result);
  const writeOnce: WriteOnceFinding = {
    writeOnce: refused.length > 0,
    refused,
    code: refusalCode,
    checkedAt,
  };
  if (writeOnce.writeOnce) {
    warnings.push("write_once");
  }
  return { ...finish(), writeOnce };
}

// ---------------------------------------------------------------------------
// Object Lock (WORM) capability
// ---------------------------------------------------------------------------

export type ObjectLockStatus = "enabled" | "disabled" | "unsupported" | "unknown";

export interface ObjectLockCapability {
  readonly status: ObjectLockStatus;
  /** Default retention mode of the bucket, when one is configured. */
  readonly mode: "GOVERNANCE" | "COMPLIANCE" | null;
  readonly defaultRetentionDays: number | null;
  readonly defaultRetentionYears: number | null;
  /**
   * `filesystem`: a mounted filesystem cannot enforce immutability;
   * `provider`: the S3 service does not implement Object Lock;
   * `access_denied` / `error`: the capability could not be determined.
   */
  readonly reason: "filesystem" | "provider" | "access_denied" | "error" | null;
  readonly detail: string | null;
  readonly checkedAt: string;
}

/** The minimal S3 client surface the detection needs (an S3Client, or a fake in tests). */
export interface S3CommandSender {
  send(
    command: GetObjectLockConfigurationCommand,
  ): Promise<GetObjectLockConfigurationCommandOutput>;
}

function capability(
  status: ObjectLockStatus,
  at: Date,
  extra: Partial<Omit<ObjectLockCapability, "status" | "checkedAt">> = {},
): ObjectLockCapability {
  return {
    status,
    mode: extra.mode ?? null,
    defaultRetentionDays: extra.defaultRetentionDays ?? null,
    defaultRetentionYears: extra.defaultRetentionYears ?? null,
    reason: extra.reason ?? null,
    detail: extra.detail ?? null,
    checkedAt: at.toISOString(),
  };
}

/**
 * A storage node enforces its own minimum lock on backup data (docs/STORAGE-NODE.md, section 4),
 * with the node's minimum as the default retention. Only the hardened appliance (`iso`) holds
 * against its own host, like a bucket in COMPLIANCE mode; a node in a container or as a plain
 * program is separate storage whose host can still delete (section 8.1), shown like GOVERNANCE.
 * So is an appliance whose service found at its start that it can write outside its data area
 * (section 8, `confined: false`).
 */
export async function detectNodeObjectLock(
  backend: Pick<NodeStorageBackend, "state">,
  at: Date = new Date(),
): Promise<ObjectLockCapability> {
  try {
    const state = await backend.state();
    return capability("enabled", at, {
      mode: state.delivery === "iso" && state.confined !== false ? "COMPLIANCE" : "GOVERNANCE",
      defaultRetentionDays: Math.ceil(state.minLockSeconds / 86_400),
    });
  } catch (error) {
    const code = classifyStorageError(error);
    return capability("unknown", at, {
      reason: code === "access_denied" ? "access_denied" : "error",
      detail: describeStorageError(error),
    });
  }
}

/** A filesystem has no hardware WORM: the honest answer for every local target. */
export function filesystemObjectLock(at: Date): ObjectLockCapability {
  return capability("unsupported", at, { reason: "filesystem" });
}

const NOT_CONFIGURED = new Set([
  "ObjectLockConfigurationNotFoundError",
  "NoSuchObjectLockConfiguration",
]);
const NOT_IMPLEMENTED = new Set(["NotImplemented", "MethodNotAllowed", "UnsupportedOperation"]);

/**
 * Ask the bucket for its Object Lock configuration. Object Lock can only be
 * enabled when a bucket is created, so the answer is stable; it is recorded
 * with the target and decides whether the archive may call the target WORM.
 */
export async function detectS3ObjectLock(
  client: S3CommandSender,
  bucket: string,
  at: Date = new Date(),
): Promise<ObjectLockCapability> {
  try {
    const output = await client.send(new GetObjectLockConfigurationCommand({ Bucket: bucket }));
    const config = output.ObjectLockConfiguration;
    // Some S3-compatible services (Ceph based ones such as Hetzner) answer in another case or
    // leave the flag out and only send the default rule: either way the bucket was created
    // with Object Lock, since the configuration cannot exist otherwise.
    const flag = typeof config?.ObjectLockEnabled === "string" ? config.ObjectLockEnabled : "";
    if (!config || (flag.toLowerCase() !== "enabled" && !config.Rule?.DefaultRetention)) {
      return capability("disabled", at);
    }
    const retention = config.Rule?.DefaultRetention;
    const mode = retention?.Mode;
    return capability("enabled", at, {
      mode: mode === "GOVERNANCE" || mode === "COMPLIANCE" ? mode : null,
      defaultRetentionDays: retention?.Days ?? null,
      defaultRetentionYears: retention?.Years ?? null,
    });
  } catch (error) {
    const shape = (isRecord(error) ? error : {}) as ErrorShape;
    const name = typeof shape.name === "string" ? shape.name : "";
    const status = shape.$metadata?.httpStatusCode;
    if (NOT_CONFIGURED.has(name)) {
      return capability("disabled", at);
    }
    if (NOT_IMPLEMENTED.has(name) || status === 501 || status === 405) {
      return capability("unsupported", at, { reason: "provider" });
    }
    const code = classifyStorageError(error);
    if (code === "access_denied") {
      return capability("unknown", at, {
        reason: "access_denied",
        detail: describeStorageError(error),
      });
    }
    return capability("unknown", at, { reason: "error", detail: describeStorageError(error) });
  }
}
