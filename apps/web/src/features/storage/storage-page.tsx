import {
  Building,
  ChevronDown,
  Cloud,
  CopyPlus,
  HardDrive,
  Plus,
  Server,
  ShieldAlert,
} from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";

import { ErrorState } from "@/components/error-state";
import { RefreshButton } from "@/components/kit";
import { PageHeader } from "@/components/page-header";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { CopyDialog } from "./components/copy-dialog";
import { DefaultTargetCard } from "./components/default-target-card";
import { DeleteTargetDialog } from "./components/delete-target-dialog";
import { NodePairingDialog, NodeTargetDialog } from "./components/node-pairing-dialog";
import { RepositoryRepairCard } from "./components/repository-repair-card";
import { type TargetAction, TargetCard } from "./components/target-card";
import { TargetDialog } from "./components/target-dialog";
import { UsageCard } from "./components/usage-card";
import { ServerDiskWarning } from "./destination";
import { hasSecondLocation, primaryBlockedReason } from "./presenters";
import type { EditableKind, StorageTargetDto, StorageTargetList } from "./types";
import { useTargetList } from "./use-storage";

/** Which dialog is open, and for which target. */
type DialogState =
  | { kind: "create"; storageKind: EditableKind }
  | { kind: "pairNode" }
  | { kind: "edit"; target: StorageTargetDto }
  | { kind: "delete"; target: StorageTargetDto }
  | { kind: "promote"; target: StorageTargetDto }
  | { kind: "completeness"; target: StorageTargetDto }
  | null;

/**
 * Storage of the active tenant: usage and growth, the installation default
 * while it is the primary, and every configured target with its health and
 * WORM capability. Adding, editing, promoting and removing happen in dialogs.
 */
export function StoragePage() {
  const { t } = useTranslation("storage");
  const { t: tc } = useTranslation();
  const { query, tenantId, tenantName, canManage } = useTargetList();
  const [dialog, setDialog] = React.useState<DialogState>(null);
  const close = (open: boolean) => {
    if (!open) {
      setDialog(null);
    }
  };

  const onAction = (action: TargetAction, target: StorageTargetDto) => {
    setDialog({ kind: action, target });
  };

  const header = (
    <PageHeader
      title={t("title")}
      description={tenantName ? t("tenantScope", { tenant: tenantName }) : t("subtitle")}
    >
      {tenantId && canManage ? (
        <>
          <RefreshButton
            label={tc("actions.refresh")}
            fetching={query.isFetching}
            onRefresh={() => void query.refetch()}
          />
          <AddTargetMenu
            canManageLocal={query.data?.canManageLocal ?? false}
            onSelect={(storageKind) => setDialog({ kind: "create", storageKind })}
            onPairNode={() => setDialog({ kind: "pairNode" })}
          />
        </>
      ) : null}
    </PageHeader>
  );

  let body: React.ReactNode;
  if (!tenantId) {
    body = (
      <Alert variant="info">
        <Building />
        <AlertTitle>{t("noTenant.title")}</AlertTitle>
        <AlertDescription>{t("noTenant.description")}</AlertDescription>
      </Alert>
    );
  } else if (!canManage) {
    body = (
      <Alert variant="warning">
        <ShieldAlert />
        <AlertTitle>{tc("errors.title")}</AlertTitle>
        <AlertDescription>{tc("errors.forbidden")}</AlertDescription>
      </Alert>
    );
  } else {
    body = (
      <>
        {/* Backups on a disk of the server itself go down with the server. */}
        <ServerDiskWarning />
        <UsageCard />
        {/* The page heading already says "Repositories": the list is a region of that name, not a second heading. */}
        <section className="space-y-4" aria-label={t("targets.title")} data-slot="storage-targets">
          <p className="max-w-prose text-sm text-muted-foreground">{t("targets.description")}</p>
          {query.isPending ? (
            <TargetGridSkeleton />
          ) : query.isError ? (
            <ErrorState
              title={t("error.title")}
              error={query.error}
              onRetry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          ) : (
            <Targets
              list={query.data}
              onAction={onAction}
              onAddCopy={() => setDialog({ kind: "create", storageKind: "s3" })}
            />
          )}
        </section>
        <RepositoryRepairCard />
      </>
    );
  }

  const list = query.data;
  return (
    <div className="space-y-6">
      {header}
      {body}
      {list && dialog?.kind === "create" ? (
        <TargetDialog
          open
          onOpenChange={close}
          kind={dialog.storageKind}
          primaryBlocked={primaryBlockedReason(list)}
          keepBlocked={Boolean(list.switchBlockedBy)}
        />
      ) : null}
      {list && dialog?.kind === "pairNode" ? (
        <NodePairingDialog
          open
          onOpenChange={close}
          primaryBlocked={primaryBlockedReason(list)}
          keepBlocked={Boolean(list.switchBlockedBy)}
        />
      ) : null}
      {dialog?.kind === "edit" && dialog.target.kind === "node" ? (
        <NodeTargetDialog open onOpenChange={close} target={dialog.target} />
      ) : null}
      {list &&
      dialog?.kind === "edit" &&
      (dialog.target.kind === "local" || dialog.target.kind === "s3") ? (
        <TargetDialog
          open
          onOpenChange={close}
          kind={dialog.target.kind}
          target={dialog.target}
          primaryBlocked={null}
        />
      ) : null}
      {dialog?.kind === "delete" ? (
        <DeleteTargetDialog open onOpenChange={close} target={dialog.target} />
      ) : null}
      {list && (dialog?.kind === "promote" || dialog?.kind === "completeness") ? (
        <CopyDialog
          open
          onOpenChange={close}
          target={dialog.target}
          mode={dialog.kind}
          fromInstallationDefault={list.installationDefault.inUse}
        />
      ) : null}
    </div>
  );
}

