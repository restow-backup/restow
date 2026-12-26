import {
  createECDH,
  createHash,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";
import { isIP } from "node:net";
import tls from "node:tls";

/**
 * The emergency access code of a storage node (docs/STORAGE-NODE.md, section 10), as the node
 * writes it (agent/internal/store/accesscode.go): version (1 byte), a 128-bit seed, the first 16
 * bytes of the node certificate's SHA-256 and a 2-byte check, in Crockford's base32 in groups of
 * four. The reader's P-256 key is derived from the seed; the node knows the reader by that key
 * only, so restow-restore makes its own certificate for it. The tests of both sides share their
 * vectors.
 */

const VERSION = 1;
const SEED_SIZE = 16;
const PIN_SIZE = 16;
const CHECK_SIZE = 2;
const CODE_BYTES = 1 + SEED_SIZE + PIN_SIZE + CHECK_SIZE;
const KEY_INFO = "restow-node-access-code v1";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
// The order of the P-256 group.
const P256_N = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

export const ACCESS_CODE_ERROR =
  "not an emergency access code of a storage node (mistyped? it has 14 groups of four characters)";

export interface AccessCode {
  readonly seed: Buffer;
  /** The first 16 bytes of the SHA-256 of the node's certificate (DER). */
  readonly pin: Buffer;
}

function encode(raw: Buffer): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of raw) {
    buffer = ((buffer << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD[(buffer >> bits) & 31];
    }
  }
  if (bits > 0) {
    out += CROCKFORD[(buffer << (5 - bits)) & 31];
  }
  return out;
}

function decode(text: string): Buffer | null {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    const value = CROCKFORD.indexOf(char);
    if (value < 0) {
      return null;
    }
    buffer = ((buffer << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  if ((buffer & ((1 << bits) - 1)) !== 0) {
    return null;
  }
  return Buffer.from(out);
}

/** Write seed and pin as a code (the node does this; here for the tests). */
export function formatAccessCode(code: AccessCode): string {
  if (code.seed.length !== SEED_SIZE || code.pin.length !== PIN_SIZE) {
    throw new TypeError("access code: seed and pin must be 16 bytes each");
  }
  const body = Buffer.concat([Buffer.from([VERSION]), code.seed, code.pin]);
  const check = createHash("sha256").update(body).digest().subarray(0, CHECK_SIZE);
  const text = encode(Buffer.concat([body, check]));
  return text.match(/.{4}/g)?.join("-") ?? text;
}

/**
 * Read a code as a person typed it: case, dashes and spaces do not matter, and O, I and L are
 * read as 0, 1 and 1. Throws on a mistyped code.
 */
export function parseAccessCode(typed: string): AccessCode {
  const clean = typed.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  const raw = decode(clean);
  if (!raw || raw.length !== CODE_BYTES || raw[0] !== VERSION) {
    throw new Error(ACCESS_CODE_ERROR);
  }
  const body = raw.subarray(0, CODE_BYTES - CHECK_SIZE);
  const check = createHash("sha256").update(body).digest().subarray(0, CHECK_SIZE);
  if (!check.equals(raw.subarray(CODE_BYTES - CHECK_SIZE))) {
    throw new Error(ACCESS_CODE_ERROR);
  }
  return {
    seed: Buffer.from(body.subarray(1, 1 + SEED_SIZE)),
    pin: Buffer.from(body.subarray(1 + SEED_SIZE)),
  };
}

const base64url = (data: Buffer) => data.toString("base64url");

/**
 * The reader's P-256 key from a seed: HKDF-SHA256 with the info "restow-node-access-code v1" and
 * a counter byte, the first output in [1, n-1] (as DeriveAccessKey in Go).
 */
export function deriveAccessKey(seed: Buffer): { privateKey: KeyObject; publicKey: KeyObject } {
  for (let counter = 0; counter < 256; counter++) {
    const info = Buffer.concat([Buffer.from(KEY_INFO), Buffer.from([counter])]);
    const d = Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(0), info, 32));
    const value = BigInt(`0x${d.toString("hex")}`);
    if (value === 0n || value >= P256_N) {
      continue;
    }
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(d);
    const point = ecdh.getPublicKey();
    const jwk = {
      kty: "EC",
      crv: "P-256",
      d: base64url(d),
      x: base64url(point.subarray(1, 33)),
      y: base64url(point.subarray(33, 65)),
    };
    const privateKey = createPrivateKey({ key: jwk, format: "jwk" });
    return { privateKey, publicKey: createPublicKey(privateKey) };
  }
  throw new Error("access code: no key from this seed");
}

