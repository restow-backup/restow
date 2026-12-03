/**
 * Editions, and where the edition in effect comes from.
 *
 * The editions differ only in which capabilities they unlock
 * (./capabilities.ts: Business adds the GoBD archive layer, roles and SSO;
 * Service Provider adds tenant management and the provider functions).
 * Everything here lives under ee/: the core never learns which edition runs,
 * it asks the extension points the ee/ modules fill (ee/README.md).
 */

export const LICENSE_EDITIONS = ["community", "business", "service_provider"] as const;
export type LicenseEdition = (typeof LICENSE_EDITIONS)[number];

/** Editions unlocked by a signed license key. Community needs no key. */
export const KEYED_EDITIONS = ["business", "service_provider"] as const;
export type KeyedEdition = (typeof KEYED_EDITIONS)[number];

export function isLicenseEdition(value: unknown): value is LicenseEdition {
  return typeof value === "string" && (LICENSE_EDITIONS as readonly string[]).includes(value);
}

export function isKeyedEdition(value: unknown): value is KeyedEdition {
  return typeof value === "string" && (KEYED_EDITIONS as readonly string[]).includes(value);
}

/**
 * Where the edition in effect comes from: an installed, verified license key,
 * or the environment (Community, the edition without a key).
 */
export type LicenseSource = "key" | "environment";

/** The terms of an installed license as persisted (a verified key's content). */
export interface InstalledLicenseTerms {
  edition: LicenseEdition;
}

export interface EffectiveLicense {
  edition: LicenseEdition;
  source: LicenseSource;
  /**
   * Set when an installed key is left aside because it does not cover the running
   * release and the operator started it with RESTOW_RUN_AS_COMMUNITY (./store.ts).
   */
  runAsCommunity?: true;
}

/**
 * The edition that applies without a key: Community, always. No variable and no
 * mode unlocks an edition; only a signed key does. The public demo runs on a key
 * of its own like any other installation (deploy/demo/README.md, "Edition"), and
 * `RESTOW_EDITION`, which the demo once set, has no effect any more.
 */
export function environmentEdition(
  _env: Readonly<Record<string, string | undefined>> = process.env,
): LicenseEdition {
  return "community";
}

/** The license in effect: an installed key's terms win, otherwise the environment's edition. */
export function resolveEffectiveLicense(
  installed: InstalledLicenseTerms | null,
  fallback: LicenseEdition,
): EffectiveLicense {
  return installed
    ? { edition: installed.edition, source: "key" }
    : { edition: fallback, source: "environment" };
}
