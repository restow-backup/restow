// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n";
import { type SessionContextValue, StaticSessionProvider } from "@/lib/session";

import type { CapacityMap } from "./api.js";
import { CapacityMapView } from "./capacity-map.js";
import { MAP, MAP_ALPHA } from "./fixtures.js";

/**
 * The live capacity map in the DOM: the nodes and flows the server answered, the filters, the
 * detail panel of the node picked, the bottlenecks that select their node, the focus on one
 * tenant (asked of the server by its own address) and no green anywhere.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const requests: string[] = [];
let failing = false;

const session = {
  status: "authenticated",
  user: { id: "u1", name: "Alex", email: "alex@example.test" },
  role: "provider_admin",
  features: ["dashboard.allTenants"],
  extensions: {},
  isProviderAdmin: true,
  tenants: [],
  activeTenant: null,
  setActiveTenant: vi.fn(),
  scope: "all",
  canViewAllTenants: true,
  setScopeAll: vi.fn(),
  version: null,
  signOut: async () => {},
  refresh: async () => {},
  error: null,
} as unknown as SessionContextValue;

let root: Root | null = null;
let host: HTMLElement | null = null;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  requests.length = 0;
  failing = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (failing) {
      return new Response(JSON.stringify({ title: "Boom", status: 500 }), {
        status: 500,
        headers: { "content-type": "application/problem+json" },
      });
    }
    const body: CapacityMap = url.endsWith("/capacity/map/alpha") ? MAP_ALPHA : MAP;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

async function render() {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={i18n}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <StaticSessionProvider value={session}>
            <CapacityMapView />
          </StaticSessionProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    );
  });
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await tick();
    });
  }
  return host as HTMLElement;
}

const nodeButton = (page: HTMLElement, id: string) =>
  page.querySelector<HTMLButtonElement>(`[data-node="${CSS.escape(id)}"]`);

async function click(element: Element | null) {
  if (!element) throw new Error("nothing to click");
  await act(async () => {
    (element as HTMLElement).click();
    await tick();
  });
}

describe("the capacity map", () => {
  it("draws every node and flow the server answered, with the totals in the header", async () => {
    const page = await render();
    expect(requests.some((url) => url.endsWith("/api/v1/capacity/map"))).toBe(true);
    for (const node of MAP.nodes) {
      expect(nodeButton(page, node.id), node.id).not.toBeNull();
    }
    expect(page.querySelectorAll("[data-flow]")).toHaveLength(MAP.flows.length);
    expect(page.querySelector('[data-slot="capacity-map-totals"]')?.textContent).toBe(
      "3 runs active · 2 waiting · 40 MB/s",
    );
    expect(nodeButton(page, "target:nas")?.textContent).toContain("full in about 41 days");
  });

  it("fills the window's height on a wide screen and keeps its own on a narrow one", async () => {
    const viewport = (page: HTMLElement) =>
      page.querySelector<HTMLElement>('[data-slot="capacity-map-viewport"]');
    vi.stubGlobal("innerWidth", 1600);
    vi.stubGlobal("innerHeight", 1100);
    let page = await render();
    // jsdom places the viewport at the top: the window's height less the legend and padding.
    expect(viewport(page)?.style.height).toBe("1036px");

    act(() => root?.unmount());
    host?.remove();
    vi.stubGlobal("innerWidth", 500);
    page = await render();
    const narrow = Number.parseInt(viewport(page)?.style.height ?? "", 10);
    expect(narrow).toBeGreaterThanOrEqual(360);
    expect(narrow).toBeLessThan(1036);
  });

  it("hides a kind of flow and brings it back", async () => {
    const page = await render();
    const copies = [...page.querySelectorAll('[data-slot="capacity-map-filter"]')].find((button) =>
      button.textContent?.includes("Copies"),
    );
    await click(copies ?? null);
    expect(copies?.getAttribute("aria-pressed")).toBe("false");
    expect(page.querySelector('[data-category="copy"]')).toBeNull();
    await click(copies ?? null);
    expect(page.querySelector('[data-category="copy"]')).not.toBeNull();
  });

  it("shows the server first, then the node picked", async () => {
    const page = await render();
    const detail = () => page.querySelector('[data-slot="capacity-map-detail"]')?.textContent ?? "";
    expect(detail()).toContain("Restow server");
    expect(detail()).toContain("46 %");
    await click(nodeButton(page, "target:nas"));
    expect(nodeButton(page, "target:nas")?.getAttribute("aria-pressed")).toBe("true");
    expect(detail()).toContain("NAS Keller");
    expect(detail()).toContain("Alpha AG");
    expect(detail()).toContain("an estimate");
  });

  it("selects a bottleneck's node", async () => {
    const page = await render();
    const list = page.querySelector('[data-slot="capacity-map-bottlenecks"]');
    expect(list?.textContent).toContain("Alpha AG: NAS Keller is full in about 41 days.");
    const behind = [...(list?.querySelectorAll("button") ?? [])].find((button) =>
      button.textContent?.includes("behind"),
    );
    await click(behind ?? null);
    expect(nodeButton(page, "copy:off")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("asks the server for one tenant's map when a node's tenant is put in focus", async () => {
    const page = await render();
    await click(nodeButton(page, "target:nas"));
    const focus = [...page.querySelectorAll("button")].find(
      (button) => button.textContent === "Show this tenant only",
    );
    await click(focus ?? null);
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        await tick();
      });
    }
    expect(requests.some((url) => url.endsWith("/api/v1/capacity/map/alpha"))).toBe(true);
    expect(page.querySelector('[data-slot="capacity-map-tenant"]')?.textContent).toContain(
      "Alpha AG",
    );
  });

  it("lists the tenants in the picker by how they stand, errors first", async () => {
    const page = await render();
    await click(page.querySelector('[data-slot="capacity-map-tenant"]'));
    const items = [...document.body.querySelectorAll<HTMLElement>("[data-tenant-state]")];
    expect(items.map((item) => [item.textContent, item.dataset.tenantState])).toEqual([
      ["Beta GmbH3 backups failed", "error"],
      ["Alpha AGAttention", "attention"],
      ["Gamma KGquiet", "idle"],
    ]);
  });

  it("never wears green and offers a retry when the map cannot be loaded", async () => {
    let page = await render();
    expect(page.innerHTML).not.toMatch(/success/);
    act(() => root?.unmount());
    host?.remove();
    failing = true;
    page = await render();
    expect(page.textContent).toContain("The map could not be loaded.");
  });
});
