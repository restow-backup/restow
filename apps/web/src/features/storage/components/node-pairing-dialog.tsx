import { useMutation, useQuery } from "@tanstack/react-query";
import { CircleCheck, Hourglass, RotateCcw, Server } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";

import { Field } from "@/components/forms/field";
import { LogBlock } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/sonner";
import { formatBytes, formatDateTime } from "@/lib/format";
import { fetchNodePairing, revokeNodePairing, startNodePairing } from "../api";
import type { AssignableRole, MigrationMode, NodePairing, StorageTargetDto } from "../types";
import { useCreateTarget, useStorageScope, useTestTarget, useUpdateTarget } from "../use-storage";
import { NodeSetupDialog } from "./node-setup-dialog";
import { RoleField, targetDialogClass } from "./target-dialog";

/** How often the dialog asks whether the node has paired. */
const POLL_MS = 3_000;

/** The command run at the node; the address is what the admin typed, or a placeholder. */
export function pairCommand(code: string, address: string): string {
  const target = address.trim() || "https://NODE-ADDRESS:8443";
  return `restow-store pair --code '${code}' --address ${target}`;
}

/** The node's host as a default name of the new repository. */
export function defaultNodeName(url: string): string {
  try {
    return `Node ${new URL(url).hostname}`;
  } catch {
    return "Node";
  }
}

interface NodePairingDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  primaryBlocked: "primaryExists" | "tenantHasData" | null;
  keepBlocked?: boolean;
  /** How often to ask whether the node has paired (tests shorten it). */
  pollMs?: number;
}

/**
 * Pair a storage node (docs/STORAGE-NODE.md, section 5): Restow shows a code, the node redeems it
 * (`restow-store pair`), Restow checks the node, and the admin saves it as a repository. Closing
 * the dialog before saving withdraws the pairing, so no unused key stays behind.
 */
