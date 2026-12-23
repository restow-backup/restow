import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, ExternalLink, HardDriveDownload, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { LogBlock } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FeatureLocked } from "@/features/installation/feature-locked";
import { formatBytes } from "@/lib/format";
import composeTemplate from "../../../../../../deploy/storage-node/docker-compose.yml?raw";
import { fetchNodeInstaller, nodeInstallerDownloadUrl, requestNodeInstallerCopy } from "../api";
import type { NodeInstaller } from "../types";
import { useStorageScope } from "../use-storage";

/** The image line of deploy/storage-node/docker-compose.yml, which the page pins. */
const IMAGE_LINE = /^(\s*image:\s*)ghcr\.io\/restow-backup\/restow-store:\S+\s*$/m;

/**
 * The compose file of the repository with its image pinned to this release (and its digest, when
 * the release notes name it). Without a known release the file stays as it is.
 */
export function pinnedCompose(template: string, reference: string | null): string {
  if (!reference) {
    return template;
  }
  return template.replace(IMAGE_LINE, (_line, prefix: string) => `${prefix}${reference}`);
}

/** The compose file as a download, so nothing has to be copied by hand. */
function composeHref(text: string): string {
  return `data:text/yaml;charset=utf-8,${encodeURIComponent(text)}`;
}

/**
 * Set up a storage node (docs/STORAGE-NODE.md 9.1): the appliance from its installer ISO (Business)
 * or the container from the compose file. Both are checked outside this instance: a server that
 * is taken over could show other links and checksums, so the page says where to compare them.
 */
