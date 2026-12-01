import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import {
  type CreateArchiveRestoreRequest,
  type CreateRestoreRequest,
  cancelRestoreJob,
  createArchiveRestore,
  createRestore,
  DEFAULT_TREE_SORT,
  fetchCalendar,
  fetchEntryPreview,
  fetchPeople,
  fetchPersonMemberships,
  fetchRestoreJob,
  fetchRestoreJobs,
  fetchRestoreTargets,
  fetchSnapshotObjects,
  fetchSnapshotSummary,
  fetchSnapshots,
  fetchTree,
  fetchVersions,
  type ObjectKind,
  type PeoplePage,
  type PeopleSection,
  type PersonMembershipsPage,
  type RestoreJob,
  restoreKeys,
  type SearchHit,
  type SearchResult,
  searchSnapshot,
  type Tree,
  type TreeEntry,
  type TreeSort,
} from "@/features/restore/api";
import { type ExplorerFilter, localDayInstant } from "@/features/restore/lib/explorer-search";
import { isLive } from "@/features/restore/lib/jobs";
import { fetchPages } from "@/lib/paged-list";
import { useSession } from "@/lib/session";

/**
 * Data hooks for the explorer and the restore jobs. Every key carries the
 * active tenant, and nothing runs before the session is settled.
 */

function useTenantScope() {
  const { status, activeTenant } = useSession();
  return { tenantId: activeTenant?.id ?? null, enabled: status === "authenticated" };
}

/** Snapshots are immutable once committed; browsing data may be cached generously. */
const SNAPSHOT_DATA_STALE_MS = 5 * 60_000;

/**
 * Every account the viewer may browse. `includeAll` also lists accounts
 * excluded from protection or without a restore point yet, for the
 * explorer's account list.
 */
export function useSnapshotObjects(includeAll = false) {
  const { tenantId, enabled } = useTenantScope();
  return useQuery({
    queryKey: restoreKeys.objects(tenantId, includeAll),
    queryFn: () => fetchSnapshotObjects(includeAll),
    enabled,
  });
}

/**
 * The explorer's left column, a page at a time (#49): people or sites, searched and filtered by
 * the API, so a tenant with tens of thousands of people never loads them all at once.
 */
