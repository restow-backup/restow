import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Database } from "lucide-react";
import type * as React from "react";
import { useTranslation } from "react-i18next";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/sonner";

import "../i18n.js";
import { adoptSqlInstances } from "../api.js";
import { useConnections } from "../hooks.js";
import { connectionTo, databasesTo, linkTo } from "../paths.js";

/**
 * The SQL Server section of a backup job (docs/DATABASES.md 16 "D5 SQL Server"): the native
 * backup moved into the module "Databases". The section lists the job's machines' SQL Server
 * connections, takes their reported instances over as connections "with the job" and leads to the
 * module, where databases, staging folder and the weekly check are set per instance. A job that
 * still has SQL settings of 0.5.x (machines that reported no instance yet) shows them below.
 */
export function SqlServerJobSection({
  jobId,
  endpointIds,
  admin,
  legacy,
}: {
  jobId: string | null;
  endpointIds: readonly string[];
  admin: boolean;
  legacy: React.ReactNode | null;
}) {
  const { t } = useTranslation("databases");
  const connections = useConnections();
  const client = useQueryClient();
  const adopt = useMutation({
    mutationFn: () => adoptSqlInstances(jobId as string),
    onSuccess: (answer) => {
      void client.invalidateQueries();
      toast.success(t("jobSql.adopted", { count: answer.created }));
    },
  });
  const members = new Set(endpointIds);
  const rows = (connections.data?.connections ?? []).filter(
    (connection) =>
      connection.instance !== null &&
      connection.executor.endpointId !== null &&
      members.has(connection.executor.endpointId),
  );
  return (
    <div className="space-y-3" data-slot="sqlserver-job-section">
      <p className="text-sm text-muted-foreground">{t("jobSql.description")}</p>
      {rows.length > 0 ? (
        <ul className="divide-y rounded-md border" data-slot="sqlserver-job-connections">
          {rows.map((connection) => (
            <li
              key={connection.id}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
            >
              <Link
                {...linkTo(connectionTo(connection.id))}
                className="font-medium hover:underline"
              >
                {connection.name}
              </Link>
              <span className="text-muted-foreground">
                {connection.schedule.kind === "job" ? t("native.withJob") : t("jobSql.ownSchedule")}
                {connection.enabled ? "" : ` · ${t("jobSql.off")}`}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm">{t("jobSql.none")}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {admin && jobId ? (
          <Button
            size="sm"
            variant="outline"
            onClick={() => adopt.mutate()}
            disabled={adopt.isPending}
            data-action="adopt-sql"
          >
            {t("jobSql.adopt")}
          </Button>
        ) : null}
        <Button asChild size="sm" variant="outline">
          <Link {...linkTo(databasesTo())}>
            <Database aria-hidden="true" />
            {t("jobSql.open")}
          </Link>
        </Button>
      </div>
      {admin && !jobId ? (
        <p className="text-xs text-muted-foreground">{t("jobSql.afterSave")}</p>
      ) : null}
      {adopt.isError ? (
        <Alert variant="destructive">
          <AlertTitle>{t("jobSql.adoptFailed")}</AlertTitle>
        </Alert>
      ) : null}
      {legacy ? (
        <Alert data-slot="sqlserver-job-legacy">
          <AlertTitle>{t("jobSql.legacyTitle")}</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>{t("jobSql.legacyDescription")}</p>
            {legacy}
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}