export function NodeSetupDialog({
  open,
  onOpenChange,
  pollMs = 3_000,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** How often to ask for the copy's progress (tests shorten it). */
  pollMs?: number;
}) {
  const { t } = useTranslation("storage");
  const { tenantId } = useStorageScope();
  const query = useQuery({
    queryKey: ["tenant", tenantId, "storage", "node-installer"],
    queryFn: fetchNodeInstaller,
    enabled: open,
    staleTime: 5 * 60_000,
    // While the worker fetches the copy, its progress.
    refetchInterval: (query) => {
      const status = query.state.data?.iso.local?.status;
      return status === "queued" || status === "fetching" ? pollMs : false;
    },
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" data-slot="node-setup">
        <DialogHeader>
          <DialogTitle>{t("nodeSetup.title")}</DialogTitle>
          <DialogDescription>{t("nodeSetup.description")}</DialogDescription>
        </DialogHeader>
        {query.isError ? (
          <Alert variant="destructive">
            <AlertTitle>{t("nodeSetup.loadFailed")}</AlertTitle>
            <AlertDescription>{(query.error as Error).message}</AlertDescription>
          </Alert>
        ) : !query.data ? (
          <p className="text-sm text-muted-foreground">{t("nodeSetup.loading")}</p>
        ) : (
          <NodeSetupTabs installer={query.data} />
        )}
      </DialogContent>
    </Dialog>
  );
}

export function NodeSetupTabs({ installer }: { installer: NodeInstaller }) {
  const { t } = useTranslation("storage");
  return (
    <Tabs defaultValue="appliance" className="min-w-0">
      <TabsList>
        <TabsTrigger value="appliance" data-slot="node-setup-tab-appliance">
          {t("nodeSetup.tabs.appliance")}
        </TabsTrigger>
        <TabsTrigger value="image" data-slot="node-setup-tab-container">
          {t("nodeSetup.tabs.container")}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="appliance" className="space-y-4 pt-2">
        <ApplianceSetup installer={installer} />
      </TabsContent>
      <TabsContent value="image" className="space-y-4 pt-2">
        <ContainerSetup installer={installer} />
      </TabsContent>
      <TrustNote fingerprint={installer.releaseKeyFingerprint} />
    </Tabs>
  );
}

function TrustNote({ fingerprint }: { fingerprint: string | null }) {
  const { t } = useTranslation("storage");
  return (
    <Alert variant="warning" className="mt-4" data-slot="node-setup-trust">
      <ShieldAlert />
      <AlertTitle>{t("nodeSetup.trust.title")}</AlertTitle>
      <AlertDescription>
        <p>{t("nodeSetup.trust.body")}</p>
        {fingerprint ? (
          <p className="mt-1">
            {t("nodeSetup.trust.fingerprint")}{" "}
            <span className="font-mono text-xs break-all" data-slot="node-setup-fingerprint">
              {fingerprint}
            </span>
          </p>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

function ApplianceSetup({ installer }: { installer: NodeInstaller }) {
  const { t } = useTranslation("storage");
  const { iso } = installer;
  if (!iso.enabled) {
    return (
      <div className="space-y-2" data-slot="node-setup-appliance-locked">
        <p className="text-sm text-muted-foreground">{t("nodeSetup.appliance.lockedHint")}</p>
        <FeatureLocked feature="storageNode.appliance" />
      </div>
    );
  }
  if (!iso.verified || !iso.fileName || !iso.sha256) {
    return (
      <Alert variant="info" data-slot="node-setup-appliance-missing" data-problem={iso.problem}>
        <AlertTitle>{t("nodeSetup.appliance.missing")}</AlertTitle>
        <AlertDescription>
          {t(`nodeSetup.appliance.problem.${iso.problem ?? "no_iso_line"}`)}
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <div className="space-y-3" data-slot="node-setup-appliance">
      <p className="text-sm text-muted-foreground">{t("nodeSetup.appliance.intro")}</p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">{t("nodeSetup.version")}</dt>
        <dd>{installer.version}</dd>
        <dt className="text-muted-foreground">{t("nodeSetup.appliance.file")}</dt>
        <dd className="font-mono text-xs break-all">{iso.fileName}</dd>
        <dt className="text-muted-foreground">SHA-256</dt>
        <dd className="font-mono text-xs break-all" data-slot="node-setup-iso-sha256">
          {iso.sha256}
        </dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        {iso.githubUrl ? (
          <a
            href={iso.githubUrl}
            className={buttonVariants({ variant: "outline", size: "sm" })}
            data-slot="node-setup-iso-download"
            rel="noreferrer"
          >
            <Download aria-hidden="true" />
            {t("nodeSetup.appliance.download")}
          </a>
        ) : null}
        {iso.releaseUrl ? (
          <a
            href={iso.releaseUrl}
            className={buttonVariants({ variant: "ghost", size: "sm" })}
            target="_blank"
            rel="noreferrer"
          >
            <ExternalLink aria-hidden="true" />
            {t("nodeSetup.appliance.releasePage")}
          </a>
        ) : null}
      </div>
      <InstanceCopy installer={installer} />
      {iso.sumsUrl || iso.signatureUrl ? (
        <ul className="grid gap-0.5 text-sm" data-slot="node-setup-iso-sums">
          {iso.sumsUrl ? (
            <li>
              <a href={iso.sumsUrl} className="underline underline-offset-2">
                {t("nodeSetup.appliance.checksums")}
              </a>
            </li>
          ) : null}
          {iso.signatureUrl ? (
            <li>
              <a href={iso.signatureUrl} className="underline underline-offset-2">
                {t("nodeSetup.appliance.signature")}
              </a>
            </li>
          ) : null}
        </ul>
      ) : null}
      <p className="text-sm font-medium">{t("nodeSetup.appliance.verify")}</p>
      <p className="text-xs text-muted-foreground">{t("nodeSetup.appliance.verifyHint")}</p>
      {(["linux", "macos", "windows"] as const).map((system) =>
        iso.commands[system].length > 0 ? (
          <LogBlock
            key={system}
            text={iso.commands[system].join("\n")}
            label={t("nodeSetup.copy")}
            name={t(`nodeSetup.system.${system}`)}
            data-slot={`node-setup-verify-${system}`}
          />
        ) : null,
      )}
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>{t("nodeSetup.appliance.step1")}</li>
        <li>{t("nodeSetup.appliance.step2")}</li>
        <li>{t("nodeSetup.appliance.step3")}</li>
        <li>{t("nodeSetup.appliance.step4")}</li>
      </ol>
    </div>
  );
}

/**
 * The copy of the ISO on this instance: asked for here, downloaded and checked by the worker,
 * then offered from this server as well. The GitHub release stays the first source.
 */
function InstanceCopy({ installer }: { installer: NodeInstaller }) {
  const { t, i18n } = useTranslation("storage");
  const { tenantId } = useStorageScope();
  const client = useQueryClient();
  const request = useMutation({
    mutationFn: requestNodeInstallerCopy,
    onSuccess: (data) =>
      client.setQueryData(["tenant", tenantId, "storage", "node-installer"], data),
  });
  const local = installer.iso.local;
  if (!local) {
    return null;
  }
  const bytes = (value: number | null) => (value === null ? "" : formatBytes(value, i18n.language));
  return (
    <div
      className="grid gap-1 rounded-md border p-3"
      data-slot="node-setup-instance"
      data-status={local.status}
    >
      <p className="text-sm font-medium">{t("nodeSetup.instance.title")}</p>
      {local.status === "verified" && installer.iso.url ? (
        <>
          <div>
            <a
              href={nodeInstallerDownloadUrl(installer.iso.url, tenantId)}
              className={buttonVariants({ variant: "outline", size: "sm" })}
              data-slot="node-setup-instance-download"
            >
              <Download aria-hidden="true" />
              {t("nodeSetup.instance.download")}
            </a>
          </div>
          <p className="text-xs text-muted-foreground">
            {t(
              local.origin === "import"
                ? "nodeSetup.instance.verifiedImport"
                : "nodeSetup.instance.verified",
              { size: bytes(local.bytesTotal) },
            )}
          </p>
        </>
      ) : local.status === "queued" || local.status === "fetching" ? (
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
          {local.status === "queued"
            ? t("nodeSetup.instance.queued")
            : local.bytesTotal
              ? t("nodeSetup.instance.fetching", {
                  done: bytes(local.bytesDone ?? 0),
                  total: bytes(local.bytesTotal),
                })
              : t("nodeSetup.instance.fetchingUnknown", { done: bytes(local.bytesDone ?? 0) })}
        </p>
      ) : (
        <>
          {local.status === "failed" ? (
            <p className="text-xs text-destructive" data-slot="node-setup-instance-failed">
              {t(`nodeSetup.instance.problem.${local.problem ?? "other"}`, {
                defaultValue: t("nodeSetup.instance.problem.other"),
              })}
              {local.detail ? ` (${local.detail})` : ""}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{t("nodeSetup.instance.hint")}</p>
          )}
          <div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => request.mutate()}
              loading={request.isPending}
              data-action="node-setup-fetch"
            >
              <HardDriveDownload aria-hidden="true" />
              {t(
                local.status === "failed" ? "nodeSetup.instance.retry" : "nodeSetup.instance.fetch",
              )}
            </Button>
          </div>
          {request.isError ? (
            <p className="text-xs text-destructive">{(request.error as Error).message}</p>
          ) : null}
        </>
      )}
      {local.importDir && local.status !== "verified" ? (
        <p className="text-xs text-muted-foreground" data-slot="node-setup-instance-import">
          {t("nodeSetup.instance.importHint", { folder: local.importDir })}
        </p>
      ) : null}
    </div>
  );
}

function ContainerSetup({ installer }: { installer: NodeInstaller }) {
  const { t } = useTranslation("storage");
  const { image } = installer;
  const compose = pinnedCompose(composeTemplate, image.reference);
  return (
    <div className="space-y-3" data-slot="node-setup-container">
      <p className="text-sm text-muted-foreground">{t("nodeSetup.container.intro")}</p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">{t("nodeSetup.container.image")}</dt>
        <dd className="font-mono text-xs break-all" data-slot="node-setup-image">
          {image.reference ?? image.repository}
        </dd>
      </dl>
      {image.tag && !image.digest ? (
        <p className="text-xs text-muted-foreground" data-slot="node-setup-no-digest">
          {t("nodeSetup.container.noDigest")}
        </p>
      ) : null}
      {!image.tag ? (
        <p className="text-xs text-muted-foreground">{t("nodeSetup.container.noRelease")}</p>
      ) : null}
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>{t("nodeSetup.container.step1")}</li>
        <li>{t("nodeSetup.container.step2")}</li>
        <li>{t("nodeSetup.container.step3")}</li>
      </ol>
      <div>
        <a
          href={composeHref(compose)}
          download="docker-compose.yml"
          className={buttonVariants({ variant: "outline", size: "sm" })}
          data-slot="node-setup-compose-download"
        >
          <Download aria-hidden="true" />
          {t("nodeSetup.container.download")}
        </a>
      </div>
      <LogBlock
        text={compose}
        label={t("nodeSetup.copy")}
        name={t("nodeSetup.container.compose")}
        data-slot="node-setup-compose"
      />
    </div>
  );
}
