import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildLicenseTestImage,
  createLicenseSigner,
  embeddedKeyConstants,
  installLicenseKey,
  licenseTestImageDockerfile,
  PUBLIC_KEY_SOURCE,
} from "./license.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** A stand-in for the api: the license state before, and what a posted key turns it into. */
function fakeApi({ installationId = "inst-123", answer } = {}) {
  const calls = [];
  return {
    calls,
    async get(path) {
      calls.push(["GET", path]);
      return { edition: "community", source: "environment", installationId };
    },
    async post(path, body) {
      calls.push(["POST", path, body]);
      return answer ?? { edition: "service_provider", source: "key", installationId };
    },
  };
}

test("each run gets its own throwaway signer with a raw base64url public key", async () => {
  const first = await createLicenseSigner(repoRoot);
  const second = await createLicenseSigner(repoRoot);
  assert.match(first.publicKey, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first.publicKey, second.publicKey);
});

test("the key installed is a Service Provider key for this installation, signed by the run's key", async () => {
  const signer = await createLicenseSigner(repoRoot);
  const api = fakeApi();
  const state = await installLicenseKey(api, signer);
  assert.equal(state.edition, "service_provider");
  assert.deepEqual(
    api.calls.map(([method, path]) => `${method} ${path}`),
    ["GET /api/v1/license", "POST /api/v1/license"],
  );
  const key = api.calls[1][2].key;
  const [prefix, payload, signature] = key.split(".");
  assert.equal(prefix, "restow-license-v1");
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  assert.equal(claims.edition, "service_provider");
  assert.equal(claims.installation_id, "inst-123");
  const publicKey = createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: signer.publicKey },
    format: "jwk",
  });
  assert.ok(
    verify(
      null,
      Buffer.from(`${prefix}.${payload}`, "ascii"),
      publicKey,
      Buffer.from(signature, "base64url"),
    ),
  );
});

test("an installation without an id, or a key the api does not take, fails the step", async () => {
  const signer = await createLicenseSigner(repoRoot);
  await assert.rejects(
    installLicenseKey(fakeApi({ installationId: null }), signer),
    /no installation id/,
  );
  await assert.rejects(
    installLicenseKey(fakeApi({ answer: { edition: "community", source: "environment" } }), signer),
    /reports the edition community from environment/,
  );
});

test("the vendor key and the placeholder are read from the licensing source", () => {
  const { embedded, placeholder } = embeddedKeyConstants(
    readFileSync(resolve(repoRoot, PUBLIC_KEY_SOURCE), "utf8"),
  );
  assert.match(embedded, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(placeholder, "PLACEHOLDER-NO-LICENSE-PUBLIC-KEY-EMBEDDED");
  assert.throws(() => embeddedKeyConstants("export const x = 1;"), /no longer declares/);
});

test("the test image swaps the vendor key for the placeholder under /prod and restores the user", () => {
  const dockerfile = licenseTestImageDockerfile({
    base: "restow-smoke/app:under-test",
    embedded: "A".repeat(43),
    placeholder: "PLACEHOLDER-NO-LICENSE-PUBLIC-KEY-EMBEDDED",
    user: "node",
  });
  const lines = dockerfile.trimEnd().split("\n");
  assert.equal(lines[0], "FROM restow-smoke/app:under-test");
  assert.equal(lines[1], "USER root");
  assert.match(lines[2], /grep -rlF --include='\*\.js' 'A{43}' \/prod/);
  assert.match(lines[2], /test -n "\$files"/);
  assert.match(lines[2], /sed -i 's\|A{43}\|PLACEHOLDER-NO-LICENSE-PUBLIC-KEY-EMBEDDED\|g'/);
  assert.match(lines[2], /! grep -rqF/);
  assert.equal(lines[3], "USER node");
  assert.equal(
    licenseTestImageDockerfile({
      base: "b:1",
      embedded: "k",
      placeholder: "P",
      user: "",
    }).includes("USER root\nRUN"),
    true,
  );
  assert.doesNotMatch(
    licenseTestImageDockerfile({ base: "b:1", embedded: "k", placeholder: "P", user: "" }),
    /USER root\n.*\nUSER/u,
  );
});

test("the test image refuses values that would change the Dockerfile", () => {
  const plain = { base: "b:1", embedded: "k", placeholder: "P", user: "node" };
  assert.throws(() => licenseTestImageDockerfile({ ...plain, base: "b:1\nRUN id" }), /plain base/);
  assert.throws(
    () => licenseTestImageDockerfile({ ...plain, embedded: "k' /x; '" }),
    /plain embedded/,
  );
  assert.throws(
    () => licenseTestImageDockerfile({ ...plain, user: "node\nRUN id" }),
    /cannot restore/,
  );
});

test("the test image is built from the base with its user, the Dockerfile on stdin", async () => {
  const calls = [];
  const run = async (command, args, options = {}) => {
    calls.push([command, args, options.input]);
    return { stdout: args[1] === "inspect" ? "1000:1000\n" : "" };
  };
  await buildLicenseTestImage({
    repoRoot,
    base: "restow-smoke/app:t",
    target: "restow-smoke/app:t-license",
    run,
  });
  assert.deepEqual(calls[0][1], [
    "image",
    "inspect",
    "--format",
    "{{.Config.User}}",
    "restow-smoke/app:t",
  ]);
  assert.deepEqual(calls[1][1], ["build", "--pull=false", "-t", "restow-smoke/app:t-license", "-"]);
  assert.match(calls[1][2], /^FROM restow-smoke\/app:t\n/);
  assert.match(calls[1][2], /\nUSER 1000:1000\n$/);
});
