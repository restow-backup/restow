import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { PUBLIC_ROUTES } from "../lib/provider-access.js";
import { CROSS_SITE_PROBLEM, UNSUPPORTED_MEDIA_TYPE_PROBLEM } from "./browser-request.js";

/**
 * The routes that change state without a session, and how each is protected
 * against a request a web page sends from another site. The session routes
 * get that from their middleware (middleware/session.ts); these do not, so
 * every one is listed here: a new public route that changes state fails the
 * first test until it is decided which protection it has.
 */

/** Refused from another site (403) and with a body that is not JSON (415). */
const BROWSER_GUARDED: Readonly<Record<string, string>> = {
  "POST /api/v1/setup": "/api/v1/setup",
  "POST /api/v1/setup/token": "/api/v1/setup/token",
  "POST /api/v1/setup/restore/uploads": "/api/v1/setup/restore/uploads",
  "POST /api/v1/setup/restore/uploads/:id/complete":
    "/api/v1/setup/restore/uploads/0123456789abcdef0123456789abcdef/complete",
  "POST /api/v1/setup/restore/start": "/api/v1/setup/restore/start",
  "POST /api/v1/setup/restore/activate": "/api/v1/setup/restore/activate",
  "POST /api/v1/setup/restore/abort": "/api/v1/setup/restore/abort",
  "POST /api/v1/cluster-join": "/api/v1/cluster-join",
  "POST /api/v1/storage-node-pairing": "/api/v1/storage-node-pairing",
  "POST /api/v1/accounts/set-password": "/api/v1/accounts/set-password",
  "POST /agent/v1/enroll": "/agent/v1/enroll",
  "POST /agent/v1/recovery/sessions": "/agent/v1/recovery/sessions",
  "POST /agent/v1/recovery/oneshot": "/agent/v1/recovery/oneshot",
  "POST /agent/pve/v1/enroll": "/agent/pve/v1/enroll",
  "POST /agent/pve/v1/enroll/preflight": "/agent/pve/v1/enroll/preflight",
};

