import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  accessCertificate,
  deriveAccessKey,
  formatAccessCode,
  parseAccessCode,
  publicKeyFingerprint,
} from "./node-access-code.js";

// Shared with agent/internal/store/accesscode_test.go: both sides read the same code and derive
// the same key.
const SEED = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
const PIN = Buffer.from("101112131415161718191a1b1c1d1e1f", "hex");
const CODE = "0400-20G3-0G2G-C1R8-1450-P30D-1R7H-048J-2CA1-A5GQ-30CH-M6RW-3MF1-YJ8H";
const KEY = "9ff69d62b486d32c2a43460b9b3ec0a0d703fa24d776585461f9380e03f08b04";

describe("the emergency access code of a storage node", () => {
  it("is written and read as the node does it, also as a person types it", () => {
    expect(formatAccessCode({ seed: SEED, pin: PIN })).toBe(CODE);
    const typed = CODE.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l");
    for (const input of [CODE, typed]) {
      const code = parseAccessCode(input);
      expect(code.seed.equals(SEED)).toBe(true);
      expect(code.pin.equals(PIN)).toBe(true);
    }
  });

  it("refuses a mistyped code", () => {
    const wrong = `${CODE.slice(0, 5)}${CODE[5] === "A" ? "B" : "A"}${CODE.slice(6)}`;
    for (const input of [wrong, CODE.slice(0, -1), `2${CODE.slice(1)}`, "", `U${CODE.slice(1)}`]) {
      expect(() => parseAccessCode(input)).toThrow(/not an emergency access code/);
    }
  });

  it("gives the node's key and a certificate for it [NODE-006]", () => {
    const keys = deriveAccessKey(SEED);
    expect(publicKeyFingerprint(keys.publicKey)).toBe(KEY);
    expect(publicKeyFingerprint(deriveAccessKey(Buffer.alloc(16, 7)).publicKey)).not.toBe(KEY);
    const now = new Date("2026-12-26T10:00:00Z");
    const certificate = new X509Certificate(accessCertificate(keys, now));
    expect(publicKeyFingerprint(certificate.publicKey)).toBe(KEY);
    expect(certificate.verify(keys.publicKey)).toBe(true);
    expect(new Date(certificate.validFrom).getTime()).toBe(now.getTime() - 3_600_000);
    expect(new Date(certificate.validTo).getTime()).toBe(now.getTime() + 86_400_000);
  });
});
