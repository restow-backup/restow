import { describe, expect, it } from "vitest";
import { demoLicenseClaims, installDemoLicense } from "./license-seed.js";

const ID = "6f1c2a4e-9b3d-4c5e-8f7a-1b2c3d4e5f60";

function keyOf(claims: Record<string, unknown>): string {
  return `restow-license-v1.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;
}

const KEY = keyOf({ edition: "service_provider", installation_id: ID.toUpperCase() });

function fakeClient(before: Record<string, unknown>, after?: Record<string, unknown>) {
  const calls: Array<[string, string, unknown?, unknown?]> = [];
  return {
    calls,
    async get<T>(path: string): Promise<T> {
      calls.push(["GET", path]);
      return before as T;
    },
    async post<T>(path: string, body?: unknown, options?: unknown): Promise<T> {
      calls.push(["POST", path, body, options]);
      return (after ?? { edition: "service_provider", source: "key", installationId: ID }) as T;
    },
  };
}

describe("demoLicenseClaims", () => {
  it("reads the edition and the installation id of a key, the id in lower case", () => {
    expect(demoLicenseClaims(` ${KEY}\n`)).toEqual({
      edition: "service_provider",
      installationId: ID,
    });
  });

  it("refuses text that is no key, a key without a UUID and a key of another edition", () => {
    expect(() => demoLicenseClaims("service_provider")).toThrow(/not a Restow licence key/);
    expect(() => demoLicenseClaims("restow-license-v1.!!!.c2ln")).toThrow(/no readable payload/);
    expect(() =>
      demoLicenseClaims(keyOf({ edition: "service_provider", installation_id: "demo" })),
    ).toThrow(/UUID/);
    expect(() => demoLicenseClaims(keyOf({ edition: "business", installation_id: ID }))).toThrow(
      /Service Provider key/,
    );
  });
});

describe("installDemoLicense", () => {
  it("installs the key with the seed token and checks what the api answers", async () => {
    const client = fakeClient({ edition: "community", source: "environment", installationId: ID });
    await installDemoLicense(client, `${KEY}\n`, () => undefined);
    expect(client.calls).toEqual([
      ["GET", "/api/v1/license"],
      ["POST", "/api/v1/license", { key: KEY }, { seed: true }],
    ]);
  });

  it("leaves a key in effect alone", async () => {
    const client = fakeClient({ edition: "service_provider", source: "key", installationId: ID });
    await installDemoLicense(client, KEY, () => undefined);
    expect(client.calls).toEqual([["GET", "/api/v1/license"]]);
  });

  it("stops on an installation with another id, before posting the key", async () => {
    const other = "0b6e2c1a-4f3d-4e5a-9b8c-7d6e5f4a3b2c";
    const client = fakeClient({
      edition: "community",
      source: "environment",
      installationId: other,
    });
    await expect(installDemoLicense(client, KEY, () => undefined)).rejects.toThrow(/full reset/);
    expect(client.calls).toHaveLength(1);
  });

  it("fails when the api does not put the key in effect", async () => {
    const client = fakeClient(
      { edition: "community", source: "environment", installationId: ID },
      { edition: "community", source: "environment", installationId: ID },
    );
    await expect(installDemoLicense(client, KEY, () => undefined)).rejects.toThrow(
      /reports community from environment/,
    );
  });
});
