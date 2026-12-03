import { createDb } from "@restow/db";
import type { ApiClient } from "./http-client.js";

/**
 * The demo's licence key (deploy/demo/README.md, "Edition"). The demo shows the
 * Service Provider edition with a real key signed by the vendor, like any other
 * installation: nothing in the product unlocks an edition without one. The key
 * is bound to an installation id, and every full reset makes a new database; so
 * before the setup the seed gives the fresh installation the id the key names,
 * then installs the key the way an operator does it (Settings, License).
 */

export const DEMO_LICENSE_KEY_ENV = "RESTOW_DEMO_LICENSE_KEY";

const KEY_PREFIX = "restow-license-v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The edition and the installation id a key names (read, not verified: the api verifies). */
export function demoLicenseClaims(key: string): { edition: string; installationId: string } {
  const [prefix, payload, signature, ...rest] = key.trim().split(".");
  if (prefix !== KEY_PREFIX || !payload || !signature || rest.length > 0) {
    throw new Error(`${DEMO_LICENSE_KEY_ENV} is not a Restow licence key (${KEY_PREFIX}.…)`);
  }
  let claims: { edition?: unknown; installation_id?: unknown };
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw new Error(`${DEMO_LICENSE_KEY_ENV} has no readable payload`);
  }
  const installationId = typeof claims.installation_id === "string" ? claims.installation_id : "";
  if (!UUID.test(installationId)) {
    throw new Error(
      `${DEMO_LICENSE_KEY_ENV} must be issued for a UUID as its installation id, got ${JSON.stringify(installationId)}`,
    );
  }
  if (claims.edition !== "service_provider") {
    throw new Error(
      `${DEMO_LICENSE_KEY_ENV} must be a Service Provider key, it is ${JSON.stringify(claims.edition)}`,
    );
  }
  return { edition: claims.edition, installationId: installationId.toLowerCase() };
}

/**
 * The statement that gives a fresh installation `id` as its installation id
 * (`settings.id`, ee/api/src/license/store.ts). An installation that went
 * through the setup keeps its id: the statement then changes nothing.
 */
export const PIN_INSTALLATION_ID_SQL = `insert into settings (id) values ($1)
  on conflict (singleton) do update set id = excluded.id
  where settings.setup_completed_at is null`;

/** Give the fresh installation behind `databaseUrl` (the installation role) the key's id. */
export async function pinInstallationId(
  databaseUrl: string,
  installationId: string,
): Promise<void> {
  const db = createDb(databaseUrl);
  try {
    await db.$client.query(PIN_INSTALLATION_ID_SQL, [installationId]);
  } finally {
    await db.$client.end();
  }
}

interface LicenseState {
  edition: string;
  source: string;
  installationId: string | null;
}

/**
 * Install the demo's key unless it is in effect already. Fails when the
 * installation has another id (an installation set up before the id was
 * pinned: a full reset fixes it) or the api does not take the key.
 */
export async function installDemoLicense(
  client: Pick<ApiClient, "get" | "post">,
  key: string,
  log: (message: string) => void,
): Promise<void> {
  const { edition, installationId } = demoLicenseClaims(key);
  const before = await client.get<LicenseState>("/api/v1/license");
  if (before.installationId?.toLowerCase() !== installationId) {
    throw new Error(
      `the installation id is ${before.installationId ?? "unknown"}, the demo's licence key is for ${installationId}; run a full reset (RESTOW_DEMO_TEMPLATES=false) so the seed starts from a fresh database`,
    );
  }
  if (before.source === "key" && before.edition === edition) {
    log("licence key already installed");
    return;
  }
  log("installing the demo's licence key...");
  const after = await client.post<LicenseState>(
    "/api/v1/license",
    { key: key.trim() },
    { seed: true },
  );
  if (after.source !== "key" || after.edition !== edition) {
    throw new Error(
      `after installing the demo's licence key the api reports ${after.edition} from ${after.source}`,
    );
  }
}
