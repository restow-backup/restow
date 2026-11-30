import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { useTranslation } from "react-i18next";

import { ErrorState, StatusBadge } from "@/components/kit";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

import "../i18n.js";
import { useConnections } from "../hooks.js";
import { connectionTo, DATABASES_PATH, linkTo } from "../paths.js";
import { connectionStateView, ENGINE_LABEL } from "../presenters.js";

/**
 * The tab "Databases" of a machine (docs/DATABASES.md 16 "D5"): every connection of the module
 * whose agent is this machine (SQLite files, the SQL Server instances it backs up natively, the
 * PostgreSQL and MySQL servers it reaches for the module). Settings stay on the connection's page.
 */
export function MachineConnections({ endpointId, admin }: { endpointId: string; admin: boolean }) {
  const { t } = useTranslation("databases");
  const connections = useConnections();
  if (connections.isError) {
    return (
      <ErrorState
        title={t("list.loadError")}
        error={connections.error}
        onRetry={() => void connections.refetch()}
      />
    );
  }
  const rows = (connections.data?.connections ?? []).filter(
    (connection) => connection.executor.endpointId === endpointId,
  );
  return (
    <Card data-slot="machine-connections">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-2">
        <div className="space-y-1.5">
          <CardTitle>{t("machine.title")}</CardTitle>
          <CardDescription>{t("machine.description")}</CardDescription>
        </div>
        {admin ? (
          <Link
            {...linkTo({ to: DATABASES_PATH as never, search: { add: 1 } })}
            className={buttonVariants({ variant: "outline", size: "sm" })}
          >
            <Plus aria-hidden="true" />
            {t("machine.add")}
          </Link>
        ) : null}
      </CardHeader>
      <CardContent>
        {connections.isPending ? (
          <Skeleton className="h-16 w-full" />
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("machine.none")}</p>
        ) : (
          <ul className="divide-y rounded-md border" data-slot="machine-connection-rows">
            {rows.map((connection) => {
              const state = connectionStateView(connection.state);
              return (
                <li
                  key={connection.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
                >
                  <div className="min-w-0">
                    <Link
                      {...linkTo(connectionTo(connection.id))}
                      className="font-medium hover:underline"
                    >
                      {connection.name}
                    </Link>
                    <span className="block text-xs text-muted-foreground">
                      {ENGINE_LABEL[connection.engine]}
                      {" · "}
                      {t("machine.databases", { count: connection.databaseCount })}
                      {connection.schedule.kind === "job" ? ` · ${t("native.withJob")}` : ""}
                      {connection.enabled ? "" : ` · ${t("jobSql.off")}`}
                    </span>
                  </div>
                  <StatusBadge tone={state.tone}>{t(state.key)}</StatusBadge>
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
