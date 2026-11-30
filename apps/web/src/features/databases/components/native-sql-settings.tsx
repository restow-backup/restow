import * as React from "react";

import { Field } from "@/components/forms/field";
import { NativeSelect } from "@/components/kit";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/sonner";
import { Switch } from "@/components/ui/switch";

import type { DbConnectionDetail, DbSqlOptions } from "../api.js";
import { type DbFormat, useUpdateConnection } from "../hooks.js";
import { problemKey } from "./add-connection-dialog.js";

/** The check of 0.5.0 when a connection has none stored: Sunday 03:00, CHECKDB up to 200 GiB. */
const DEFAULT_VERIFY: NonNullable<DbSqlOptions["verify"]> = {
  enabled: true,
  weekday: 7,
  time: "03:00",
  maxGiB: 200,
  physicalOnly: false,
};

/** A local absolute Windows path (`D:\\SQLStaging`) without control characters. */
function validStaging(path: string): boolean {
  return /^[A-Za-z]:\\/.test(path) && ![...path].some((char) => char.charCodeAt(0) < 0x20);
}

/**
 * The settings of SQL Server's native backup on its machine (docs/DATABASES.md 16 "D5 SQL
 * Server"): which databases (all but some, or only some), the staging folder (the machine's, for
 * all its SQL Server connections) and the weekly check (CHECKDB). They took the place of the SQL
 * Server section of the backup job; the backup still runs with the machine's job, signed in as the
 * agent, so there is no test, no credential and no interval here.
 */
export function NativeSqlSettings({
  connection,
  format,
}: {
  connection: DbConnectionDetail;
  format: DbFormat;
}) {
  const { t } = format;
  const update = useUpdateConnection(connection.id);
  const [name, setName] = React.useState(connection.name);
  const [enabled, setEnabled] = React.useState(connection.enabled);
  const [mode, setMode] = React.useState(connection.selection.mode);
  const [picked, setPicked] = React.useState<string[]>(
    connection.selection.mode === "selected"
      ? connection.selection.names
      : connection.selection.exclude,
  );
  const [staging, setStaging] = React.useState(connection.sqlOptions?.stagingDir ?? "");
  const [verify, setVerify] = React.useState(connection.sqlOptions?.verify ?? DEFAULT_VERIFY);
  const names = connection.databases.filter((db) => !db.droppedAt).map((db) => db.name);
  const stagingValid = staging.trim() === "" || validStaging(staging.trim());

  const toggle = (database: string, on: boolean) =>
    setPicked((current) =>
      on ? [...new Set([...current, database])] : current.filter((name) => name !== database),
    );

  const save = () =>
    update.mutate(
      {
        ...(name.trim() !== connection.name ? { name: name.trim() } : {}),
        ...(enabled !== connection.enabled ? { enabled } : {}),
        selection:
          mode === "selected"
            ? { mode, names: picked, exclude: [] }
            : { mode, names: [], exclude: picked },
        sqlOptions: { stagingDir: staging.trim() === "" ? null : staging.trim(), verify },
      },
      { onSuccess: () => toast.success(t("settings.saved")) },
    );

  return (
    <Card data-slot="native-sql-settings">
      <CardHeader>
        <CardTitle>{t("native.title")}</CardTitle>
        <CardDescription>{t("native.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Field id="native-name" label={t("add.name")}>
          <Input id="native-name" value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field id="native-mode" label={t("native.databases")}>
          <NativeSelect
            id="native-mode"
            value={mode}
            onChange={(event) => {
              setMode(event.target.value === "selected" ? "selected" : "all");
              setPicked([]);
            }}
          >
            <option value="all">{t("native.allBut")}</option>
            <option value="selected">{t("native.only")}</option>
          </NativeSelect>
        </Field>
        {names.length > 0 ? (
          <div className="grid gap-2 sm:grid-cols-2" data-slot="native-databases">
            {names.map((database) => (
              <div key={database} className="flex items-center gap-2">
                <Checkbox
                  id={`native-db-${database}`}
                  checked={picked.includes(database)}
                  onCheckedChange={(checked) => toggle(database, checked === true)}
                />
                <Label htmlFor={`native-db-${database}`} className="font-normal">
                  {mode === "selected" ? database : t("native.excludeOne", { name: database })}
                </Label>
              </div>
            ))}
          </div>
        ) : null}
        <Field id="native-staging" label={t("native.staging")} hint={t("native.stagingHint")}>
          <Input
            id="native-staging"
            value={staging}
            placeholder="E:\SqlStaging"
            spellCheck={false}
            aria-invalid={!stagingValid}
            onChange={(event) => setStaging(event.target.value)}
          />
        </Field>
        <div className="space-y-3 rounded-md border p-3" data-slot="native-verify">
          <div className="flex items-center gap-2">
            <Switch
              id="native-verify"
              checked={verify.enabled}
              onCheckedChange={(checked) => setVerify({ ...verify, enabled: checked === true })}
            />
            <Label htmlFor="native-verify">{t("native.verify")}</Label>
          </div>
          {verify.enabled ? (
            <div className="grid gap-4 sm:grid-cols-3">
              <Field id="native-weekday" label={t("native.weekday")}>
                <NativeSelect
                  id="native-weekday"
                  value={String(verify.weekday)}
                  onChange={(event) =>
                    setVerify({ ...verify, weekday: Number(event.target.value) })
                  }
                >
                  {[1, 2, 3, 4, 5, 6, 7].map((day) => (
                    <option key={day} value={day}>
                      {t(`native.weekdays.${day}`)}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
              <Field id="native-time" label={t("native.time")}>
                <Input
                  id="native-time"
                  type="time"
                  value={verify.time}
                  onChange={(event) => setVerify({ ...verify, time: event.target.value })}
                />
              </Field>
              <Field id="native-max" label={t("native.maxGiB")} hint={t("native.maxGiBHint")}>
                <Input
                  id="native-max"
                  type="number"
                  min={1}
                  value={verify.maxGiB}
                  onChange={(event) =>
                    setVerify({ ...verify, maxGiB: Math.max(1, Number(event.target.value) || 1) })
                  }
                />
              </Field>
            </div>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Switch
            id="native-enabled"
            checked={enabled}
            onCheckedChange={(checked) => setEnabled(checked === true)}
          />
          <Label htmlFor="native-enabled">{t("settings.enabled")}</Label>
        </div>
        {update.isError ? (
          <Alert variant="destructive">
            <AlertTitle>{t(problemKey(update.error))}</AlertTitle>
          </Alert>
        ) : null}
        <div className="flex justify-end">
          <Button
            onClick={save}
            disabled={
              update.isPending || !stagingValid || (mode === "selected" && picked.length === 0)
            }
            data-action="save-native"
          >
            {t("settings.save")}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