/** Protected some other way, which a page on another site cannot meet either. */
const OTHERWISE_PROTECTED: Readonly<Record<string, string>> = {
  "PUT /api/v1/setup/restore/uploads/:id":
    "same origin with a raw part (application/octet-stream, never a simple cross-site request) and the setup token",
  "POST /api/auth/*": "better-auth's own CSRF and origin checks (Fetch Metadata, Origin)",
  "POST /agent/v1/heartbeat": "HTTP Basic with the agent's secret",
  "POST /agent/v1/runs": "HTTP Basic with the agent's secret",
  "POST /agent/v1/runs/:runId/progress": "HTTP Basic with the agent's secret",
  "POST /agent/v1/runs/:runId/finish": "HTTP Basic with the agent's secret",
  "POST /agent/v1/databases/probes/:probeId/result": "HTTP Basic with the agent's secret",
  "POST /agent/v1/databases/health/:taskId/samples": "HTTP Basic with the agent's secret",
  "POST /agent/v1/databases/runs/:runId/finish": "HTTP Basic with the agent's secret",
  "POST /agent/v1/recovery/sessions/current/progress":
    "HTTP Basic with the recovery session's secret",
  "POST /agent/v1/recovery/sessions/current/log": "HTTP Basic with the recovery session's secret",
  "POST /agent/v1/recovery/sessions/current/event": "HTTP Basic with the recovery session's secret",
  "POST /agent/v1/recovery/sessions/current/release":
    "HTTP Basic with the recovery session's secret",
  "POST /agent/v1/recovery/sessions/current/finish":
    "HTTP Basic with the recovery session's secret",
  "POST /agent/v1/recovery/sessions/current/rebind":
    "HTTP Basic with the recovery session's secret",
  "POST /agent/v1/recovery/sessions/current/oneshot/checks":
    "HTTP Basic with the recovery session's secret",
  "POST /agent/v1/recovery/sessions/current/oneshot/booted":
    "HTTP Basic with the recovery session's secret",
  "POST /agent/pve/v1/heartbeat": "HTTP Basic with the PVE node's secret",
  "POST /agent/pve/v1/inventory": "HTTP Basic with the PVE node's secret",
  "POST /agent/pve/v1/runs": "HTTP Basic with the PVE node's secret",
  "PUT /agent/pve/v1/runs/:runId/blocks": "HTTP Basic with the PVE node's secret",
  "POST /agent/pve/v1/runs/:runId/commit": "HTTP Basic with the PVE node's secret",
  "POST /agent/pve/v1/runs/:runId/finish": "HTTP Basic with the PVE node's secret",
  "POST /agent/pve/v1/runs/:runId/incremental": "HTTP Basic with the PVE node's secret",
  "POST /agent/pve/v1/runs/:runId/log": "HTTP Basic with the PVE node's secret",
  "POST /agent/pve/v1/runs/:runId/progress":
    "HTTP Basic with the PVE node's secret or the run's restic credential, throttled",
  "POST /agent/pve/v1/runs/:runId/restic": "HTTP Basic with the PVE node's secret",
  "POST /agent/pve/v1/runs/:runId/restore-end": "HTTP Basic with the PVE node's secret",
  "POST /agent/pve/v1/snapshots/:snapshotId/restic": "HTTP Basic with the PVE node's secret",
  "POST /agent/pve/v1/tasks/:taskId/result": "HTTP Basic with the PVE node's secret",
  "POST /internal/file-shares/v1/progress":
    "HTTP Basic with the run's own credential, internal only",
  "POST /internal/file-shares/v1/items": "HTTP Basic with the run's own credential, internal only",
  "POST /internal/file-shares/v1/samples":
    "HTTP Basic with the run's own credential, internal only",
  "POST /internal/file-shares/v1/finish": "HTTP Basic with the run's own credential, internal only",
  "POST /api/v1/hooks/graph/notifications":
    "the subscription's clientState (SHA-256, constant-time); only queues a fetch from Graph",
  "POST /api/v1/hooks/graph/lifecycle":
    "the subscription's clientState (SHA-256, constant-time); only makes the mailbox due",
};

const SAFE = /^(GET|HEAD|OPTIONS) /;

describe("public routes that change state", () => {
  it("each has a decided protection", () => {
    const changing = [...PUBLIC_ROUTES].filter((route) => !SAFE.test(route)).sort();
    expect(changing).toEqual(
      [...Object.keys(BROWSER_GUARDED), ...Object.keys(OTHERWISE_PROTECTED)].sort(),
    );
  });

  const app = buildApp();
  const send = (path: string, headers: Record<string, string>, body = "{}") =>
    app.request(path, {
      method: "POST",
      headers: { "x-forwarded-for": "198.51.100.240", ...headers },
      body,
    });

  for (const [route, path] of Object.entries(BROWSER_GUARDED)) {
    it(`${route} refuses a request from another site`, async () => {
      const response = await send(path, {
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
        origin: "https://evil.example",
      });
      expect(response.status).toBe(403);
      expect(((await response.json()) as { type: string }).type).toBe(CROSS_SITE_PROBLEM);
    });

    it(`${route} refuses a body that is not JSON (a no-cors form post)`, async () => {
      const response = await send(
        path,
        { "content-type": "text/plain", "sec-fetch-site": "same-origin" },
        '{"token":"x"}',
      );
      expect(response.status).toBe(415);
      expect(((await response.json()) as { type: string }).type).toBe(
        UNSUPPORTED_MEDIA_TYPE_PROBLEM,
      );
    });
  }

  it("counts refused enrollments in the enrollment limit", async () => {
    const enroll = (contentType: string) =>
      app.request("/agent/v1/enroll", {
        method: "POST",
        headers: { "content-type": contentType, "x-forwarded-for": "198.51.100.241" },
        body: "{}",
      });
    for (let attempt = 0; attempt < 20; attempt++) {
      expect((await enroll("text/plain")).status).toBe(415);
    }
    expect((await enroll("application/json")).status).toBe(429);
  });
});