export function NodePairingDialog({
  open,
  onOpenChange,
  primaryBlocked,
  keepBlocked = false,
  pollMs = POLL_MS,
}: NodePairingDialogProps) {
  const { t } = useTranslation("storage");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={targetDialogClass("local")}>
        <DialogHeader>
          <DialogTitle>{t("node.title")}</DialogTitle>
          <DialogDescription>{t("node.description")}</DialogDescription>
        </DialogHeader>
        <NodePairingFlow
          primaryBlocked={primaryBlocked}
          keepBlocked={keepBlocked}
          pollMs={pollMs}
          onDone={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

function NodePairingFlow({
  primaryBlocked,
  keepBlocked,
  pollMs,
  onDone,
}: {
  primaryBlocked: "primaryExists" | "tenantHasData" | null;
  keepBlocked: boolean;
  pollMs: number;
  onDone: () => void;
}) {
  const { t, i18n } = useTranslation("storage");
  const { tenantId } = useStorageScope();
  const [address, setAddress] = React.useState("");
  const [setupOpen, setSetupOpen] = React.useState(false);
  const saved = React.useRef(false);
  const start = useMutation({
    mutationFn: () => startNodePairing(window.location.origin),
  });
  const started = start.data;

  // One pairing per opening; a closed dialog withdraws what was not saved.
  const startPairing = start.mutate;
  React.useEffect(() => {
    startPairing();
  }, [startPairing]);
  React.useEffect(() => {
    const id = started?.id;
    return () => {
      if (id && !saved.current) {
        void revokeNodePairing(id).catch(() => undefined);
      }
    };
  }, [started?.id]);

  const status = useQuery({
    queryKey: ["tenant", tenantId, "storage", "node-pairing", started?.id],
    queryFn: () => fetchNodePairing(started?.id ?? ""),
    enabled: Boolean(started?.id),
    refetchInterval: (query) =>
      !query.state.data || query.state.data.status === "pending" ? pollMs : false,
  });
  const pairing: NodePairing | undefined = status.data ?? started;

  if (start.isError) {
    return (
      <Alert variant="destructive">
        <AlertTitle>{t("node.startFailed")}</AlertTitle>
        <AlertDescription>{(start.error as Error).message}</AlertDescription>
      </Alert>
    );
  }
  if (!started || !pairing) {
    return <p className="text-sm text-muted-foreground">{t("node.starting")}</p>;
  }

  if (pairing.status === "expired" || pairing.status === "revoked") {
    return (
      <div className="space-y-4">
        <Alert variant="warning">
          <Hourglass />
          <AlertTitle>{t("node.expired")}</AlertTitle>
          <AlertDescription>{t("node.expiredHint")}</AlertDescription>
        </Alert>
        <DialogFooter>
          <Button onClick={() => start.mutate()} loading={start.isPending} data-action="new-code">
            <RotateCcw />
            {t("node.newCode")}
          </Button>
        </DialogFooter>
      </div>
    );
  }

  if (pairing.status === "paired" && pairing.node) {
    return (
      <SaveNode
        pairing={pairing}
        primaryBlocked={primaryBlocked}
        keepBlocked={keepBlocked}
        onSaved={() => {
          saved.current = true;
          onDone();
        }}
      />
    );
  }

  return (
    <div className="space-y-4" data-slot="node-pairing-code">
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>
          {t("node.step1")}{" "}
          <Button
            type="button"
            variant="link"
            className="h-auto p-0 align-baseline"
            onClick={() => setSetupOpen(true)}
            data-action="node-setup"
          >
            {t("node.setupLink")}
          </Button>
        </li>
        <li>{t("node.step2")}</li>
        <li>{t("node.step3")}</li>
      </ol>
      <Field id="node-address" label={t("node.address")} hint={t("node.addressHint")}>
        <Input
          id="node-address"
          autoComplete="off"
          inputMode="url"
          placeholder="https://10.0.0.5:8443"
          value={address}
          onChange={(event) => setAddress(event.target.value)}
        />
      </Field>
      <LogBlock
        text={pairCommand(started.code, address)}
        label={t("node.copyCommand")}
        name={t("node.command")}
        data-slot="node-pairing-command"
      />
      <p className="text-xs text-muted-foreground">
        {t("node.keyFingerprint", { fingerprint: started.keyFingerprint })}
      </p>
      <p className="flex items-center gap-2 text-sm" role="status" aria-live="polite">
        <Hourglass className="size-4 text-muted-foreground" aria-hidden="true" />
        {t("node.waiting", {
          until: formatDateTime(pairing.expiresAt, i18n.language) ?? pairing.expiresAt,
        })}
      </p>
      <NodeSetupDialog open={setupOpen} onOpenChange={setSetupOpen} />
    </div>
  );
}

function SaveNode({
  pairing,
  primaryBlocked,
  keepBlocked,
  onSaved,
}: {
  pairing: NodePairing;
  primaryBlocked: "primaryExists" | "tenantHasData" | null;
  keepBlocked: boolean;
  onSaved: () => void;
}) {
  const { t, i18n } = useTranslation("storage");
  const node = pairing.node;
  const [name, setName] = React.useState(() => defaultNodeName(node?.url ?? ""));
  const [role, setRole] = React.useState<AssignableRole>(primaryBlocked ? "copy" : "primary");
  const [migrationMode, setMigrationMode] = React.useState<MigrationMode>("move");
  const create = useCreateTarget();
  const storedTest = useTestTarget();
  if (!node) {
    return null;
  }
  const minLockDays = node.minLockSeconds === null ? null : Math.ceil(node.minLockSeconds / 86_400);

  const save = async () => {
    try {
      const created = await create.mutateAsync({
        kind: "node",
        name: name.trim(),
        role,
        pairingId: pairing.id,
        ...(role === "primary" && primaryBlocked ? { migrationMode } : {}),
      });
      toast.success(t("toasts.created", { name: created.name }));
      onSaved();
      storedTest.mutate(created.id);
    } catch {
      // Shown below from the mutation's error.
    }
  };

  return (
    <div className="space-y-4" data-slot="node-pairing-paired">
      <Alert variant="info">
        <CircleCheck />
        <AlertTitle>{t("node.paired")}</AlertTitle>
        <AlertDescription>{t("node.pairedHint")}</AlertDescription>
      </Alert>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">{t("node.facts.address")}</dt>
        <dd>{node.url}</dd>
        <dt className="text-muted-foreground">{t("node.facts.fingerprint")}</dt>
        <dd className="font-mono text-xs">{node.fingerprint}</dd>
        {node.version ? (
          <>
            <dt className="text-muted-foreground">{t("node.facts.version")}</dt>
            <dd>{node.version}</dd>
          </>
        ) : null}
        {minLockDays !== null ? (
          <>
            <dt className="text-muted-foreground">{t("node.facts.minLock")}</dt>
            <dd>{t("node.facts.days", { count: minLockDays })}</dd>
          </>
        ) : null}
        {node.totalBytes !== null && node.freeBytes !== null ? (
          <>
            <dt className="text-muted-foreground">{t("node.facts.space")}</dt>
            <dd>
              {t("node.facts.spaceValue", {
                free: formatBytes(node.freeBytes, i18n.language),
                total: formatBytes(node.totalBytes, i18n.language),
              })}
            </dd>
          </>
        ) : null}
      </dl>
      <Field id="node-name" label={t("form.name")}>
        <Input
          id="node-name"
          autoComplete="off"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <RoleField
        value={role}
        onChange={setRole}
        migrationMode={migrationMode}
        onMigrationModeChange={setMigrationMode}
        primaryBlocked={primaryBlocked}
        keepBlocked={keepBlocked}
      />
      {create.isError ? (
        <p role="alert" className="text-sm text-destructive">
          {(create.error as Error).message}
        </p>
      ) : null}
      <DialogFooter>
        <Button
          onClick={() => void save()}
          loading={create.isPending}
          disabled={!name.trim()}
          data-action="save-node"
        >
          <Server />
          {t("node.save")}
        </Button>
      </DialogFooter>
    </div>
  );
}

/** Renaming a storage node: its address and certificate come from pairing only. */
export function NodeTargetDialog({
  open,
  onOpenChange,
  target,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: StorageTargetDto;
}) {
  const { t } = useTranslation("storage");
  const [name, setName] = React.useState(target.name);
  const update = useUpdateTarget(target.id);
  const save = async () => {
    await update.mutateAsync({ name: name.trim() });
    toast.success(t("toasts.updated", { name: name.trim() }));
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={targetDialogClass("s3")}>
        <DialogHeader>
          <DialogTitle>{t("form.editTitle")}</DialogTitle>
          <DialogDescription>{t("node.editHint")}</DialogDescription>
        </DialogHeader>
        <Field id="node-rename" label={t("form.name")}>
          <Input id="node-rename" value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <p className="text-sm text-muted-foreground">{target.location}</p>
        {update.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {(update.error as Error).message}
          </p>
        ) : null}
        <DialogFooter>
          <Button
            onClick={() => void save()}
            loading={update.isPending}
            disabled={!name.trim() || name.trim() === target.name}
          >
            {t("actions.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