/** The lowercase hex SHA-256 of a public key's SubjectPublicKeyInfo, as the node keeps it. */
export function publicKeyFingerprint(publicKey: KeyObject): string {
  const der = publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(der).digest("hex");
}

// A minimal DER writer for one self-signed certificate.
function tlv(tag: number, content: Buffer): Buffer {
  const length = content.length;
  let head: Buffer;
  if (length < 0x80) {
    head = Buffer.from([tag, length]);
  } else if (length < 0x100) {
    head = Buffer.from([tag, 0x81, length]);
  } else {
    head = Buffer.from([tag, 0x82, length >> 8, length & 0xff]);
  }
  return Buffer.concat([head, content]);
}
const sequence = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts));
const oid = (bytes: number[]) => tlv(0x06, Buffer.from(bytes));
// 1.2.840.10045.4.3.2 ecdsa-with-SHA256, 2.5.4.3 commonName
const ECDSA_SHA256 = sequence(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
const name = (cn: string) =>
  sequence(tlv(0x31, sequence(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from(cn, "utf8")))));
function utcTime(date: Date): Buffer {
  const iso = date.toISOString(); // 2026-12-26T10:00:00.000Z
  const text = `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return tlv(0x17, Buffer.from(text, "ascii"));
}

/**
 * A self-signed certificate (X.509 v1) for the key derived from a code, valid from an hour ago for
 * a day. The node does not check who signed it, only that it carries the code's key.
 */
export function accessCertificate(
  keys: { privateKey: KeyObject; publicKey: KeyObject },
  now: Date = new Date(),
): string {
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const spki = keys.publicKey.export({ type: "spki", format: "der" });
  const tbs = sequence(
    tlv(0x02, serial),
    ECDSA_SHA256,
    name("restow-restore"),
    sequence(
      utcTime(new Date(now.getTime() - 3_600_000)),
      utcTime(new Date(now.getTime() + 86_400_000)),
    ),
    name("restow-restore"),
    spki,
  );
  const signature = sign("sha256", tbs, { key: keys.privateKey, dsaEncoding: "der" });
  const der = sequence(tbs, ECDSA_SHA256, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const lines = der.toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

/**
 * Connect to a node with the code's key, take its certificate and check it against the code's pin.
 * Returns the node's certificate (PEM) and the credentials to read with.
 */
export async function openAccessCode(
  url: string,
  typed: string,
  options: { timeoutMs?: number } = {},
): Promise<{ nodeCertificate: string; certificate: string; privateKey: string }> {
  const code = parseAccessCode(typed);
  const keys = deriveAccessKey(code.seed);
  const certificate = accessCertificate(keys);
  const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const target = new URL(url);
  if (target.protocol !== "https:") {
    throw new Error("a storage node is reached over https only");
  }
  const raw = await new Promise<Buffer>((resolve, reject) => {
    const socket = tls.connect({
      host: target.hostname,
      port: Number(target.port || 443),
      cert: certificate,
      key: privateKey,
      minVersion: "TLSv1.3",
      // The node's certificate is self-signed; it is checked against the code's pin below.
      rejectUnauthorized: false,
      servername: isIP(target.hostname) ? undefined : target.hostname,
    });
    socket.setTimeout(options.timeoutMs ?? 15_000, () =>
      socket.destroy(new Error(`no answer from ${target.host}`)),
    );
    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate();
      socket.end();
      peer?.raw ? resolve(peer.raw) : reject(new Error(`${target.host} showed no certificate`));
    });
    socket.once("error", reject);
  });
  const pin = createHash("sha256").update(raw).digest().subarray(0, PIN_SIZE);
  if (!pin.equals(code.pin)) {
    throw new Error(
      `the node at ${target.host} is not the node this code belongs to (its certificate differs)`,
    );
  }
  const lines = raw.toString("base64").match(/.{1,64}/g) ?? [];
  return {
    nodeCertificate: `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`,
    certificate,
    privateKey,
  };
}
