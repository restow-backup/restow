// @vitest-environment happy-dom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { i18n } from "@/i18n";

import type { RecoveryIso } from "../api.js";
import { type Mounted, mount } from "../dom-harness.js";
import "../i18n.js";
import { RecoveryIsoSection } from "./recovery-iso-section.js";

vi.mock("@/lib/session", () => ({
  useSession: () => ({
    status: "authenticated",
    user: { id: "u1" },
    activeTenant: { id: "t-1", name: "Contoso" },
  }),
}));

const fetchRecoveryIso = vi.fn();
vi.mock("../api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api.js")>();
  return { ...actual, fetchRecoveryIso: () => fetchRecoveryIso() };
});

function iso(over: Partial<RecoveryIso> = {}): RecoveryIso {
  return {
    version: "0.5.6",
    fileName: "restow-recovery_0.5.6_amd64.iso",
    url: "/api/v1/recovery-iso/file/restow-recovery_0.5.6_amd64.iso",
    source: "instance",
    sha256: "a".repeat(64),
    releaseKeyFingerprint: "SHA256:2LB7RPpIS0wqbcZ2NA8MjuQN7ZfFPqBX3CwrGFSu76o",
    verified: true,
    commands: { linux: ["sha256sum -c"], macos: [], windows: [] },
    ...over,
  };
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

/** Installation › Recovery ISO: the ISO independent of a machine (docs/BAREMETAL.md). */
describe("RecoveryIsoSection", () => {
  let page: Mounted;
  afterEach(() => page?.unmount());

  it("offers the verified ISO with its download, checksum and fingerprint", async () => {
    fetchRecoveryIso.mockResolvedValue(iso());
    page = mount();
    await page.render(<RecoveryIsoSection />);
    await page.settle();
    const link = document.querySelector('[data-slot="recovery-iso-download"]');
    expect(link?.getAttribute("href")).toBe(
      "/api/v1/recovery-iso/file/restow-recovery_0.5.6_amd64.iso?tenant=t-1",
    );
    expect(page.text()).toContain("0.5.6");
    expect(page.text()).toContain("a".repeat(64));
    expect(page.text()).toContain("SHA256:2LB7RPpIS0wqbcZ2NA8MjuQN7ZfFPqBX3CwrGFSu76o");
  });

  it("says so, without a download, while the installation has no verified ISO", async () => {
    fetchRecoveryIso.mockResolvedValue(iso({ verified: false }));
    page = mount();
    await page.render(<RecoveryIsoSection />);
    await page.settle();
    expect(document.querySelector('[data-slot="recovery-iso-download"]')).toBeNull();
    expect(document.querySelector('[data-slot="recovery-iso-unverified"]')).not.toBeNull();
  });
});