export function usePeople(
  section: PeopleSection,
  q: string,
  kind: ObjectKind | null,
  active = true,
) {
  const { tenantId, enabled } = useTenantScope();
  return useInfiniteQuery({
    queryKey: restoreKeys.people(tenantId, section, q, kind),
    queryFn: ({ pageParam }) =>
      fetchPeople({ section, q, kind: kind ?? undefined, after: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last: PeoplePage) => last.next ?? undefined,
    enabled: enabled && active,
    placeholderData: keepPreviousData,
  });
}

/** The entry (a person, or a site) the given object belongs to; null when there is none. */
export function usePersonOf(objectId: string | null) {
  const { tenantId, enabled } = useTenantScope();
  return useQuery({
    queryKey: restoreKeys.personOf(tenantId, objectId),
    queryFn: async () =>
      (await fetchPeople({ section: "people", objectId: objectId as string })).items[0] ?? null,
    enabled: enabled && objectId !== null,
    // Moving between a person's areas keeps their entry on screen while the next one loads.
    placeholderData: keepPreviousData,
  });
}

/**
 * A person's Teams and sites (#89), page by page: the group mailboxes and sites they own or
 * belong to. `key` is the person's entry (`user:<id>`); null (no person, or a viewer who does
 * not see sites) asks nothing.
 */
export function usePersonMemberships(key: string | null) {
  const { tenantId, enabled } = useTenantScope();
  return useInfiniteQuery({
    queryKey: restoreKeys.memberships(tenantId, key),
    queryFn: ({ pageParam }) => fetchPersonMemberships({ key: key as string, after: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last: PersonMembershipsPage) => last.next ?? undefined,
    enabled: enabled && key !== null,
  });
}

/** How much a restore point holds per area, next to what the source reported (0.6.0). */
export function useSnapshotSummary(snapshotId: string | null) {
  const { tenantId, enabled } = useTenantScope();
  return useQuery({
    queryKey: restoreKeys.summary(tenantId, snapshotId),
    queryFn: () => fetchSnapshotSummary(snapshotId as string),
    enabled: enabled && snapshotId !== null,
    staleTime: SNAPSHOT_DATA_STALE_MS,
  });
}

export function useSnapshots(objectId: string | null) {
  const { tenantId, enabled } = useTenantScope();
  return useQuery({
    queryKey: restoreKeys.snapshots(tenantId, objectId),
    queryFn: () => fetchSnapshots(objectId as string),
    enabled: enabled && objectId !== null,
  });
}

/** The children of one folder, page by page (large mail folders), folders first. */
export function useTree(
  snapshotId: string | null,
  path: string,
  sort: TreeSort = DEFAULT_TREE_SORT,
) {
  const { tenantId, enabled } = useTenantScope();
  const query = useInfiniteQuery({
    queryKey: restoreKeys.tree(tenantId, snapshotId, path, sort),
    queryFn: ({ pageParam }) => fetchTree(snapshotId as string, path, { offset: pageParam, sort }),
    initialPageParam: 0,
    getNextPageParam: (last: Tree) =>
      last.hasMore ? last.offset + last.entries.length : undefined,
    enabled: enabled && snapshotId !== null,
    staleTime: SNAPSHOT_DATA_STALE_MS,
  });
  const pages = query.data?.pages ?? [];
  const entries: TreeEntry[] = pages.flatMap((page) => page.entries);
  return { ...query, tree: pages[0], entries, total: pages[0]?.total ?? 0 };
}

/**
 * A calendar between two instants, every series expanded (the month view), or the occurrences
 * of one series (`entryId`, the list's expanded series row).
 */
export function useCalendarView(
  snapshotId: string | null,
  window: { path: string; from: string; to: string; entryId?: string | null } | null,
) {
  const { tenantId, enabled } = useTenantScope();
  return useQuery({
    queryKey: restoreKeys.calendar(
      tenantId,
      snapshotId,
      window?.path ?? "",
      window?.from ?? "",
      window?.to ?? "",
      window?.entryId ?? null,
    ),
    queryFn: () => fetchCalendar(snapshotId as string, window as NonNullable<typeof window>),
    enabled: enabled && snapshotId !== null && window !== null,
    placeholderData: keepPreviousData,
    staleTime: SNAPSHOT_DATA_STALE_MS,
  });
}

/** The subfolders of one folder, for the folder tree. */
export function useFolders(snapshotId: string | null, path: string, enabled = true) {
  const scope = useTenantScope();
  return useQuery({
    queryKey: restoreKeys.folders(scope.tenantId, snapshotId, path),
    queryFn: () => fetchTree(snapshotId as string, path, { foldersOnly: true }),
    enabled: scope.enabled && enabled && snapshotId !== null,
    staleTime: SNAPSHOT_DATA_STALE_MS,
  });
}

export function useVersions(
  objectId: string | null,
  entry: Pick<TreeEntry, "path" | "itemId" | "kind"> | null,
  snapshotId: string | null,
) {
  const { tenantId, enabled } = useTenantScope();
  const path = entry?.path ?? "";
  const itemId = entry?.itemId ?? null;
  return useQuery({
    queryKey: restoreKeys.versions(tenantId, objectId, path, itemId, snapshotId),
    queryFn: () => fetchVersions(objectId as string, path, itemId, snapshotId),
    enabled: enabled && objectId !== null && entry !== null && entry.kind !== "folder",
  });
}

/** The reading pane's content for one mail entry; `null` while nothing is open. */
export function useEntryPreview(snapshotId: string | null, entryId: string | null) {
  const { tenantId, enabled } = useTenantScope();
  return useQuery({
    queryKey: restoreKeys.preview(tenantId, snapshotId, entryId),
    queryFn: () => fetchEntryPreview(snapshotId as string, entryId as string),
    enabled: enabled && snapshotId !== null && entryId !== null,
    staleTime: SNAPSHOT_DATA_STALE_MS,
  });
}

/**
 * Search within a snapshot (or across the restore points of a period), newest first, page by
 * page; `filter` is null while there is nothing to search for. The window's days are local and
 * inclusive; they go out as the instants they start and end.
 */
export function useSnapshotSearch(snapshotId: string | null, filter: ExplorerFilter | null) {
  const { tenantId, enabled } = useTenantScope();
  const request = filter
    ? {
        q: filter.q,
        from: filter.from === null ? null : localDayInstant(filter.from, "start"),
        to: filter.to === null ? null : localDayInstant(filter.to, "end"),
        across: filter.across,
      }
    : null;
  const query = useInfiniteQuery({
    queryKey: restoreKeys.search(tenantId, snapshotId, request ? JSON.stringify(request) : ""),
    queryFn: ({ pageParam }) =>
      searchSnapshot(snapshotId as string, request as NonNullable<typeof request>, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last: SearchResult) =>
      last.hasMore ? last.offset + last.hits.length : undefined,
    enabled: enabled && snapshotId !== null && request !== null,
    placeholderData: keepPreviousData,
    staleTime: SNAPSHOT_DATA_STALE_MS,
  });
  const pages = query.data?.pages ?? [];
  const hits: SearchHit[] = pages.flatMap((page) => page.hits);
  return { ...query, hits, total: pages[0]?.total ?? 0, first: pages[0] ?? null };
}

/** Suggestions for "restore into another account" (tenant admins only). */
export function useRestoreTargets(objectId: string | null, enabled: boolean) {
  const scope = useTenantScope();
  return useQuery({
    queryKey: restoreKeys.targets(scope.tenantId, objectId),
    queryFn: () => fetchRestoreTargets(objectId as string),
    enabled: scope.enabled && enabled && objectId !== null,
  });
}

export function useCreateRestore() {
  const queryClient = useQueryClient();
  const { tenantId } = useTenantScope();
  return useMutation({
    mutationFn: (request: CreateRestoreRequest) => createRestore(request),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: restoreKeys.jobs(tenantId) });
    },
  });
}

