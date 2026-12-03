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
import { INTERVAL_CHOICES } from "../presenters.js";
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
 * Server section of the backup job. Below them the schedule and the sign-in: with the machine's
 * job (signed in as the agent), or once and for good its own schedule, then also with an SQL login.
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
        <NativeScheduleAndSignIn connection={connection} format={format} />
      </CardContent>
    </Card>
  );
}

/** The browser's time zone for an own schedule (the API checks it), UTC without one. */
function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * Schedule and sign-in of a native connection (D5): "with the job" it signs in as the agent and
 * leaves the machine's job only for good (S2); with its own schedule the agent from 0.6.0 runs it
 * as a run of the module, signed in as the agent or with an SQL login (its credentials go into
 * that run's one fetch only, never into the machine's configuration).
 */
function NativeScheduleAndSignIn({
  connection,
  format,
}: {
  connection: DbConnectionDetail;
  format: DbFormat;
}) {
  const { t } = format;
  const update = useUpdateConnection(connection.id);
  const withJob = connection.schedule.kind === "job";
  const [interval, setInterval] = React.useState(
    connection.schedule.kind === "interval" ? (connection.schedule.intervalMinutes ?? 1440) : 1440,
  );
  const [auth, setAuth] = React.useState<"integrated" | "password">(
    connection.authMethod === "password" ? "password" : "integrated",
  );
  const [user, setUser] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [leaving, setLeaving] = React.useState(false);
  const loginStored = connection.authMethod === "password" && connection.credential === "set";
  const loginComplete =
    auth === "integrated" ||
    (user.trim() !== "" && password !== "") ||
    (loginStored && user === "" && password === "");
  const offered = connection.executor.sqlOwnSchedule === true;

  const save = () =>
    update.mutate(
      {
        schedule: {
          intervalMinutes: interval,
          timeZone:
            connection.schedule.kind === "interval" && connection.schedule.timeZone
              ? connection.schedule.timeZone
              : browserTimeZone(),
        },
        ...(auth !== connection.authMethod ? { authMethod: auth } : {}),
        ...(auth === "password" && user.trim() !== "" ? { user: user.trim() } : {}),
        ...(auth === "password" && password !== "" ? { password } : {}),
      },
      {
        onSuccess: () => {
          setUser("");
          setPassword("");
          setLeaving(false);
          toast.success(t("settings.saved"));
        },
      },
    );

  if (withJob && !leaving) {
    return (
      <div className="space-y-2 rounded-md border p-3" data-slot="native-schedule">
        <p className="text-sm font-medium">{t("native.schedule.withJobTitle")}</p>
        <p className="text-sm text-muted-foreground">{t("native.schedule.withJobText")}</p>
        {offered ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setLeaving(true)}
            data-action="own-schedule"
          >
            {t("native.schedule.leave")}
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">{t("native.schedule.agentTooOld")}</p>
        )}
      </div>
    );
  }
  return (
    <div className="space-y-3 rounded-md border p-3" data-slot="native-schedule">
      <p className="text-sm font-medium">{t("native.schedule.ownTitle")}</p>
      {withJob ? (
        <Alert>
          <AlertTitle>{t("native.schedule.oneWay")}</AlertTitle>
        </Alert>
      ) : null}
      <Field id="native-interval" label={t("add.interval")}>
        <NativeSelect
          id="native-interval"
          value={String(interval)}
          onChange={(event) => setInterval(Number(event.target.value))}
        >
          {INTERVAL_CHOICES.map((minutes) => (
            <option key={minutes} value={minutes}>
              {t("intervals.minutes", { count: minutes })}
            </option>
          ))}
        </NativeSelect>
      </Field>
      <Field id="native-auth" label={t("native.schedule.signIn")}>
        <NativeSelect
          id="native-auth"
          value={auth}
          onChange={(event) =>
            setAuth(event.target.value === "password" ? "password" : "integrated")
          }
        >
          <option value="integrated">{t("connection.integrated")}</option>
          <option value="password">{t("native.schedule.sqlLogin")}</option>
        </NativeSelect>
      </Field>
      {auth === "password" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="native-user" label={t("add.user")}>
            <Input
              id="native-user"
              value={user}
              autoComplete="off"
              placeholder={loginStored ? t("native.schedule.keepLogin") : ""}
              onChange={(event) => setUser(event.target.value)}
            />
          </Field>
          <Field id="native-password" label={t("add.password")}>
            <Input
              id="native-password"
              type="password"
              value={password}
              autoComplete="new-password"
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
        </div>
      ) : null}
      {update.isError ? (
        <Alert variant="destructive">
          <AlertTitle>{t(problemKey(update.error))}</AlertTitle>
        </Alert>
      ) : null}
      <div className="flex justify-end gap-2">
        {withJob ? (
          <Button variant="ghost" onClick={() => setLeaving(false)}>
            {t("add.cancel")}
          </Button>
        ) : null}
        <Button
          onClick={save}
          disabled={update.isPending || !loginComplete}
          data-action="save-schedule"
        >
          {withJob ? t("native.schedule.confirmLeave") : t("settings.save")}
        </Button>
      </div>
    </div>
  );
}
