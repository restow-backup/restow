import { INSTALLATION_DEFAULT_TARGET_ID } from "@restow/core";
import type { ProviderAccess } from "../../../lib/provider-access.js";
import { ProblemError } from "../../../problem.js";
import type { CapacityTenantDto } from "../dto.js";
import { type CapacityDeps, loadCapacity } from "../service.js";
import type { CapacityMapDto, CapacityMapTenantRef } from "./dto.js";
import {
  buildCapacityMap,
  buildTenantStates,
  type MapCopyState,
  type MapSourceCount,
  type MapTarget,
} from "./model.js";
import {
  type MapTargetRow,
  readMapCopies,
  readMapFailing,
  readMapRuns,
  readMapServer,
  readMapSources,
  readMapTargets,
} from "./read.js";

/**
 * The capacity map (dto.ts). Two layers: what changes slowly (which tenants, their sources,
 * targets, copies, fill and forecast) is read at most once a minute per set of tenants; what
 * goes on now (the runs and their rates, the queue, the server) is read on every request, a
 * handful of queries over all tenants at once (read.ts), so the map can refresh every few
 * seconds for hundreds of tenants.
 */

export const MAP_STRUCTURE_TTL_MS = 60_000;

interface Structure {
  scope: "all" | "tenant";
  tenants: CapacityMapTenantRef[];
  capacity: CapacityTenantDto[];
  sources: MapSourceCount[];
  targets: MapTargetRow[];
  copies: Map<string, MapCopyState>;
  /** Objects whose latest backup in the last 48 hours failed, per tenant (read.ts). */
  failing: Map<string, number>;
}

interface Kept {
  readAt: number;
  structure: Promise<Structure>;
}

/** Bounded: one entry per distinct set of tenants a viewer may see. */
const MAX_KEPT = 64;
const structures = new Map<string, Kept>();

/** Forget the kept structures (tests). */
export function clearCapacityMapCache(): void {
  structures.clear();
}

async function readStructure(
  deps: CapacityDeps,
  access: ProviderAccess | null,
): Promise<Structure> {
  const capacity = await loadCapacity(deps, access);
  const tenantIds = capacity.tenants.map((tenant) => tenant.tenantId);
  const [sources, targets, copies, failing] = await Promise.all([
    readMapSources(deps.providerDb, tenantIds),
    readMapTargets(deps.providerDb, tenantIds),
    readMapCopies(deps.providerDb, tenantIds),
    readMapFailing(deps.providerDb, tenantIds),
  ]);
  return {
    scope: capacity.scope,
    tenants: capacity.tenants.map((tenant) => ({ id: tenant.tenantId, name: tenant.name })),
    capacity: capacity.tenants,
    sources,
    targets,
    copies,
    failing,
  };
}

/** Which tenants a viewer sees decides the structure, not who the viewer is. */
function keyOf(access: ProviderAccess | null): string {
  if (access === null || access.allTenants) return "*";
  return [...access.tenantIds].sort().join(",");
}

/** The structure for this viewer, kept for {@link MAP_STRUCTURE_TTL_MS}. */
function structureFor(deps: CapacityDeps, access: ProviderAccess | null): Promise<Structure> {
  const key = keyOf(access);
  const now = Date.now();
  for (const [kept, entry] of structures) {
    if (now - entry.readAt > MAP_STRUCTURE_TTL_MS) structures.delete(kept);
  }
  const kept = structures.get(key);
  if (kept) return kept.structure;
  if (structures.size >= MAX_KEPT) {
    const oldest = structures.keys().next().value;
    if (oldest !== undefined) structures.delete(oldest);
  }
  const structure = readStructure(deps, access);
  const entry = { readAt: now, structure };
  structures.set(key, entry);
  structure.catch(() => {
    if (structures.get(key) === entry) structures.delete(key);
  });
  return structure;
}

/** The days until a tenant's repository runs full, from the capacity figures; null without. */
function fullInDays(tenant: CapacityTenantDto | undefined): number | null {
  return tenant?.state === "ok" ? (tenant.full?.estimateInDays ?? null) : null;
}

