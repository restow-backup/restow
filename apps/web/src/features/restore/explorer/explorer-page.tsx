import {
  ArchiveRestore,
  ArrowUp,
  ChevronDown,
  Download,
  FileSearch,
  FolderX,
  PanelLeft,
  SearchX,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { type LayoutStorage, useDefaultLayout } from "react-resizable-panels";

import { EmptyState, ErrorState, usePageWidth } from "@/components/kit";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ExportDialog, type ExportDialogRequest } from "@/features/exports/export-dialog";
import { ExportMenuItems } from "@/features/exports/export-menu-items";
import type {
  ObjectKind,
  PersonEntry,
  SearchHit,
  SnapshotObject,
  StoredVersion,
  TreeEntry,
  TreeSort,
  Version,
} from "@/features/restore/api";
import { RestoreDialog, type RestoreDialogRequest } from "@/features/restore/dialog/restore-dialog";
import { AccountList } from "@/features/restore/explorer/account-list";
import {
  ArchiveGapList,
  ArchiveGapReading,
  ArchiveRestoreDialog,
  type ArchiveRestoreRequest,
  ArchiveSourceEntry,
  holdsArchivedMail,
  useArchiveSourceAvailable,
} from "@/features/restore/explorer/archive-source";
import { AutoLoadMore } from "@/features/restore/explorer/auto-load-more";
import { Breadcrumbs } from "@/features/restore/explorer/breadcrumbs";
import { CalendarMonth, SeriesOccurrences } from "@/features/restore/explorer/calendar-view";
import { DateRangeFilter } from "@/features/restore/explorer/date-range-filter";
import { type DetailsActions, DetailsPanel } from "@/features/restore/explorer/details-panel";
import {
  NoAccountsState,
  NoRestorePointState,
  useCanProtect,
  useSeesAllAccounts,
} from "@/features/restore/explorer/empty-states";
import { objectLabel } from "@/features/restore/explorer/entry-icon";
import { FolderTree } from "@/features/restore/explorer/folder-tree";
import { ItemList } from "@/features/restore/explorer/item-list";
import { PersonAreas } from "@/features/restore/explorer/person-areas";
import { PersonMemberships } from "@/features/restore/explorer/person-memberships";
import { RestorePointBar } from "@/features/restore/explorer/restore-point-bar";
import { restorePointTime } from "@/features/restore/explorer/restore-point-label";
import { RestorePointSummary } from "@/features/restore/explorer/restore-point-summary";
import { SearchField } from "@/features/restore/explorer/search-field";
import { SelectionBar } from "@/features/restore/explorer/selection-bar";
import { isCalendarListing, monthOf } from "@/features/restore/lib/calendar";
import {
  activeFilter,
  activeQuery,
  type ExplorerFilter,
  withArchiveItem,
  withArchiveSource,
  withCalendarView,
  withDateRange,
  withFolder,
  withItem,
  withObject,
  withoutArchive,
  withQuery,
  withSnapshot,
  withSort,
} from "@/features/restore/lib/explorer-search";
import { normalizePath, parentPathOf } from "@/features/restore/lib/paths";
import { firstAreaOf } from "@/features/restore/lib/people";
import {
  deselectAll,
  EMPTY_SELECTION,
  type Selection,
  selectAll,
  selectionOf,
  toggle,
  toSelectedEntry,
} from "@/features/restore/lib/selection";
import {
  snapshotOfVersion,
  storedVersionEntry,
  versionEntry,
} from "@/features/restore/lib/versions";
import { useExplorerSearch } from "@/features/restore/navigation";
import { RestoreTabs } from "@/features/restore/restore-tabs";
import {
  usePeople,
  usePersonOf,
  useSnapshotSearch,
  useSnapshots,
  useTree,
} from "@/features/restore/use-restore-data";
import { RestorePointImmutabilityBadge } from "@/features/storage/components/restore-point-immutability";
import { RestorePointSuspicion, useOpenSuspicions } from "@/features/suspicion";
import { formatInteger } from "@/lib/format";
import { useSession } from "@/lib/session";
import { useMediaQuery } from "@/lib/use-media-query";

/**
 * `localStorage` wrapped for `react-resizable-panels`' `useDefaultLayout`, so
 * a private-browsing or storage-disabled failure never breaks the layout —
 * the pane sizes just stop being remembered (same reasoning as `@/i18n.ts`'s
 * own `localStorage` access).
 */
const panelLayoutStorage: LayoutStorage = {
  getItem: (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  setItem: (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Ignore storage access failures (private mode, disabled cookies).
    }
  },
};

/** Stable ids of the explorer's four panes, for `useDefaultLayout`'s `panelIds`. */
const PANEL_IDS = ["accounts", "tree", "items", "reading"];
/** `localStorage` key prefix `useDefaultLayout` saves the remembered pane sizes under, one per user. */
const PANEL_LAYOUT_PREFIX = "restow.restore.explorer.panels";

