import { useQuery } from "@tanstack/react-query";
import { Download, ExternalLink, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { LogBlock } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FeatureLocked } from "@/features/installation/feature-locked";
import composeTemplate from "../../../../../../deploy/storage-node/docker-compose.yml?raw";
import { fetchNodeInstaller } from "../api";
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
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation("storage");
  const { tenantId } = useStorageScope();
  const query = useQuery({
    queryKey: ["tenant", tenantId, "storage", "node-installer"],
    queryFn: fetchNodeInstaller,
    enabled: open,
    staleTime: 5 * 60_000,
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
        <TabsTrigger value="container" data-slot="node-setup-tab-container">
          {t("nodeSetup.tabs.container")}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="appliance" className="space-y-4 pt-2">
        <ApplianceSetup installer={installer} />
      </TabsContent>
      <TabsContent value="container" className="space-y-4 pt-2">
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
