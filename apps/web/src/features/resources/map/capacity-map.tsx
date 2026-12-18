import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { Check, ChevronsUpDown, Maximize2, Minus, Plus, X } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";

import { ErrorState } from "@/components/kit";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDateTime } from "@/lib/format";
import { useSession } from "@/lib/session";
import { cn } from "@/lib/utils";

import { capacityKeys } from "../api.js";
import {
  CAPACITY_MAP_REFRESH_MS,
  type CapacityMap,
  type CapacityMapFlowCategory,
  type CapacityMapNode,
  type CapacityMapTenantRef,
  type CapacityMapTenantState,
  fetchCapacityMap,
} from "./api.js";
import { COLUMN_ORDER, COLUMN_X, layoutMap, type MapLayout, type PlacedFlow } from "./layout.js";
import {
  barPercent,
  bottleneckText,
  categoryColor,
  FLOW_CATEGORIES,
  fillTexts,
  flowColor,
  nodeFacts,
  nodeLine,
  nodeName,
  rateText,
  totalsText,
} from "./presenters.js";
import "../i18n.js";

/**
 * The live capacity map (0.6.1): where the data of the installation comes from, where it goes and
 * what moves right now. Four columns (sources, the Restow server, storage targets, copy targets),
 * the runs going on as animated flows whose width follows their rate, a detail panel for the node
 * picked and the bottlenecks the server found. Refreshed every three seconds while the page is in
 * view; over hundreds of tenants the server folds the map (one node per kind of source, the eight
 * largest targets), and a tenant picked in the header shows that tenant's own sources and targets.
 *
 * The map can be moved (drag on empty space, arrow keys) and zoomed (wheel, + and −); the flows'
 * motion stops for viewers who ask for reduced motion. Green is proof: nothing here wears green.
 */

const ZOOM_MIN = 0.4;
const ZOOM_MAX = 2.5;
const PAN_STEP = 48;
const SERVER_NODE = "server";
/** The viewport's height bounds: the fitted map is never taller than this. */
const VIEWPORT_MIN = 360;
const VIEWPORT_MAX = 800;
/**
 * On a wide screen the viewport reaches down to the bottom of the window (0.6.3), up to this
 * height; below the map stay its legend and the page's bottom padding.
 */
const VIEWPORT_FILL_MAX = 1600;
const BELOW_VIEWPORT = 64;
/** Narrower than this (a phone), the map keeps its own height: a viewport filling the screen
 * would catch every swipe meant to scroll the page. */
const FILL_MIN_WIDTH = 768;

/** The nearest ancestor that scrolls, or null for the window. */
function scrollParentOf(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  return null;
}

/**
 * The height from the viewport's top to the bottom of the window, as if the page were scrolled to
 * its top; null on a narrow screen.
 */
function fillHeightOf(element: HTMLElement): number | null {
  if (window.innerWidth < FILL_MIN_WIDTH) return null;
  const parent = scrollParentOf(element);
  const scrolled = parent ? parent.scrollTop : window.scrollY;
  const top = element.getBoundingClientRect().top + scrolled;
  return Math.floor(window.innerHeight - top - BELOW_VIEWPORT);
}

function useLanguage(): string {
  const { i18n } = useTranslation();
  return i18n.resolvedLanguage ?? i18n.language;
}

