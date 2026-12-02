/**
 * The license key of the full-build smoke. The Business and Service Provider
 * checks (several tenants, the journal receiver of check 6) need a real,
 * verified key: RESTOW_EDITION is honoured only in demo mode (RESTOW_DEMO=true).
 *
 * The key comes from the test-only signer of ee/licensing/testing, which is
 * never part of an image: a throwaway Ed25519 key pair made for this run. Its
 * public key goes into the stack's .env as RESTOW_LICENSE_PUBLIC_KEY; the
 * private key lives in this process only and is never written anywhere. The
 * key is installed the way an operator does it (Settings, License): read the
 * installation id, then post the key.
 *
 * An image that embeds the vendor's verification key never reads
 * RESTOW_LICENSE_PUBLIC_KEY (ee/licensing/src/public-key.ts). The stack of the
 * full build therefore runs a test image made from the image under test with
 * one change: the vendor key in its compiled code replaced by the placeholder of
 * a build without one (licenseTestImageDockerfile). Every other check (the
 * inspection, the migrations, the scans, the upgrade) uses the image unchanged.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const SIGNER_PATH = "ee/licensing/testing/test-signer.mjs";
export const PUBLIC_KEY_SOURCE = "ee/licensing/src/public-key.ts";

/** The vendor key and the placeholder, as ee/licensing/src/public-key.ts declares them. */
export function embeddedKeyConstants(source) {
  const embedded = /EMBEDDED_LICENSE_PUBLIC_KEY: string = "([A-Za-z0-9_-]{43})";/u.exec(source);
  const placeholder = /LICENSE_PUBLIC_KEY_PLACEHOLDER = "([A-Z-]+)";/u.exec(source);
  if (!embedded || !placeholder) {
    throw new Error(`${PUBLIC_KEY_SOURCE} no longer declares the embedded key and its placeholder`);
  }
  return { embedded: embedded[1], placeholder: placeholder[1] };
}

/**
 * The Dockerfile of the stack's test image: `base` with the vendor key in every
 * compiled file under /prod replaced by the placeholder. The build fails when no
 * file held the key, or one still does, so a moved key never goes unnoticed.
 * `user` is the base image's user, restored for the services.
 */
export function licenseTestImageDockerfile({ base, embedded, placeholder, user }) {
  for (const [name, value] of Object.entries({ base, embedded, placeholder })) {
    if (!/^[A-Za-z0-9_./:@-]+$/u.test(value ?? "")) {
      throw new Error(`the license test image needs a plain ${name}, got ${JSON.stringify(value)}`);
    }
  }
  const lines = [
    `FROM ${base}`,
    "USER root",
    `RUN set -eu; files="$(grep -rlF --include='*.js' '${embedded}' /prod)"; ` +
      `test -n "$files"; sed -i 's|${embedded}|${placeholder}|g' $files; ` +
      `! grep -rqF --include='*.js' '${embedded}' /prod`,
  ];
  if (user) {
    if (!/^[A-Za-z0-9_.:-]+$/u.test(user)) {
      throw new Error(`the license test image cannot restore the user ${JSON.stringify(user)}`);
    }
    lines.push(`USER ${user}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Build the test image `target` from `base` (see above). `run` is the smoke's
 * process helper (lib/exec.mjs).
 */
export async function buildLicenseTestImage({ repoRoot, base, target, run }) {
  const { embedded, placeholder } = embeddedKeyConstants(
    readFileSync(join(repoRoot, PUBLIC_KEY_SOURCE), "utf8"),
  );
  const { stdout } = await run("docker", [
    "image",
    "inspect",
    "--format",
    "{{.Config.User}}",
    base,
  ]);
  const dockerfile = licenseTestImageDockerfile({
    base,
    embedded,
    placeholder,
    user: stdout.trim(),
  });
  await run("docker", ["build", "--pull=false", "-t", target, "-"], {
    input: dockerfile,
    timeoutMs: 600_000,
  });
}

/** A fresh signer: `{ publicKey, sign({ edition, licensee, installationId }) }`. */
export async function createLicenseSigner(repoRoot) {
  let module;
  try {
    module = await import(pathToFileURL(join(repoRoot, SIGNER_PATH)).href);
  } catch (error) {
    throw new Error(
      `the full-build smoke needs the test license signer ${SIGNER_PATH} (${error instanceof Error ? error.message : error}); run the community variant (--variant community) on a tree without ee/`,
    );
  }
  return module.createTestLicenseSigner();
}

/**
 * Install a key of `edition` for the installation behind `api` (a provider
 * admin's session). Returns the license state the api answers with.
 */
export async function installLicenseKey(
  api,
  signer,
  { edition = "service_provider", licensee = "Restow release smoke" } = {},
) {
  const before = await api.get("/api/v1/license");
  if (!before.installationId) {
    throw new Error("GET /api/v1/license names no installation id; the setup is not complete");
  }
  const key = signer.sign({ edition, licensee, installationId: before.installationId });
  const state = await api.post("/api/v1/license", { key });
  if (state.edition !== edition || state.source !== "key") {
    throw new Error(
      `after installing a ${edition} key the api reports the edition ${state.edition} from ${state.source}`,
    );
  }
  return state;
}