function Targets({
  list,
  onAction,
  onAddCopy,
}: {
  list: StorageTargetList;
  onAction: (action: TargetAction, target: StorageTargetDto) => void;
  onAddCopy: () => void;
}) {
  const { t } = useTranslation("storage");
  const defaultCard = (
    <DefaultTargetCard
      installationDefault={list.installationDefault}
      primary={list.items.find((target) => target.role === "primary") ?? null}
      tenantHasData={list.tenantHasData}
    />
  );
  return (
    <div className="space-y-4">
      {hasSecondLocation(list) ? null : (
        <Alert variant="warning">
          <CopyPlus />
          <AlertTitle>{t("targets.singleLocation.title")}</AlertTitle>
          <AlertDescription className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <span>{t("targets.singleLocation.description")}</span>
            <Button variant="outline" size="sm" onClick={onAddCopy} className="shrink-0">
              <Plus />
              {t("actions.addCopy")}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {/* The installation default is always shown as an explicit choice: the primary while
          the tenant has none of its own (first), otherwise "not in use" (last). */}
      <div className="grid grid-cols-1 gap-4 *:min-w-0 lg:grid-cols-2 2xl:grid-cols-3">
        {list.installationDefault.inUse ? defaultCard : null}
        {list.items.map((target) => (
          <TargetCard key={target.id} target={target} onAction={onAction} />
        ))}
        {list.installationDefault.inUse ? null : defaultCard}
      </div>
    </div>
  );
}

function AddTargetMenu({
  canManageLocal,
  onSelect,
  onPairNode,
}: {
  canManageLocal: boolean;
  onSelect: (kind: EditableKind) => void;
  onPairNode: () => void;
}) {
  const { t } = useTranslation("storage");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button>
          <Plus />
          {t("actions.add")}
          <ChevronDown className="opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuItem onSelect={() => onSelect("s3")}>
          <Cloud />
          {t("actions.addS3")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onPairNode}>
          <Server />
          {t("actions.addNode")}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!canManageLocal} onSelect={() => onSelect("local")}>
          <HardDrive />
          <span className="flex flex-col">
            <span>{t("actions.addLocal")}</span>
            {canManageLocal ? null : (
              <span className="text-xs text-muted-foreground">
                {t("actions.localProviderOnly")}
              </span>
            )}
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TargetGridSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
      {[0, 1].map((index) => (
        <Card key={index} className="gap-3">
          <CardHeader className="flex flex-row items-start gap-3">
            <Skeleton className="size-9 rounded-lg" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          </CardHeader>
          <CardContent className="space-y-2">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-3 w-1/3" />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
