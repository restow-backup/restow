// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { focusOn } from "@/features/backup-jobs/testing";
import { action, type Rendered, render, slot, text } from "@/features/file-shares/testing";
import { click, json } from "@/features/updates/testing";
import { i18n } from "@/i18n";
import composeTemplate from "../../../../../../deploy/storage-node/docker-compose.yml?raw";

import "../i18n";
import type { NodeInstaller } from "../types";
import { NodeSetupDialog, pinnedCompose } from "./node-setup-dialog";

/**
 * Setting up a storage node (docs/STORAGE-NODE.md 9.1): the appliance's ISO with its checksum and
 * the commands to check it, only where the licence includes it; the compose file pinned to the
 * release's image; and, on both, where to compare the release key outside this instance.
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

const DIGEST = `sha256:${"d".repeat(64)}`;
const REFERENCE = `ghcr.io/restow-backup/restow-store:0.7.0@${DIGEST}`;
const BASE = "https://github.com/restow-backup/restow/releases";
const INSTALLER: NodeInstaller = {
  version: "0.7.0",
  releaseKeyFingerprint: "SHA256:abcdef",
  iso: {
    enabled: true,
    verified: true,
    problem: null,
    fileName: "restow-node-installer_0.7.0_amd64.iso",
    sha256: "b".repeat(64),
    githubUrl: `${BASE}/download/v0.7.0/restow-node-installer_0.7.0_amd64.iso`,
    releaseUrl: `${BASE}/tag/v0.7.0`,
    sumsUrl: `${BASE}/download/v0.7.0/agent-SHA256SUMS`,
    signatureUrl: `${BASE}/download/v0.7.0/agent-SHA256SUMS.sig`,
    commands: {
      linux: [
        "./verify-agent-signature.sh agent-SHA256SUMS agent-SHA256SUMS.sig release-signing.pub",
      ],
      macos: [],
      windows: [],
    },
    local: null,
    url: null,
  },
  image: {
    repository: "ghcr.io/restow-backup/restow-store",
    tag: "0.7.0",
    digest: DIGEST,
    reference: REFERENCE,
  },
};

describe("pinnedCompose", () => {
  it("pins the image line of the repository's compose file and leaves the rest", () => {
    const pinned = pinnedCompose(composeTemplate, REFERENCE);
    expect(pinned).toContain(`    image: ${REFERENCE}\n`);
    expect(pinned).not.toContain("RESTOW_VERSION:-latest");
    expect(pinned.replace(REFERENCE, "")).toBe(
      composeTemplate.replace(
        `ghcr.io/restow-backup/restow-store:${"$"}{RESTOW_VERSION:-latest}`,
        "",
      ),
    );
    expect(pinnedCompose(composeTemplate, null)).toBe(composeTemplate);
  });
});

describe("the copy on this instance", () => {
  const local = (status: string, extra = {}) => ({
    status,
    problem: null,
    detail: null,
    bytesDone: null,
    bytesTotal: null,
    origin: null,
    importDir: "/data/node-iso/import",
    updatedAt: null,
    ...extra,
  });

  it("asks the worker for the copy, shows its progress and offers it once checked", async () => {
    let state: NodeInstaller = {
      ...INSTALLER,
      iso: { ...INSTALLER.iso, local: local("not_fetched") as NodeInstaller["iso"]["local"] },
    };
    rendered = await render(<NodeSetupDialog open onOpenChange={() => {}} pollMs={20} />, {
      routes: {
        "GET /storage-node-installer": () => json(state),
        "POST /storage-node-installer/fetch": () => {
          state = {
            ...state,
            iso: {
              ...state.iso,
              local: local("fetching", {
                bytesDone: 1_000_000,
                bytesTotal: 4_000_000,
              }) as NodeInstaller["iso"]["local"],
            },
          };
          return json(state, 202);
        },
      },
    });
    await vi.waitFor(() => expect(action("node-setup-fetch")).not.toBeNull());
    expect(slot("node-setup-instance-import")?.textContent).toContain("/data/node-iso/import");
    await click(action("node-setup-fetch"));
    await vi.waitFor(() =>
      expect(slot("node-setup-instance")?.getAttribute("data-status")).toBe("fetching"),
    );
    expect(slot("node-setup-instance")?.textContent).toContain("Downloading");

    state = {
      ...state,
      iso: {
        ...state.iso,
        local: local("verified", {
          bytesDone: 4_000_000,
          bytesTotal: 4_000_000,
          origin: "store",
        }) as NodeInstaller["iso"]["local"],
        url: "/api/v1/storage-node-installer/file/restow-node-installer_0.7.0_amd64.iso",
      },
    };
    await vi.waitFor(() => expect(slot("node-setup-instance-download")).not.toBeNull());
    expect(slot("node-setup-instance-download")?.getAttribute("href")).toMatch(
      /^\/api\/v1\/storage-node-installer\/file\/restow-node-installer_0\.7\.0_amd64\.iso\?tenant=/,
    );
    expect(
      rendered?.requests.filter((request) => request.path === "/storage-node-installer/fetch"),
    ).toHaveLength(1);
  });

  it("says why the copy failed and offers another try", async () => {
    const failed: NodeInstaller = {
      ...INSTALLER,
      iso: {
        ...INSTALLER.iso,
        local: local("failed", { problem: "hash_mismatch" }) as NodeInstaller["iso"]["local"],
      },
    };
    rendered = await render(<NodeSetupDialog open onOpenChange={() => {}} />, {
      routes: { "GET /storage-node-installer": () => json(failed) },
    });
    await vi.waitFor(() => expect(slot("node-setup-instance-failed")).not.toBeNull());
    expect(text()).toContain("does not match the signed checksum");
    expect(action("node-setup-fetch")?.textContent).toContain("Try again");
  });
});

describe("setting up a storage node", () => {
  it("offers the ISO with its checksum and the commands, then the pinned compose file", async () => {
    rendered = await render(<NodeSetupDialog open onOpenChange={() => {}} />, {
      routes: { "GET /storage-node-installer": () => json(INSTALLER) },
    });
    await vi.waitFor(() => expect(slot("node-setup-appliance")).not.toBeNull());
    expect(slot("node-setup-iso-sha256")?.textContent).toBe("b".repeat(64));
    expect(slot("node-setup-iso-download")?.getAttribute("href")).toBe(INSTALLER.iso.githubUrl);
    expect(slot("node-setup-verify-linux")?.textContent).toContain("verify-agent-signature.sh");
    expect(slot("node-setup-verify-macos")).toBeNull();
    expect(slot("node-setup-fingerprint")?.textContent).toBe("SHA256:abcdef");
    expect(text()).toContain("Compare outside this instance");

    await focusOn(slot("node-setup-tab-container"));
    await vi.waitFor(() => expect(slot("node-setup-container")).not.toBeNull());
    expect(slot("node-setup-image")?.textContent).toBe(REFERENCE);
    expect(slot("node-setup-compose")?.textContent).toContain(`image: ${REFERENCE}`);
    expect(slot("node-setup-no-digest")).toBeNull();
    const href = slot("node-setup-compose-download")?.getAttribute("href") ?? "";
    expect(decodeURIComponent(href)).toContain(`image: ${REFERENCE}`);
  });

  it("shows the edition lock instead of the ISO, and the tag alone without a digest", async () => {
    const locked: NodeInstaller = {
      ...INSTALLER,
      iso: { ...INSTALLER.iso, enabled: false, verified: false, githubUrl: null },
      image: {
        ...INSTALLER.image,
        digest: null,
        reference: "ghcr.io/restow-backup/restow-store:0.7.0",
      },
    };
    rendered = await render(<NodeSetupDialog open onOpenChange={() => {}} />, {
      routes: { "GET /storage-node-installer": () => json(locked) },
    });
    await vi.waitFor(() => expect(slot("node-setup-appliance-locked")).not.toBeNull());
    expect(slot("feature-locked")?.getAttribute("data-feature")).toBe("storageNode.appliance");
    expect(slot("node-setup-iso-download")).toBeNull();

    await focusOn(slot("node-setup-tab-container"));
    await vi.waitFor(() => expect(slot("node-setup-no-digest")).not.toBeNull());
    expect(slot("node-setup-compose")?.textContent).toContain(
      "image: ghcr.io/restow-backup/restow-store:0.7.0\n",
    );
  });

  it("says why there is no ISO", async () => {
    const missing: NodeInstaller = {
      ...INSTALLER,
      iso: { ...INSTALLER.iso, verified: false, problem: "no_iso_line", githubUrl: null },
    };
    rendered = await render(<NodeSetupDialog open onOpenChange={() => {}} />, {
      routes: { "GET /storage-node-installer": () => json(missing) },
    });
    await vi.waitFor(() => expect(slot("node-setup-appliance-missing")).not.toBeNull());
    expect(text()).toContain("This release has no installer ISO for the storage node");
    expect(action("node-setup")).toBeNull();
  });
});