/**
 * The restore explorer: a full-width, four-pane layout — accounts, folders,
 * items, reading pane — with resizable panes remembered per user
 * (`useDefaultLayout` below). Pick an account and a restore point, browse
 * folders like a file manager, read a mail in place, select across folders,
 * and restore or download. Everything that identifies the view lives in the
 * URL.
 */
/** Mail files can be exported from mailboxes and IMAP accounts; drives and sites restore as a download. */
function exportsMail(kind: ObjectKind): boolean {
  return kind !== "onedrive" && kind !== "site";
}

export function ExplorerPage() {
  usePageWidth("full");
  const { t } = useTranslation("restore");
  // The summary sits next to the title, so it costs the panes no height: it follows the
  // restore point and folder of the address, which the shell keeps current.
  const [search] = useExplorerSearch();
  // The first page of people and of sites (every account, even one still without a restore
  // point): whether there is anything to browse, and where the explorer opens. The account list
  // shares these pages (same query keys) and loads the rest as it is scrolled.
  const people = usePeople("people", "", null);
  const sites = usePeople("sites", "", null);
  const first = people.data?.pages[0]?.items[0] ?? sites.data?.pages[0]?.items[0] ?? null;
  const canProtect = useCanProtect();
  const seesAll = useSeesAllAccounts();

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <RestoreTabs current="browse" />
      <PageHeader title={t("explorer.title")} description={t("explorer.subtitle")}>
        {search.source === "archive" ? null : (
          <RestorePointSummary
            snapshotId={search.snapshot ?? null}
            path={normalizePath(search.path)}
          />
        )}
      </PageHeader>

      {people.isPending || sites.isPending ? (
        <ExplorerSkeleton />
      ) : people.isError || sites.isError ? (
        <ErrorState
          title={t("explorer.object.loadError")}
          error={people.error ?? sites.error}
          onRetry={() => {
            void people.refetch();
            void sites.refetch();
          }}
          retrying={people.isFetching || sites.isFetching}
        />
      ) : first === null ? (
        <NoAccountsState canProtect={canProtect} seesAll={seesAll} />
      ) : (
        <ExplorerShell first={first} />
      )}
    </div>
  );
}

function ExplorerSkeleton() {
  return (
    <div className="grid min-h-0 flex-1 gap-2 lg:grid-cols-[16rem_16rem_minmax(0,1fr)_20rem]">
      <Skeleton className="hidden h-full lg:block" />
      <Skeleton className="hidden h-full lg:block" />
      <Skeleton className="h-full" />
      <Skeleton className="hidden h-full lg:block" />
    </div>
  );
}

/**
 * The four resizable panes and the restore point timeline along the bottom
 * edge, all mounted exactly once: switching account or restore point never remounts
 * any of this, it only swaps what each piece shows. That keeps the account
 * list's search text, filter, scroll position and focus intact across a
 * switch, and the panes never resize or flash — only the multi-select,
 * the open dialog and which entry was last opened reset (they belong to one
 * restore point, not to the explorer itself).
 */
