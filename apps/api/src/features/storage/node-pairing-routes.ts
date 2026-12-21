import { Hono } from "hono";
import { config } from "../../config.js";
import { db, providerDb } from "../../db.js";
import { clientIp } from "../../lib/request.js";
import { DEMO_READ_ONLY_PROBLEM } from "../../middleware/demo-guard.js";
import { guardBrowserRequest } from "../../middleware/session.js";
import { ProblemError } from "../../problem.js";
import { parseOrProblem, readJsonBody } from "../../schemas.js";
import { SlidingWindowRateLimiter } from "../apikeys/rate-limit.js";
import { completePairing, pairingKey } from "./node-pairing.js";
import { completeNodePairingSchema } from "./schemas.js";

/**
 * /api/v1/storage-node-pairing: a storage node redeems its pairing code (`restow-store pair`,
 * docs/STORAGE-NODE.md section 5), without a session:
 *
 *   GET  /   this instance's public key for the node (`Authorization: Bearer rsn_...`)
 *   POST /   the node's address, its certificate and the client certificate it signed for that
 *            key; Restow connects to the node with them before it answers (node-pairing.ts)
 *
 * The token authenticates the request; it is short-lived and taken by one node. Nothing secret
 * travels: a public key one way, certificates the other. Limited per address; a demo
 * installation refuses the pairing.
 */

/** Pairing calls per address in ten minutes. */
export const PAIRING_LIMIT = 20;
const TEN_MINUTES = 10 * 60_000;
export const pairingLimiter = new SlidingWindowRateLimiter(PAIRING_LIMIT, TEN_MINUTES);

export const storageNodePairingRoutes = new Hono();

function bearer(header: string | undefined): string {
  const [scheme, token] = (header ?? "").trim().split(/\s+/);
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    throw new ProblemError(401, "Pairing token missing", {
      detail: "Send the token of the pairing code as Authorization: Bearer rsn_...",
    });
  }
  return token;
}

function admit(ip: string | null, change: boolean): void {
  if (change && config.demo.enabled) {
    throw new ProblemError(403, "Demo installation is read-only", {
      type: DEMO_READ_ONLY_PROBLEM,
      detail: "A demo installation pairs no storage nodes.",
    });
  }
  const decision = pairingLimiter.consume(ip ?? "unknown", Date.now());
  if (!decision.allowed) {
    throw new ProblemError(429, "Too many pairing attempts", {
      detail: "Try again later.",
      extensions: { retryAfterSeconds: Math.ceil(decision.retryAfterMs / 1000) },
    });
  }
}

storageNodePairingRoutes.get("/", async (c) => {
  // Reading the key changes nothing; the demo refuses the pairing itself (below).
  admit(clientIp(c), false);
  const token = bearer(c.req.header("authorization"));
  c.header("Cache-Control", "no-store");
  return c.json(await pairingKey(providerDb, token));
});

storageNodePairingRoutes.post("/", async (c) => {
  await guardBrowserRequest(c);
  const ip = clientIp(c);
  admit(ip, true);
  const token = bearer(c.req.header("authorization"));
  const input = parseOrProblem(completeNodePairingSchema, await readJsonBody(c.req));
  c.header("Cache-Control", "no-store");
  return c.json(await completePairing(providerDb, db, { ...input, token, ip }));
});
