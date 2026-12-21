// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { action, type Rendered, render, slot, text } from "@/features/file-shares/testing";
import { click, json, type } from "@/features/updates/testing";
import { i18n } from "@/i18n";

import "../i18n";
import type { NodePairing, StartedNodePairing } from "../types";
import { NodePairingDialog, pairCommand } from "./node-pairing-dialog";

/**
 * Pairing a storage node (docs/STORAGE-NODE.md, section 5): the dialog shows the code as a
 * command for the node, waits for the node, shows what the node said about itself, and saves it
 * as a repository from the pairing. A dialog closed before saving withdraws the pairing.
 */

let rendered: Rendered | null = null;

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  await rendered?.mounted.unmount();
  rendered = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const CODE = "rsn1.eyJ1IjoiaHR0cHM6Ly9yZXN0b3cuZXhhbXBsZSJ9";
const PENDING: StartedNodePairing = {
  id: "pairing-1",
  status: "pending",
  expiresAt: "2026-12-21T12:00:00.000Z",
  node: null,
  targetId: null,
  code: CODE,
  keyFingerprint: "ab".repeat(32),
};
const PAIRED: NodePairing = {
  ...PENDING,
  status: "paired",
  node: {
    url: "https://10.0.0.5:8443",
    fingerprint: "cd".repeat(32),
    version: "0.7.0",
    minLockSeconds: 30 * 86_400,
    totalBytes: 4_000_000_000_000,
    freeBytes: 3_000_000_000_000,
    pairedAt: "2026-12-21T11:10:00.000Z",
  },
};

describe("pairing a storage node", () => {
  it("shows the command, waits for the node, and saves it as a copy", async () => {
    let state: NodePairing = PENDING;
    rendered = await render(
      <NodePairingDialog open onOpenChange={() => {}} primaryBlocked="primaryExists" pollMs={20} />,
      {
        routes: {
          "POST /storage/node-pairings": () => json(PENDING, 201),
          "GET /storage/node-pairings/pairing-1": () => json(state),
          "POST /storage/targets": () =>
            json({ id: "target-9", name: "Node 10.0.0.5", kind: "node", role: "copy" }, 201),
          "POST /storage/targets/target-9/test": () => json({}),
          "GET /storage/targets": () => json({ items: [] }),
          "DELETE /storage/node-pairings/pairing-1": () => json({ ...PAIRED, status: "revoked" }),
        },
      },
    );
    await vi.waitFor(() => expect(slot("node-pairing-command")).not.toBeNull());
    expect(slot("node-pairing-command")?.textContent).toContain(
      `restow-store pair --code '${CODE}' --address https://NODE-ADDRESS:8443`,
    );
    await type(document.querySelector("#node-address"), "https://10.0.0.5:8443");
    expect(slot("node-pairing-command")?.textContent).toContain("--address https://10.0.0.5:8443");
    expect(text()).toContain("Waiting for the node");

    state = PAIRED;
    await vi.waitFor(() => expect(slot("node-pairing-paired")).not.toBeNull());
    expect(text()).toContain("cd".repeat(32));
    expect(text()).toContain("30 days");
    await click(action("save-node"));
    await vi.waitFor(() =>
      expect(rendered?.requests.some((request) => request.path === "/storage/targets")).toBe(true),
    );
    const created = rendered.requests.find(
      (request) => request.method === "POST" && request.path === "/storage/targets",
    );
    expect(created?.body).toEqual({
      kind: "node",
      name: "Node 10.0.0.5",
      role: "copy",
      pairingId: "pairing-1",
    });
  });

  it("offers a new code once the old one expired", async () => {
    rendered = await render(
      <NodePairingDialog open onOpenChange={() => {}} primaryBlocked={null} pollMs={20} />,
      {
        routes: {
          "POST /storage/node-pairings": () => json(PENDING, 201),
          "GET /storage/node-pairings/pairing-1": () => json({ ...PENDING, status: "expired" }),
          "DELETE /storage/node-pairings/pairing-1": () => json({ ...PENDING, status: "revoked" }),
        },
      },
    );
    await vi.waitFor(() => expect(action("new-code")).not.toBeNull());
    expect(text()).toContain("The code has expired");
  });

  it("quotes the code for the shell", () => {
    expect(pairCommand("rsn1.abc", " https://node.lan:8443 ")).toBe(
      "restow-store pair --code 'rsn1.abc' --address https://node.lan:8443",
    );
  });
});