export async function loadCapacityMap(
  deps: CapacityDeps,
  access: ProviderAccess | null,
  focusId: string | null,
): Promise<CapacityMapDto> {
  const structure = await structureFor(deps, access);
  let focus: CapacityMapTenantRef | null = null;
  if (focusId !== null) {
    focus = structure.tenants.find((tenant) => tenant.id === focusId) ?? null;
    if (focus === null) {
      throw new ProblemError(404, "Tenant not found");
    }
  } else if (structure.scope === "tenant") {
    // An installation without the all-tenants view shows its one tenant.
    focus = structure.tenants[0] ?? null;
  }

  const tenantIds = structure.tenants.map((tenant) => tenant.id);
  const now = (deps.now ?? (() => new Date()))();
  const [runs, server, installationDefault] = await Promise.all([
    readMapRuns(deps.providerDb, tenantIds, now.getTime()),
    readMapServer(deps.providerDb, tenantIds),
    deps.installationDefault ? deps.installationDefault() : Promise.resolve(null),
  ]);

  const capacityOf = new Map(structure.capacity.map((tenant) => [tenant.tenantId, tenant]));
  const primaryOf = new Map<string, string>();
  for (const tenantId of tenantIds) primaryOf.set(tenantId, INSTALLATION_DEFAULT_TARGET_ID);
  for (const row of structure.targets) {
    if (row.role === "primary") primaryOf.set(row.tenantId, row.id);
  }

  const targets: MapTarget[] = [];
  const onDefault = tenantIds.filter((id) => primaryOf.get(id) === INSTALLATION_DEFAULT_TARGET_ID);
  const defaultUsed = onDefault.reduce(
    (sum, id) => sum + (capacityOf.get(id)?.chunkStoreBytes ?? 0),
    0,
  );
  targets.push({
    id: INSTALLATION_DEFAULT_TARGET_ID,
    name: null,
    role: "primary",
    kind: installationDefault?.primary.kind ?? "installation_default",
    tenantId: null,
    usedBytes: defaultUsed,
    totalBytes: null,
    fullInDays: null,
    status: "ok",
    copyOf: null,
    copy: null,
  });
  if (installationDefault?.copy) {
    const id = `${INSTALLATION_DEFAULT_TARGET_ID}:copy:0`;
    targets.push({
      id,
      name: null,
      role: "copy",
      kind: "local",
      tenantId: null,
      usedBytes: defaultUsed,
      totalBytes: null,
      fullInDays: null,
      status: "ok",
      copyOf: INSTALLATION_DEFAULT_TARGET_ID,
      copy: structure.copies.get(id) ?? null,
    });
  }
  for (const row of structure.targets) {
    const tenant = capacityOf.get(row.tenantId);
    const own = row.role === "primary";
    const limit = own && tenant?.limit.kind === "filesystem" ? tenant.limit : null;
    targets.push({
      id: row.id,
      name: row.name,
      role: row.role,
      kind: row.kind,
      tenantId: row.tenantId,
      usedBytes: row.bytesUsed,
      totalBytes: limit?.totalBytes ?? null,
      fullInDays: own ? fullInDays(tenant) : null,
      status: row.status,
      copyOf: row.role === "copy" ? (primaryOf.get(row.tenantId) ?? null) : null,
      copy: row.role === "copy" ? (structure.copies.get(row.id) ?? null) : null,
    });
  }

  const fullSoon = structure.capacity.flatMap((tenant) => {
    const days = fullInDays(tenant);
    return days === null ? [] : [{ tenantId: tenant.tenantId, inDays: days }];
  });

  const map = buildCapacityMap({
    now,
    scope: focus === null ? "all" : "tenant",
    focus,
    tenants: new Map(structure.tenants.map((tenant) => [tenant.id, tenant.name])),
    sources: structure.sources,
    runs: runs.map((run) => ({
      ...run,
      targetId: run.targetId ?? primaryOf.get(run.tenantId) ?? INSTALLATION_DEFAULT_TARGET_ID,
    })),
    targets,
    primaryOf,
    server,
    fullSoon,
  });
  const tenants = structure.scope === "all" ? structure.tenants : focus ? [focus] : [];
  return {
    generatedAt: now.toISOString(),
    tenants,
    tenantStates: buildTenantStates({
      tenantIds: tenants.map((tenant) => tenant.id),
      runs,
      targets,
      fullSoon,
      failing: structure.failing,
    }),
    ...map,
    scope: structure.scope === "tenant" ? "tenant" : map.scope,
  };
}