/** Archived mail back into its mailbox (the explorer's source "From the archive"). */
export function useCreateArchiveRestore() {
  const queryClient = useQueryClient();
  const { tenantId } = useTenantScope();
  return useMutation({
    mutationFn: (request: CreateArchiveRestoreRequest) => createArchiveRestore(request),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: restoreKeys.jobs(tenantId) });
    },
  });
}

/** Poll quickly while anything is queued or running, slowly otherwise. */
export const LIVE_POLL_MS = 3_000;
export const IDLE_POLL_MS = 30_000;

/** Restores per page of the "Recent restores" list. */
export const RESTORE_JOBS_PAGE = 100;

/** The newest `pages` pages of restores, and whether older ones exist. */
export function useRestoreJobs(pages = 1) {
  const { tenantId, enabled } = useTenantScope();
  return useQuery({
    queryKey: [...restoreKeys.jobs(tenantId), pages],
    queryFn: () =>
      fetchPages((offset) => fetchRestoreJobs(RESTORE_JOBS_PAGE, offset), RESTORE_JOBS_PAGE, pages),
    enabled,
    placeholderData: keepPreviousData,
    refetchInterval: (query) =>
      query.state.data?.items.some((job: RestoreJob) => isLive(job)) ? LIVE_POLL_MS : IDLE_POLL_MS,
  });
}

export function useRestoreJob(restoreId: string) {
  const { tenantId, enabled } = useTenantScope();
  return useQuery({
    queryKey: restoreKeys.job(tenantId, restoreId),
    queryFn: () => fetchRestoreJob(restoreId),
    enabled,
    refetchInterval: (query) =>
      query.state.data && isLive(query.state.data) ? LIVE_POLL_MS : false,
  });
}

export function useCancelRestore() {
  const queryClient = useQueryClient();
  const { tenantId } = useTenantScope();
  return useMutation({
    mutationFn: (restoreId: string) => cancelRestoreJob(restoreId),
    onSuccess: (detail) => {
      queryClient.setQueryData(restoreKeys.job(tenantId, detail.id), detail);
      void queryClient.invalidateQueries({ queryKey: restoreKeys.jobs(tenantId) });
    },
  });
}

/** The active tenant id, for URLs that cannot carry the tenant header (downloads). */
export function useActiveTenantId(): string | null {
  return useTenantScope().tenantId;
}