export function CapacityMapView() {
  const { t } = useTranslation("resources");
  const language = useLanguage();
  const session = useSession();
  const [focus, setFocus] = React.useState<string | null>(null);
  const [shown, setShown] = React.useState<ReadonlySet<CapacityMapFlowCategory>>(
    () => new Set(FLOW_CATEGORIES),
  );
  const [selected, setSelected] = React.useState<string>(SERVER_NODE);

  const query = useQuery<CapacityMap>({
    queryKey: capacityKeys.map(focus),
    queryFn: () => fetchCapacityMap(focus),
    enabled: session.status === "authenticated" && session.isProviderAdmin,
    refetchInterval: CAPACITY_MAP_REFRESH_MS,
    refetchIntervalInBackground: false,
    // The map stays while a new focus loads, instead of flashing empty.
    placeholderData: keepPreviousData,
    staleTime: 0,
  });
  const data = query.data;
  const layout = React.useMemo(() => (data ? layoutMap(data, shown) : null), [data, shown]);
  const selectedNode =
    data?.nodes.find((node) => node.id === selected) ??
    data?.nodes.find((node) => node.id === SERVER_NODE) ??
    null;

  const pickFocus = (tenantId: string | null) => {
    setFocus(tenantId);
    setSelected(SERVER_NODE);
  };

  if (query.isError && !data) {
    return (
      <ErrorState
        title={t("map.loadError")}
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }

  return (
    <div className="space-y-4" data-slot="capacity-map">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-sm font-semibold text-info-text">
            <span
              aria-hidden="true"
              className="size-2 rounded-full bg-info motion-safe:animate-pulse"
            />
            {t("map.live")}
          </span>
          {data ? (
            <span
              className="font-mono text-sm text-muted-foreground"
              data-slot="capacity-map-totals"
            >
              {totalsText(data, t, language)}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {data && (data.tenants.length > 1 || focus !== null) ? (
            <TenantPicker
              tenants={data.tenants}
              states={data.tenantStates ?? []}
              focus={focus}
              focusName={data.focus?.name ?? null}
              onPick={pickFocus}
            />
          ) : null}
          <span className="text-sm text-muted-foreground">
            {data
              ? `${formatDateTime(data.generatedAt, language) ?? ""} · ${t("map.refresh")}`
              : t("map.refresh")}
          </span>
        </div>
      </div>

      <fieldset className="flex flex-wrap items-center gap-2">
        <legend className="sr-only">{t("map.flows")}</legend>
        <span aria-hidden="true" className="mr-1 text-sm text-muted-foreground">
          {t("map.flows")}:
        </span>
        {FLOW_CATEGORIES.map((category) => {
          const on = shown.has(category);
          return (
            <Button
              key={category}
              type="button"
              variant="outline"
              size="sm"
              aria-pressed={on}
              data-slot="capacity-map-filter"
              className={cn(!on && "text-muted-foreground")}
              onClick={() =>
                setShown((current) => {
                  const next = new Set(current);
                  if (next.has(category)) next.delete(category);
                  else next.add(category);
                  return next;
                })
              }
            >
              <span
                aria-hidden="true"
                className="inline-block h-1 w-3.5 rounded-sm"
                style={{ background: categoryColor(category), opacity: on ? 1 : 0.35 }}
              />
              {t(`map.category.${category}`)}
            </Button>
          );
        })}
      </fieldset>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 overflow-hidden rounded-lg border bg-card">
          {layout && data ? (
            <MapCanvas
              layout={layout}
              all={data.scope === "all" && data.focus === null}
              selected={selectedNode?.id ?? null}
              onSelect={setSelected}
            />
          ) : (
            <Skeleton className="h-[28rem] w-full rounded-none" />
          )}
        </div>

        <aside
          className="grid min-w-0 content-start gap-4 md:grid-cols-2 xl:grid-cols-1"
          aria-label={t("map.detail.label")}
        >
          <DetailPanel
            node={selectedNode}
            focused={data?.focus ?? null}
            canFocus={(data?.tenants.length ?? 0) > 1}
            onFocus={pickFocus}
          />
          {data ? (
            <Bottlenecks
              map={data}
              onPick={(nodeId, tenant) => {
                if (nodeId && data.nodes.some((node) => node.id === nodeId)) {
                  setSelected(nodeId);
                } else if (tenant && data.focus?.id !== tenant.id) {
                  pickFocus(tenant.id);
                }
              }}
            />
          ) : null}
        </aside>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The tenant picker
// ---------------------------------------------------------------------------

/** The picker lists the tenants with errors first, then those needing attention, then the busy. */
const STATE_ORDER: Record<CapacityMapTenantState["state"], number> = {
  error: 0,
  attention: 1,
  running: 2,
  idle: 3,
};

/** What the picker says beside a tenant's name. */
function tenantStateText(state: CapacityMapTenantState, t: TFunction<"resources">): string {
  switch (state.state) {
    case "error":
      return state.failing > 0
        ? t("map.tenant.state.error", { count: state.failing })
        : t("map.tenant.state.errorTarget");
    case "attention":
      return t("map.tenant.state.attention");
    case "running":
      return t("map.tenant.state.running", { count: state.running });
    default:
      return t("map.tenant.state.idle");
  }
}

function TenantPicker({
  tenants,
  states,
  focus,
  focusName,
  onPick,
}: {
  tenants: readonly CapacityMapTenantRef[];
  /** Absent for a server before 0.6.3: the tenants are listed without a state. */
  states: readonly CapacityMapTenantState[];
  focus: string | null;
  focusName: string | null;
  onPick: (tenantId: string | null) => void;
}) {
  const { t } = useTranslation("resources");
  const [open, setOpen] = React.useState(false);
  const id = React.useId();
  const stateOf = React.useMemo(() => new Map(states.map((state) => [state.id, state])), [states]);
  const listed = React.useMemo(
    () =>
      tenants
        .map((tenant, index) => ({ tenant, index, state: stateOf.get(tenant.id) ?? null }))
        .sort(
          (a, b) =>
            (a.state ? STATE_ORDER[a.state.state] : 4) -
              (b.state ? STATE_ORDER[b.state.state] : 4) || a.index - b.index,
        ),
    [tenants, stateOf],
  );
  const focusState = focus ? (stateOf.get(focus) ?? null) : null;
  // Beside "All tenants": how many tenants stand where (quiet ones are not counted).
  const counts = (["error", "attention", "running"] as const)
    .map((state) => ({ state, count: states.filter((entry) => entry.state === state).length }))
    .filter((entry) => entry.count > 0);
  return (
    <div className="flex items-center gap-2">
      <label htmlFor={id} className="text-sm text-muted-foreground">
        {t("map.tenant.label")}
      </label>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            id={id}
            variant="outline"
            className="w-64 justify-between font-normal"
            data-slot="capacity-map-tenant"
          >
            <span className="flex min-w-0 items-center gap-2">
              {focusState ? <StatusDot status={focusState.state} /> : null}
              <span className="truncate">{focus ? (focusName ?? focus) : t("map.tenant.all")}</span>
            </span>
            <ChevronsUpDown aria-hidden="true" className="opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-(--radix-popover-trigger-width) min-w-80 p-0" align="end">
          <Command>
            <CommandInput placeholder={t("map.tenant.search")} />
            <CommandList>
              <CommandEmpty>{t("map.tenant.none")}</CommandEmpty>
              <CommandGroup>
                <CommandItem
                  value={`* ${t("map.tenant.all")}`}
                  onSelect={() => {
                    onPick(null);
                    setOpen(false);
                  }}
                >
                  <Check aria-hidden="true" className={cn(focus ? "opacity-0" : "opacity-100")} />
                  <span className="min-w-0 flex-1 truncate">{t("map.tenant.all")}</span>
                  {counts.length > 0 ? (
                    <span
                      className="flex flex-none items-center gap-2.5 text-xs text-muted-foreground"
                      data-slot="capacity-map-tenant-counts"
                    >
                      {counts.map(({ state, count }) => (
                        <span key={state} className="flex items-center gap-1">
                          <StatusDot status={state} />
                          <span>{count}</span>
                          <span className="sr-only">{t(`map.legend.${state}`)}</span>
                        </span>
                      ))}
                    </span>
                  ) : null}
                </CommandItem>
                {listed.map(({ tenant, state }) => (
                  <CommandItem
                    key={tenant.id}
                    value={`${tenant.name} ${tenant.id}`}
                    data-tenant-state={state?.state}
                    onSelect={() => {
                      onPick(tenant.id);
                      setOpen(false);
                    }}
                  >
                    <Check
                      aria-hidden="true"
                      className={cn(focus === tenant.id ? "opacity-100" : "opacity-0")}
                    />
                    {state ? <StatusDot status={state.state} /> : null}
                    <span className="min-w-0 flex-1 truncate">{tenant.name}</span>
                    {state ? (
                      <span
                        className={cn(
                          "flex-none text-xs",
                          state.state === "error" && "text-destructive",
                          state.state === "attention" && "text-warning-text",
                          state.state !== "error" &&
                            state.state !== "attention" &&
                            "text-muted-foreground",
                        )}
                      >
                        {tenantStateText(state, t)}
                      </span>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {focus ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("map.detail.all")}
          onClick={() => onPick(null)}
        >
          <X aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The map
// ---------------------------------------------------------------------------

interface View {
  zoom: number;
  panX: number;
  panY: number;
}

function clampZoom(zoom: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));
}

function MapCanvas({
  layout,
  all,
  selected,
  onSelect,
}: {
  layout: MapLayout;
  all: boolean;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation("resources");
  const language = useLanguage();
  const viewportRef = React.useRef<HTMLElement | null>(null);
  const [width, setWidth] = React.useState(0);
  const [fill, setFill] = React.useState<number | null>(null);
  const [view, setView] = React.useState<View | null>(null);
  const drag = React.useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const moved = React.useRef(false);
  const [dragging, setDragging] = React.useState(false);

  // On a wide screen the viewport takes the height down to the window's bottom; elsewhere it
  // follows the map, up to VIEWPORT_MAX.
  const filled = fill === null ? null : Math.min(VIEWPORT_FILL_MAX, Math.max(VIEWPORT_MIN, fill));
  // The scale at which the whole map fits, in width and height (never larger than life).
  const fitZoom =
    width > 0
      ? clampZoom(
          Math.min(1, (width - 16) / layout.width, ((filled ?? VIEWPORT_MAX) - 16) / layout.height),
        )
      : 1;
  const height = filled ?? Math.round(Math.max(VIEWPORT_MIN, layout.height * fitZoom));
  const fitted: View = {
    zoom: fitZoom,
    panX: Math.max(8, (width - layout.width * fitZoom) / 2),
    panY: Math.max(0, (height - layout.height * fitZoom) / 2),
  };
  const current = view ?? fitted;

  React.useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const measure = () => {
      setWidth(element.clientWidth);
      setFill(fillHeightOf(element));
    };
    measure();
    window.addEventListener("resize", measure);
    if (typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  // The view a zoom or a move starts from while the map is still fitted.
  const fittedRef = React.useRef(fitted);
  fittedRef.current = fitted;
  const zoomAt = React.useCallback((factor: number, cx: number, cy: number) => {
    setView((before) => {
      const base = before ?? fittedRef.current;
      const zoom = clampZoom(base.zoom * factor);
      const k = zoom / base.zoom;
      return { zoom, panX: cx - (cx - base.panX) * k, panY: cy - (cy - base.panY) * k };
    });
  }, []);

  // The wheel zooms the map instead of the page: a listener that may prevent the default.
  React.useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const box = element.getBoundingClientRect();
      zoomAt(event.deltaY < 0 ? 1.1 : 1 / 1.1, event.clientX - box.left, event.clientY - box.top);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const centre = () => [width / 2, height / 2] as const;
  const pan = (dx: number, dy: number) =>
    setView((before) => {
      const base = before ?? fittedRef.current;
      return { ...base, panX: base.panX + dx, panY: base.panY + dy };
    });

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    const steps: Record<string, [number, number]> = {
      ArrowLeft: [PAN_STEP, 0],
      ArrowRight: [-PAN_STEP, 0],
      ArrowUp: [0, PAN_STEP],
      ArrowDown: [0, -PAN_STEP],
    };
    const step = steps[event.key];
    if (step) {
      event.preventDefault();
      pan(step[0], step[1]);
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomAt(1.2, ...centre());
    } else if (event.key === "-") {
      event.preventDefault();
      zoomAt(1 / 1.2, ...centre());
    } else if (event.key === "0") {
      event.preventDefault();
      setView(null);
    }
  };

  const onPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button")) return;
    moved.current = false;
    drag.current = { x: event.clientX, y: event.clientY, panX: current.panX, panY: current.panY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDragging(true);
  };
  const onPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const start = drag.current;
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) moved.current = true;
    setView({ zoom: current.zoom, panX: start.panX + dx, panY: start.panY + dy });
  };
  const onPointerUp = () => {
    drag.current = null;
    setDragging(false);
  };

  const scope = { all };
  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
        <span className="text-xs text-muted-foreground">{t("map.hint")}</span>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label={t("map.zoomOut")}
            onClick={() => zoomAt(1 / 1.2, ...centre())}
          >
            <Minus aria-hidden="true" />
          </Button>
          <span className="min-w-12 text-center font-mono text-xs text-muted-foreground">
            {Math.round(current.zoom * 100)} %
          </span>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label={t("map.zoomIn")}
            onClick={() => zoomAt(1.2, ...centre())}
          >
            <Plus aria-hidden="true" />
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => setView(null)}>
            <Maximize2 aria-hidden="true" />
            {t("map.fit")}
          </Button>
        </div>
      </div>

      <section
        ref={viewportRef}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the map moves and zooms with the keyboard.
        tabIndex={0}
        aria-label={t("map.label")}
        data-slot="capacity-map-viewport"
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className={cn(
          "relative touch-none overflow-hidden outline-none select-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
          dragging ? "cursor-grabbing" : "cursor-grab",
        )}
        style={{
          height,
          backgroundImage: "radial-gradient(var(--border) 1px, transparent 1px)",
          backgroundSize: "20px 20px",
          backgroundPosition: `${current.panX}px ${current.panY}px`,
        }}
      >
        <div
          className="absolute top-0 left-0 origin-top-left"
          style={{
            width: layout.width,
            height: layout.height,
            transform: `translate(${current.panX}px, ${current.panY}px) scale(${current.zoom})`,
          }}
        >
          {COLUMN_ORDER.map((column) => (
            <div
              key={column}
              className="absolute top-3.5 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase"
              style={{ left: COLUMN_X[column] }}
            >
              {t(`map.column.${column}`)}
            </div>
          ))}

          <svg
            aria-hidden="true"
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            className="absolute top-0 left-0"
          >
            {layout.flows.map((placed) => (
              <FlowPath key={placed.flow.id} placed={placed} />
            ))}
          </svg>

          {layout.flows
            .filter((placed) => placed.flow.bps !== null && placed.flow.bps > 0)
            .map((placed) => (
              <span
                key={`label:${placed.flow.id}`}
                aria-hidden="true"
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-md border bg-card px-1.5 font-mono text-[11px] font-semibold whitespace-nowrap"
                style={{ left: placed.labelX, top: placed.labelY }}
              >
                {rateText(placed.flow.bps ?? 0, language)}
              </span>
            ))}

          {layout.nodes.map((placed) => (
            <MapNode
              key={placed.node.id}
              node={placed.node}
              scope={scope}
              selected={placed.node.id === selected}
              style={{
                left: placed.x,
                top: placed.y,
                width: placed.width,
                height: placed.height,
              }}
              onPick={() => {
                if (!moved.current) onSelect(placed.node.id);
              }}
            />
          ))}
        </div>
      </section>
      <Legend />
    </div>
  );
}

function FlowPath({ placed }: { placed: PlacedFlow }) {
  const color = flowColor(placed.flow);
  const animation =
    placed.motion === "flow"
      ? placed.reverse
        ? "motion-safe:animate-capacity-flow-back"
        : "motion-safe:animate-capacity-flow"
      : placed.motion === "slow"
        ? placed.reverse
          ? "motion-safe:animate-capacity-flow-slow-back"
          : "motion-safe:animate-capacity-flow-slow"
        : "";
  return (
    <g data-flow={placed.flow.id} data-category={placed.flow.category}>
      {/* A soft halo under the line, so crossing flows stay apart. */}
      <path
        d={placed.d}
        fill="none"
        stroke={color}
        strokeOpacity={0.14}
        strokeWidth={placed.strokeWidth + 6}
      />
      <path
        d={placed.d}
        fill="none"
        stroke={color}
        strokeWidth={placed.strokeWidth}
        strokeLinecap="round"
        strokeDasharray={placed.motion === "still" ? undefined : "7 9"}
        className={animation}
      />
    </g>
  );
}

function StatusDot({ status }: { status: CapacityMapNode["status"] }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-2.5 flex-none",
        status === "running" && "rounded-full border-2 border-info",
        status === "attention" && "rounded-[2px] bg-warning",
        status === "error" && "rounded-[2px] bg-destructive",
        status === "idle" && "rounded-full border-2 border-muted-foreground/50",
      )}
    />
  );
}

function MapNode({
  node,
  scope,
  selected,
  style,
  onPick,
}: {
  node: CapacityMapNode;
  scope: { all: boolean };
  selected: boolean;
  style: React.CSSProperties;
  onPick: () => void;
}) {
  const { t } = useTranslation("resources");
  const language = useLanguage();
  const percent = barPercent(node);
  const texts = fillTexts(node, t, language);
  const name = nodeName(node, t);
  const line = nodeLine(node, scope, t, language);
  return (
    <button
      type="button"
      aria-pressed={selected}
      aria-label={`${name}: ${line}`}
      data-slot="capacity-map-node"
      data-node={node.id}
      data-status={node.status}
      onClick={onPick}
      className={cn(
        "absolute flex cursor-pointer flex-col items-start justify-center gap-1.5 rounded-lg bg-card px-3 py-2.5 text-left shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
        selected ? "border-2 border-primary" : "border",
      )}
      style={style}
    >
      <span className="flex w-full items-center gap-2">
        <StatusDot status={node.status} />
        <span className="truncate text-sm font-semibold">{name}</span>
      </span>
      <span className="w-full truncate text-xs text-muted-foreground" title={line}>
        {line}
      </span>
      {texts ? (
        <>
          {percent !== null ? (
            <span className="block h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <span
                className={cn(
                  "block h-full rounded-full",
                  node.status === "attention" || node.status === "error" || percent >= 90
                    ? "bg-warning"
                    : "bg-info",
                )}
                style={{ width: `${percent}%` }}
              />
            </span>
          ) : null}
          <span className="flex w-full justify-between gap-2 text-xs tabular-nums">
            <span className="truncate">{texts.used}</span>
            {texts.forecast ? (
              <span
                className={cn(
                  "shrink-0",
                  texts.soon ? "font-semibold text-warning-text" : "text-muted-foreground",
                )}
              >
                {texts.forecast}
              </span>
            ) : null}
          </span>
        </>
      ) : null}
    </button>
  );
}

function Legend() {
  const { t } = useTranslation("resources");
  return (
    <div className="flex flex-wrap gap-x-3.5 gap-y-1 border-t px-3 py-2 text-xs text-muted-foreground">
      {(["running", "attention", "error", "idle"] as const).map((status) => (
        <span key={status} className="inline-flex items-center gap-1.5">
          <StatusDot status={status} />
          {t(`map.legend.${status}`)}
        </span>
      ))}
      <span>{t("map.legend.width")}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail and bottlenecks
// ---------------------------------------------------------------------------

function DetailPanel({
  node,
  focused,
  canFocus,
  onFocus,
}: {
  node: CapacityMapNode | null;
  focused: CapacityMapTenantRef | null;
  canFocus: boolean;
  onFocus: (tenantId: string | null) => void;
}) {
  const { t } = useTranslation("resources");
  const language = useLanguage();
  if (!node) {
    return (
      <section className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">
        {t("map.detail.none")}
      </section>
    );
  }
  const facts = nodeFacts(node, t, language);
  const note =
    node.kind === "more"
      ? t("map.detail.more")
      : node.column === "source" && node.count !== null && focused === null
        ? t("map.detail.group")
        : node.fill?.fullInDays != null
          ? t("map.detail.estimate")
          : null;
  return (
    <section
      className="flex flex-col gap-3 rounded-lg border bg-card p-4"
      data-slot="capacity-map-detail"
    >
      <div className="flex flex-col gap-0.5">
        <span className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
          {t(`map.kicker.${node.column}`)}
        </span>
        <h2 className="text-base font-semibold [overflow-wrap:anywhere]">{nodeName(node, t)}</h2>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5">
        {facts.map((fact) => (
          <div key={fact.key} className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-xs text-muted-foreground">{fact.label}</dt>
            <dd className="truncate font-mono text-sm font-semibold">{fact.value}</dd>
          </div>
        ))}
      </dl>
      {note ? <p className="text-sm text-muted-foreground">{note}</p> : null}
      {node.tenant && canFocus && focused?.id !== node.tenant.id ? (
        <Button type="button" onClick={() => onFocus(node.tenant?.id ?? null)}>
          {t("map.detail.focus")}
        </Button>
      ) : focused ? (
        <Button type="button" variant="outline" onClick={() => onFocus(null)}>
          {t("map.detail.all")}
        </Button>
      ) : null}
    </section>
  );
}

function Bottlenecks({
  map,
  onPick,
}: {
  map: CapacityMap;
  onPick: (nodeId: string | null, tenant: CapacityMapTenantRef | null) => void;
}) {
  const { t } = useTranslation("resources");
  const all = map.scope === "all" && map.focus === null;
  return (
    <section
      className="flex flex-col gap-2.5 rounded-lg border bg-card p-4"
      data-slot="capacity-map-bottlenecks"
    >
      <h2 className="text-sm font-semibold">{t("map.bottlenecks.title")}</h2>
      {map.bottlenecks.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("map.bottlenecks.none")}</p>
      ) : (
        <ul className="flex flex-col gap-1">
          {map.bottlenecks.map((bottleneck) => (
            <li
              key={`${bottleneck.kind}:${bottleneck.nodeId ?? ""}:${bottleneck.tenant?.id ?? ""}:${bottleneck.target?.id ?? ""}`}
            >
              <button
                type="button"
                onClick={() => onPick(bottleneck.nodeId, bottleneck.tenant)}
                className="flex w-full items-start gap-2.5 rounded-md p-1.5 text-left text-sm hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-1.5 size-2.5 flex-none rounded-[2px]",
                    bottleneck.severity === "critical" ? "bg-destructive" : "bg-warning",
                  )}
                />
                <span>
                  {all && bottleneck.tenant ? (
                    <strong className="font-semibold">{bottleneck.tenant.name}: </strong>
                  ) : null}
                  {bottleneckText(bottleneck, t)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {map.bottlenecksTruncated ? (
        <p className="text-xs text-muted-foreground">{t("map.bottlenecks.truncated")}</p>
      ) : null}
    </section>
  );
}