function ExplorerShell({ first }: { first: PersonEntry }) {
  const { t } = useTranslation("restore");
  const { user } = useSession();
  const canProtect = useCanProtect();
  const seesAll = useSeesAllAccounts();
  const wide = useMediaQuery("(min-width: 1024px)");
  const [search, setSearch] = useExplorerSearch();

  // The entry the object of the address belongs to: the object itself and, for a person, their
  // other objects (the second column). Without an object, or one this viewer cannot see, the
  // explorer opens on the first entry: the viewer's own, else the first by name.
  const owner = usePersonOf(search.object ?? null);
  const person = owner.data?.key.startsWith("site:") ? null : (owner.data ?? null);
  const object = owner.data?.objects.find((candidate) => candidate.id === search.object) ?? null;
  const missing =
    !search.object || (owner.isSuccess && !owner.isPlaceholderData && object === null);
  React.useEffect(() => {
    if (missing) {
      const area = firstAreaOf(first);
      const fallback = area?.object ?? first.objects[0];
      if (fallback) {
        setSearch(withObject(fallback.id, area?.path || undefined), { replace: true });
      }
    }
  }, [missing, first, setSearch]);

  const objectId = object?.id ?? null;
  // The restore points load alongside the owner's entry, not after it: the address already
  // names the object, and the API checks access itself. Once the entry says the object is not
  // this viewer's (`missing`), its query is dropped again.
  const restorePoints = useSnapshots(objectId ?? (missing ? null : (search.object ?? null)));
  const restorePoint =
    restorePoints.data?.find((candidate) => candidate.id === search.snapshot) ?? null;
  const latest = restorePoints.data?.[0] ?? null;
  // Accounts whose newest restore point shows signs of ransomware, for the account list.
  const openSuspicions = useOpenSuspicions();
  const suspicious = React.useMemo(
    () =>
      new Set(
        (openSuspicions.data?.objects ?? [])
          .filter((entry) => entry.objectKind === "m365")
          .map((entry) => entry.objectId),
      ),
    [openSuspicions.data],
  );
  const suspicionPoints = React.useMemo(
    () =>
      (restorePoints.data ?? []).map((point) => ({ id: point.id, time: restorePointTime(point) })),
    [restorePoints.data],
  );
  React.useEffect(() => {
    if (objectId && !restorePoint && latest) {
      // The newest restore point as the default, without leaving the archive source.
      setSearch({ ...search, snapshot: latest.id }, { replace: true });
    }
  }, [objectId, restorePoint, latest, search, setSearch]);

  const snapshotId = restorePoint?.id ?? null;
  const path = normalizePath(search.path);
  const query = activeQuery(search);
  // Text, a date window or both: the list then shows hits across the restore point, newest first.
  const filter = activeFilter(search);
  const filtering = filter !== null;
  const calendar = object !== null && isCalendarListing(object.kind, path);
  // `upcoming` orders events only; anywhere else it is the default order.
  const sort: TreeSort = search.sort === "upcoming" && !calendar ? "date" : (search.sort ?? "date");
  const monthView = calendar && search.view === "month" && !filtering;
  const month = search.month ?? monthOf(new Date());
  const tree = useTree(monthView ? null : snapshotId, path, sort);
  const results = useSnapshotSearch(snapshotId, filter);

  // The source "From the archive" (#48): administrators, a tenant with an archive, an object
  // whose mail the archive holds. Anyone else never gets the entry nor the list.
  const archiveAvailable = useArchiveSourceAvailable();
  const archiveObjects = archiveAvailable
    ? (person ? person.objects : object ? [object] : []).filter(holdsArchivedMail)
    : [];
  const archiveView =
    search.source === "archive" &&
    object !== null &&
    archiveObjects.some((candidate) => candidate.id === object.id);
  const [archiveDialog, setArchiveDialog] = React.useState<ArchiveRestoreRequest | null>(null);

  const [selection, setSelection] = React.useState<Selection>(EMPTY_SELECTION);
  const [dialog, setDialog] = React.useState<RestoreDialogRequest | null>(null);
  const [exportDialog, setExportDialog] = React.useState<ExportDialogRequest | null>(null);
  const [opened, setOpened] = React.useState<TreeEntry | null>(null);

  // A new restore point starts with its own selection: resetting these on
  // its id, rather than remounting the panes to get the same effect, keeps
  // the account list and the pane sizes untouched across the switch.
  // biome-ignore lint/correctness/useExhaustiveDependencies: snapshotId is the reset trigger, not a value the effect reads.
  React.useEffect(() => {
    setSelection(EMPTY_SELECTION);
    setDialog(null);
    setExportDialog(null);
    setOpened(null);
  }, [snapshotId]);

  const entries: TreeEntry[] = filtering ? results.hits : tree.entries;
  const itemPath = normalizePath(search.item) || null;
  const detail =
    itemPath === null
      ? null
      : (entries.find((entry) => entry.path === itemPath) ??
        (opened?.path === itemPath ? opened : null));

  const openFolder = (folderPath: string) => setSearch(withFolder(search, folderPath));
  const openEntry = (entry: TreeEntry) => {
    if (entry.kind === "folder") {
      openFolder(entry.path);
      return;
    }
    // A hit of a search across a period may come from another restore point: open it there, so
    // its preview, versions and restore all read that restore point (the search stays).
    const hitSnapshot = (entry as Partial<SearchHit>).snapshotId;
    if (hitSnapshot && hitSnapshot !== snapshotId) {
      setOpened(entry);
      setSearch(withItem(withSnapshot(search, hitSnapshot), entry.path));
      return;
    }
    setOpened(entry);
    setSearch(withItem(search, entry.path));
  };
  // Up/Down keyboard moves through the item list: same destination as
  // `openEntry`, but *replaces* the current history entry. Otherwise every
  // keystroke pushes a new one (a click plus three ArrowDown presses grew
  // history by four), and holding the key floods Back with every message
  // it passed over.
  const navigateEntry = (entry: TreeEntry) => {
    setOpened(entry);
    setSearch(withItem(search, entry.path), { replace: true });
  };
  const closeDetails = () => setSearch(withItem(search, undefined));
  const restoreScope = (scopeSelection: Selection, target: "original" | "download") => {
    if (!object || !restorePoint) {
      return;
    }
    setDialog({
      object,
      snapshot: restorePoint,
      scope: { kind: "selection", selection: scopeSelection },
      target,
    });
  };
  // Mail export: a selection, the folder being browsed (`folderOnly`), or everything.
  const exportScope = (scopeSelection: Selection | null) => {
    if (!object || !restorePoint || !exportsMail(object.kind)) {
      return;
    }
    setExportDialog({
      origin: "snapshot",
      object,
      snapshot: restorePoint,
      scope: scopeSelection
        ? { kind: "selection", selection: scopeSelection }
        : { kind: "everything" },
    });
  };
  const exportFrom = (folderOnly: boolean) =>
    exportScope(
      folderOnly
        ? selectionOf({ path, kind: "folder", itemId: null, subject: null, size: 0 })
        : null,
    );

  const detailActions: DetailsActions = {
    onClose: closeDetails,
    onOpenFolder: openFolder,
    onReveal: (entry: TreeEntry) => {
      setOpened(entry);
      setSearch({ ...withFolder(search, parentPathOf(entry.path)), item: entry.path });
    },
    onRestore: (entry: TreeEntry, target) =>
      restoreScope(selectionOf(toSelectedEntry(entry)), target),
    onShowVersion: (version: Version) =>
      setSearch({
        ...search,
        snapshot: version.snapshotId,
        path: parentPathOf(version.path),
        item: version.path,
        q: undefined,
      }),
    onRestoreVersion: (version: Version, target) => {
      if (!detail || !object) return;
      setDialog({
        object,
        snapshot: snapshotOfVersion(version, restorePoints.data),
        scope: { kind: "selection", selection: selectionOf(versionEntry(version, detail)) },
        target,
      });
    },
    onDownloadStored: (version: StoredVersion) => {
      if (!object || !restorePoint) return;
      setDialog({
        object,
        snapshot: restorePoint,
        scope: { kind: "selection", selection: selectionOf(storedVersionEntry(version)) },
        onlyTarget: "download",
      });
    },
  };

  const archiveItemId = archiveView ? (search.archiveItem ?? null) : null;
  const details = archiveView ? (
    archiveItemId && object ? (
      <ArchiveGapReading
        itemId={archiveItemId}
        onClose={() => setSearch(withArchiveItem(search, undefined))}
        onRestore={() => setArchiveDialog({ object, itemIds: [archiveItemId] })}
      />
    ) : null
  ) : detail && object && restorePoint ? (
    <DetailsPanel
      entry={detail}
      object={object}
      snapshot={restorePoint}
      canReveal={filtering || parentPathOf(detail.path) !== path}
      {...detailActions}
    />
  ) : null;

  const accountList = (
    <AccountList
      value={objectId}
      onChange={(id, areaPath) => setSearch(withObject(id, areaPath))}
      suspicious={suspicious}
    />
  );

  // Below `lg` the account list is not a pane: this opens it as a sheet. It
  // sits with the file manager's own controls, so the explorer needs no
  // toolbar row of its own for it.
  const accountsTrigger = wide ? null : (
    <Sheet>
      <SheetTrigger asChild>
        <Button variant="outline" size="icon-sm" aria-label={t("explorer.accounts.title")}>
          <PanelLeft />
        </Button>
      </SheetTrigger>
      <SheetContent side="left" className="w-full max-w-xs p-0 sm:max-w-xs">
        <SheetTitle className="sr-only">{t("explorer.accounts.title")}</SheetTitle>
        {accountList}
      </SheetContent>
    </Sheet>
  );

  // Whether there is a restore point to actually browse: distinct from
  // `restorePoints.isPending` so a *known* empty or failed result (this
  // account has never been backed up, or the request failed) stops showing
  // loading skeletons and inert controls forever instead of resolving into
  // real content.
  const restorePointsKnown = !restorePoints.isPending;
  const restorePointsAvailable = restorePoints.isError
    ? false
    : (restorePoints.data?.length ?? 0) > 0;
  const restorePointReady = Boolean(object && restorePoint);

  // Below the folders: the archived mail since the newest backup, one entry per account
  // with mail (a person may have a mailbox and an IMAP account).
  const archiveEntries =
    archiveObjects.length > 0 ? (
      <div className="mt-2 space-y-0.5 border-t border-border pt-2">
        {archiveObjects.map((candidate) => (
          <ArchiveSourceEntry
            key={candidate.id}
            active={archiveView && object?.id === candidate.id}
            label={archiveObjects.length > 1 ? objectLabel(candidate) : undefined}
            onOpen={() =>
              setSearch(withArchiveSource({ ...search, object: candidate.id, snapshot: undefined }))
            }
          />
        ))}
      </div>
    ) : null;

  const folderTreePane = person ? (
    <div className="h-full overflow-y-auto p-2">
      <PersonAreas
        person={person}
        objectId={objectId}
        path={path}
        snapshotId={restorePoint?.id ?? null}
        restorePointsKnown={restorePointsKnown && !restorePointsAvailable}
        onArea={(link) => setSearch(withObject(link.object.id, link.path || undefined))}
        onOpenFolder={openFolder}
      />
      {archiveEntries}
      {/* A person's Teams and sites (#89); sites are for restore operators and admins only. */}
      {seesAll && person.key.startsWith("user:") ? (
        <PersonMemberships
          personKey={person.key}
          // A group mailbox opens on its first area (the group calendar), like its own entry.
          onOpen={(target) =>
            setSearch(withObject(target.id, target.kind === "group" ? "calendar" : undefined))
          }
        />
      ) : null}
    </div>
  ) : object && restorePoint ? (
    <div className="h-full overflow-y-auto p-2">
      <FolderTree
        snapshotId={restorePoint.id}
        object={object}
        currentPath={path}
        onOpen={openFolder}
      />
      {archiveEntries}
    </div>
  ) : object && restorePointsKnown && !restorePointsAvailable ? (
    <div className="h-full overflow-y-auto p-2">
      <p className="p-1 text-xs text-muted-foreground">{t("explorer.restorePoint.none")}</p>
      {archiveEntries}
    </div>
  ) : (
    <div className="space-y-2 p-3">
      <Skeleton className="h-6 w-3/4" />
      <Skeleton className="h-5 w-1/2" />
      <Skeleton className="h-5 w-2/3" />
    </div>
  );

  const itemListPane =
    archiveView && object ? (
      <ArchiveGapList
        object={object}
        openItemId={archiveItemId}
        leading={accountsTrigger}
        onOpen={(itemId) => setSearch(withArchiveItem(search, itemId))}
        onBack={() => setSearch(withoutArchive(search))}
        onRestore={(itemIds) => setArchiveDialog({ object, itemIds })}
      />
    ) : (
      <div className="flex h-full min-h-0 flex-col">
        {object ? (
          <ItemListHeader
            query={query}
            filter={filter}
            path={path}
            rootLabel={objectLabel(object)}
            objectKind={object.kind}
            sort={sort}
            calendar={calendar}
            view={monthView ? "month" : "list"}
            onViewChange={(view) => setSearch(withCalendarView(search, view, month))}
            resultCount={results.total}
            searching={results.isFetching}
            onDateRange={(from, to, across) => setSearch(withDateRange(search, from, to, across))}
            restorePointReady={restorePointReady}
            leading={accountsTrigger}
            onOpenFolder={openFolder}
            onSortChange={(next) => setSearch(withSort(search, next))}
            searchValue={search.q ?? ""}
            onSearchCommit={(q) => setSearch(withQuery(search, q), { replace: true })}
            onWholeRestore={() =>
              restorePoint &&
              setDialog({
                object,
                snapshot: restorePoint,
                scope: { kind: "everything" },
                target: "original",
              })
            }
            onWholeDownload={() =>
              restorePoint &&
              setDialog({
                object,
                snapshot: restorePoint,
                scope: { kind: "everything" },
                target: "download",
              })
            }
            onExport={exportsMail(object.kind) ? exportFrom : undefined}
          />
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {restorePoints.isError ? (
            <div className="p-4">
              <ErrorState
                title={t("explorer.restorePoint.loadError")}
                error={restorePoints.error}
                onRetry={() => void restorePoints.refetch()}
                retrying={restorePoints.isFetching}
              />
            </div>
          ) : restorePoints.data && restorePoints.data.length === 0 ? (
            <div className="p-4">
              <NoRestorePointState canProtect={canProtect} />
            </div>
          ) : !object || !restorePoint ? (
            <div className="space-y-2 p-4">
              {Array.from({ length: 6 }, (_, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
                <Skeleton key={index} className="h-9 w-full" />
              ))}
            </div>
          ) : monthView ? (
            <CalendarMonth
              snapshotId={restorePoint.id}
              path={path}
              month={month}
              activePath={itemPath}
              onMonthChange={(next) => setSearch(withCalendarView(search, "month", next))}
              onOpen={openEntry}
            />
          ) : (
            <ListContent
              filter={filter}
              snapshotId={snapshotId}
              tree={tree}
              results={results}
              path={path}
              entries={entries}
              onOpenFolder={openFolder}
            >
              <ItemList
                entries={entries}
                objectKind={object.kind}
                selection={selection}
                activePath={itemPath}
                showLocation={filtering}
                onToggle={(entry) => setSelection((current) => toggle(current, entry))}
                onToggleAll={(select) =>
                  setSelection((current) =>
                    select ? selectAll(current, entries) : deselectAll(current, entries),
                  )
                }
                onOpen={openEntry}
                onNavigate={navigateEntry}
                calendar={calendar && !filtering}
                renderSeries={(entry) => (
                  <SeriesOccurrences
                    snapshotId={restorePoint.id}
                    entry={entry}
                    onOpen={openEntry}
                  />
                )}
              />
            </ListContent>
          )}
        </div>
      </div>
    );

  const readingPane = (
    <div className="h-full overflow-y-auto p-4">{details ?? <DetailsPlaceholder />}</div>
  );

  const layoutId = `${PANEL_LAYOUT_PREFIX}.${user?.id ?? "anon"}`;
  const savedLayout = useDefaultLayout({
    id: layoutId,
    storage: panelLayoutStorage,
    panelIds: PANEL_IDS,
  });

  return (
    <>
      {wide ? (
        <ResizablePanelGroup
          orientation="horizontal"
          defaultLayout={savedLayout.defaultLayout}
          onLayoutChanged={savedLayout.onLayoutChanged}
          className="min-h-0 flex-1 rounded-lg border border-border"
        >
          {/* Defaults favour the items pane over the accounts/tree ones: the
              item list's own columns hide below `@lg`/`@xl`/`@3xl`
              container-query widths (item-list.tsx), so at a common laptop
              window width (1280px) the old 18/16/38/28 split left the items
              pane under 400px wide — Date and From both hidden, nothing
              past Subject and Size. This split still leaves every pane
              comfortably above its own `minSize`, and a saved layout
              (`useDefaultLayout` above) always wins over these once the
              person has resized anything themselves. */}
          {/* The account column keeps room for a person's name, their accounts' sizes and badges:
              at a laptop width a share of the width alone left it so narrow that names broke
              letter by letter. */}
          <ResizablePanel id="accounts" defaultSize="18%" minSize="230px" maxSize="30%">
            {accountList}
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel id="tree" defaultSize="14%" minSize="180px" maxSize="28%">
            {folderTreePane}
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel id="items" defaultSize="46%" minSize="22%">
            {itemListPane}
          </ResizablePanel>
          <ResizableHandle withHandle />
          <ResizablePanel id="reading" defaultSize="22%" minSize="200px">
            {readingPane}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border">
          {itemListPane}
        </div>
      )}

      {wide ? null : (
        <Sheet
          open={details !== null}
          onOpenChange={(open) =>
            open
              ? undefined
              : archiveView
                ? setSearch(withArchiveItem(search, undefined))
                : closeDetails()
          }
        >
          <SheetContent
            side="right"
            hideClose
            className="w-full max-w-md overflow-y-auto p-4 sm:max-w-md"
            aria-describedby={undefined}
          >
            <SheetTitle className="sr-only">{t("details.title")}</SheetTitle>
            {details}
          </SheetContent>
        </Sheet>
      )}

      {selection.size > 0 && !archiveView ? (
        <SelectionBar
          selection={selection}
          onClear={() => setSelection(EMPTY_SELECTION)}
          onRestore={() => restoreScope(selection, "original")}
          onDownload={() => restoreScope(selection, "download")}
          onExport={object && exportsMail(object.kind) ? () => exportScope(selection) : undefined}
        />
      ) : null}

      {/* Signs of ransomware in this account's restore points (docs/RANSOMWARE.md). */}
      <RestorePointSuspicion
        target={objectId ? { kind: "m365", objectId } : null}
        objectName={object?.displayName ?? object?.externalId ?? ""}
        points={suspicionPoints}
        selected={suspicionPoints.find((point) => point.id === restorePoint?.id) ?? null}
        onPick={(point) => setSearch(withSnapshot(search, point.id))}
      />

      <RestorePointBar
        restorePoints={restorePoints.data}
        loading={restorePoints.isPending}
        failed={restorePoints.isError}
        value={snapshotId}
        onChange={(id) => setSearch(withSnapshot(search, id))}
        objectId={objectId}
        // Whether the chosen restore point is immutable, as its storage reports it.
        aside={<RestorePointImmutabilityBadge snapshotId={snapshotId} />}
      />

      <RestoreDialog
        request={dialog}
        onClose={() => setDialog(null)}
        onStarted={() => {
          if (dialog?.scope.kind === "selection" && dialog.scope.selection === selection) {
            setSelection(EMPTY_SELECTION);
          }
        }}
      />

      <ExportDialog request={exportDialog} onClose={() => setExportDialog(null)} />

      <ArchiveRestoreDialog request={archiveDialog} onClose={() => setArchiveDialog(null)} />
    </>
  );
}

function ItemListHeader({
  query,
  filter,
  path,
  rootLabel,
  objectKind,
  sort,
  calendar,
  view,
  onViewChange,
  resultCount,
  searching,
  restorePointReady,
  leading,
  onOpenFolder,
  onSortChange,
  searchValue,
  onSearchCommit,
  onWholeRestore,
  onWholeDownload,
  onExport,
  onDateRange,
}: {
  query: string | null;
  filter: ExplorerFilter | null;
  path: string;
  rootLabel: string;
  objectKind: SnapshotObject["kind"];
  sort: TreeSort;
  /** The folder is a calendar: sort by when, offer the month view. */
  calendar: boolean;
  view: "list" | "month";
  onViewChange: (view: "list" | "month") => void;
  resultCount: number;
  searching: boolean;
  /** Whether there is a browsed restore point to sort, search or restore from. */
  restorePointReady: boolean;
  /** Shown before everything else in the first row (the account list's trigger on narrow screens). */
  leading: React.ReactNode;
  onOpenFolder: (path: string) => void;
  onSortChange: (sort: TreeSort) => void;
  searchValue: string;
  onSearchCommit: (query: string) => void;
  onWholeRestore: () => void;
  onWholeDownload: () => void;
  /** Opens the export dialog for the current folder or everything; absent where mail cannot be exported. */
  onExport?: (folderOnly: boolean) => void;
  onDateRange: (from: string | null, to: string | null, across?: "period" | null) => void;
}) {
  const { t } = useTranslation("restore");
  return (
    <div className="space-y-2 border-b border-border px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        {leading}
        {filter ? (
          <SearchHeading query={query} filter={filter} count={resultCount} loading={searching} />
        ) : (
          <>
            {path ? (
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={() => onOpenFolder(parentPathOf(path))}
                aria-label={t("explorer.actions.up")}
              >
                <ArrowUp />
              </Button>
            ) : null}
            {/* `min-w-40` (not `min-w-0`): with `flex-wrap`, a flexed item
                still shrinks to fit its line before the row wraps, which
                squeezed this breadcrumb to single characters in a narrow
                pane instead of pushing the sort toggle to its own line. A
                real minimum width makes the *later* items wrap instead. */}
            <div className="min-w-40 flex-1">
              <Breadcrumbs
                path={path}
                rootLabel={rootLabel}
                objectKind={objectKind}
                onOpen={onOpenFolder}
              />
            </div>
            {calendar ? (
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                value={view}
                onValueChange={(next) => next && onViewChange(next as "list" | "month")}
                aria-label={t("explorer.calendar.viewLabel")}
                disabled={!restorePointReady}
                data-slot="calendar-view-toggle"
              >
                <ToggleGroupItem value="list">{t("explorer.calendar.list")}</ToggleGroupItem>
                <ToggleGroupItem value="month">{t("explorer.calendar.month")}</ToggleGroupItem>
              </ToggleGroup>
            ) : null}
            {calendar && view === "month" ? null : (
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                value={sort}
                onValueChange={(next) => next && onSortChange(next as TreeSort)}
                aria-label={t("explorer.sort.label")}
                disabled={!restorePointReady}
              >
                <ToggleGroupItem value="date">
                  {t(calendar ? "explorer.sort.newest" : "explorer.sort.date")}
                </ToggleGroupItem>
                {calendar ? (
                  <ToggleGroupItem value="upcoming">{t("explorer.sort.upcoming")}</ToggleGroupItem>
                ) : null}
                <ToggleGroupItem value="name">{t("explorer.sort.name")}</ToggleGroupItem>
              </ToggleGroup>
            )}
          </>
        )}
        <WholeSnapshotMenu
          disabled={!restorePointReady}
          onRestore={onWholeRestore}
          onDownload={onWholeDownload}
          onExport={onExport}
          inFolder={!filter && path !== ""}
        />
      </div>
      <div className="flex items-end gap-2">
        <div className="min-w-0 flex-1">
          <SearchField
            value={searchValue}
            onCommit={onSearchCommit}
            disabled={!restorePointReady}
          />
        </div>
        <DateRangeFilter
          from={filter?.from ?? null}
          to={filter?.to ?? null}
          across={filter?.across ?? "point"}
          disabled={!restorePointReady}
          onChange={onDateRange}
        />
      </div>
    </div>
  );
}

function SearchHeading({
  query,
  filter,
  count,
  loading,
}: {
  query: string | null;
  filter: ExplorerFilter;
  count: number;
  loading: boolean;
}) {
  const { t, i18n } = useTranslation("restore");
  const language = i18n.resolvedLanguage ?? i18n.language;
  const total = formatInteger(count, language);
  return (
    <p className="min-w-0 flex-1 truncate text-sm" aria-live="polite" aria-busy={loading}>
      {query
        ? t("explorer.search.results", { count, total, query })
        : t("explorer.range.results", { count, total })}
      {filter.from || filter.to ? (
        <span className="text-muted-foreground">
          {" · "}
          {rangeLabel(t, filter, language)}
        </span>
      ) : null}
    </p>
  );
}

/** "Jan 1, 2025 – Mar 31, 2025", "from Jan 1, 2025", "until Mar 31, 2025". */
function rangeLabel(
  t: ReturnType<typeof useTranslation<"restore">>["t"],
  filter: ExplorerFilter,
  language: string,
): string {
  const day = (value: string) =>
    new Date(`${value}T12:00:00`).toLocaleDateString(language, { dateStyle: "medium" });
  const key = filter.from && filter.to ? "between" : filter.from ? "since" : "until";
  return t(`explorer.range.${key}${filter.across === "period" ? "Period" : ""}`, {
    from: filter.from ? day(filter.from) : "",
    to: filter.to ? day(filter.to) : "",
  });
}

function WholeSnapshotMenu({
  disabled,
  onRestore,
  onDownload,
  onExport,
  inFolder,
}: {
  disabled: boolean;
  onRestore: () => void;
  onDownload: () => void;
  onExport?: (folderOnly: boolean) => void;
  inFolder: boolean;
}) {
  const { t } = useTranslation("restore");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" disabled={disabled}>
          {t("explorer.whole.trigger")}
          <ChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>{t("explorer.whole.label")}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onRestore}>
          <ArchiveRestore />
          {t("explorer.whole.restore")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onDownload}>
          <Download />
          {t("explorer.whole.download")}
        </DropdownMenuItem>
        {onExport ? <ExportMenuItems inFolder={inFolder} onExport={onExport} /> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DetailsPlaceholder() {
  const { t } = useTranslation("restore");
  return (
    <EmptyState
      icon={FileSearch}
      title={t("details.title")}
      description={t("details.empty")}
      variant="plain"
    />
  );
}

/** Loading, failure and empty states around the listing; the list renders when there is data. */
function ListContent({
  filter,
  tree,
  results,
  path,
  entries,
  onOpenFolder,
  children,
}: {
  filter: ExplorerFilter | null;
  snapshotId: string | null;
  tree: ReturnType<typeof useTree>;
  results: ReturnType<typeof useSnapshotSearch>;
  path: string;
  entries: TreeEntry[];
  onOpenFolder: (path: string) => void;
  children: React.ReactNode;
}) {
  const { t, i18n } = useTranslation("restore");
  const language = i18n.resolvedLanguage ?? i18n.language;
  const source = filter ? results : tree;

  if (source.isPending) {
    return (
      <div className="space-y-2 p-4">
        {Array.from({ length: 6 }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static placeholder rows
          <Skeleton key={index} className="h-9 w-full" />
        ))}
      </div>
    );
  }
  if (source.isError) {
    return (
      <div className="p-4">
        <ErrorState
          title={t(filter ? "explorer.search.loadError" : "explorer.loadError")}
          error={source.error}
          onRetry={() => void source.refetch()}
          retrying={source.isFetching}
        />
      </div>
    );
  }
  if (entries.length === 0) {
    return (
      <div className="p-4">
        {filter ? (
          <EmptyState
            icon={SearchX}
            title={
              filter.q ? t("explorer.search.none", { query: filter.q }) : t("explorer.range.none")
            }
            description={t(
              filter.across === "period"
                ? "explorer.range.noneDescriptionPeriod"
                : "explorer.search.noneDescription",
            )}
          />
        ) : (
          <EmptyState
            icon={FolderX}
            title={t(path ? "explorer.empty" : "explorer.emptyRoot")}
            description={path ? t("explorer.emptyDescription") : undefined}
            actions={
              path ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenFolder(parentPathOf(path))}
                >
                  <ArrowUp />
                  {t("explorer.actions.up")}
                </Button>
              ) : undefined
            }
          />
        )}
      </div>
    );
  }

  const shown = formatInteger(entries.length, language);
  const folders = entries.filter((entry) => entry.kind === "folder").length;
  const pager = filter ? results : tree;
  return (
    <>
      {children}
      <div className="space-y-2 border-t border-border px-4 py-3 text-xs text-muted-foreground">
        <p>
          {filter
            ? t(
                filter.across === "period"
                  ? "explorer.search.shownPeriod"
                  : "explorer.search.shown",
                { shown, total: formatInteger(results.total, language) },
              )
            : folders === entries.length && !tree.hasNextPage
              ? t("explorer.shownFolders", { count: folders, shown })
              : t("explorer.shown", {
                  shown,
                  total: formatInteger(tree.total, language),
                })}
        </p>
        {pager.hasNextPage ? (
          <AutoLoadMore
            loading={pager.isFetchingNextPage}
            onMore={() => void pager.fetchNextPage()}
            label={t("explorer.actions.loadMore")}
          />
        ) : null}
      </div>
    </>
  );
}
