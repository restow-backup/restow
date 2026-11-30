import { useTranslation } from "react-i18next";

import { ErrorState } from "@/components/kit";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

import "../i18n.js";
import { useRecoveryIso } from "../hooks.js";
import { RecoveryIsoDetails } from "./baremetal-wizard.js";

/**
 * Installation › Recovery ISO (docs/BAREMETAL.md): the signed recovery ISO of this installation
 * with its checksums and verify commands, to prepare a stick before it is needed, independent of a
 * machine. The wizard of a machine's restore shows the same.
 */
export function RecoveryIsoSection() {
  const { t } = useTranslation("endpoints");
  const iso = useRecoveryIso();
  return (
    <Card data-slot="recovery-iso-section">
      <CardHeader>
        <CardTitle className="text-base">{t("recovery.isoSection.title")}</CardTitle>
        <CardDescription>{t("recovery.isoSection.description")}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3">
        {iso.isError ? (
          <ErrorState
            title={t("recovery.isoSection.loadError")}
            error={iso.error}
            onRetry={() => void iso.refetch()}
            retrying={iso.isFetching}
          />
        ) : !iso.data ? (
          <Skeleton className="h-32 w-full" />
        ) : !iso.data.verified || !iso.data.url ? (
          <Alert data-slot="recovery-iso-unverified">
            <AlertTitle>{t("recovery.notAvailable.iso_unverified")}</AlertTitle>
          </Alert>
        ) : (
          <RecoveryIsoDetails iso={iso.data} />
        )}
      </CardContent>
    </Card>
  );
}
