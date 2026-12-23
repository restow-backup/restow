# Architektur

## Komponenten

```
apps/web        React + shadcn/ui, spricht nur mit apps/api (REST + SSE für Fortschritt)
apps/api        Hono, better-auth, REST /api/v1, Webhooks, Erweiterungspunkte für ee/
apps/worker     pg-boss-Worker: backup, restore, verify, archive-sync, directory-sync, retention
apps/scheduler  legt fällige Jobs an (cron-artig, ein Prozess, leader-lock in Postgres)
apps/site       Astro-Landingpage (eigenständig deploybar)
packages/core   Chunk-Store, Crypto, Graph-Client, IMAP-Client, MIME-Parser, Manifeste
packages/db     Drizzle-Schema, Migrationen, RLS-Policies
packages/i18n   Übersetzungen (de, en), Typen, Tolgee-Sync
packages/cli    restow-restore (Standalone-Restore aus Speicher ohne Server)
ee/             Business- und Service-Provider-Module (eigene Lizenz, ee/LICENSE):
                ee/api, ee/worker, ee/web und ee/licensing (Lizenzschlüssel, Editionen)
```

Der Kern (alles außerhalb von `ee/`) kennt keine Lizenz, keine Edition und keine
Capability; wie `ee/` sich über die Erweiterungspunkte einhängt, steht im Abschnitt
"Erweiterungsschnittstelle und `ee/`" unten.

Server und Clients (Endpunkte) sichert der Restow-Agent mit restic, dateibasiert und
append-only; Aufbau, Protokoll und Grenzen stehen in docs/AGENT.md. Die Jobs dazu
(`endpoint-retention`, `endpoint-check`, `endpoint-verify`, `endpoint-monitor`) laufen in eigenen
pg-boss-Queues neben den Mandanten-Queues.

Ein Docker-Image, Rolle über `CMD` (api | worker | scheduler). Compose startet je eins,
Worker skalierbar. Postgres 16 ist die einzige Zustandsquelle außer dem Chunk-Speicher.

### Gesundheit (`/healthz`, `/readyz`)

- `GET /healthz` ist reine Lebendigkeit: der API-Prozess antwortet. Sie hängt von nichts anderem
  ab (Docker-Healthcheck, Edge-Vorabfrage); ein fehlender Worker startet also keinen API-Container neu.
- Worker und Scheduler melden sich in `service_heartbeats` (Rolle, Instanz-ID, Version, Hostname,
  `started_at`, `beat_at`, Zustand in `details`): beim Start, danach alle 30 Sekunden, und sie
  löschen ihre Zeile beim geordneten Beenden. Der Worker meldet erst, wenn seine Queues bedient
  werden (`running`, beim Beenden `stopping`), der Scheduler jede Instanz (`leader`, `standby`,
  `stopping`). Zeit vergleicht die Datenbank selbst (`now()`), nicht die Uhr der Container; Zeilen
  toter Instanzen räumt der nächste Start nach einem Tag ab.
- `GET /readyz` meldet `{ status, checks: { database, worker, scheduler } }`. `worker` und `scheduler`
  sind `ok`, wenn irgendeine Instanz der Rolle vor weniger als 2 Minuten geschlagen hat, sonst
  `missing`. Bereit (200) ist die Installation nur mit erreichbarer Datenbank und beiden Rollen:
  ein Backup-Produkt ohne Worker oder Scheduler ist nicht bereit, also 503 `not_ready`. Der Updater
  wartet nach dem Stoppen von Worker und Scheduler auf die neue API und startet beide erst danach;
  er wertet die API deshalb als bereit, sobald `database` stimmt und nur Worker oder Scheduler
  fehlen.

## Mandantenmodell

- `provider` (die Installation gehört genau einem Betreiber; Community = 1 Mandant)
- `tenant` (Kunde; `mailboxCap`, Spalte `edition_limit_mailboxes`, ist eine mit dem Kunden
  vereinbarte Postfachzahl, nur Anzeige, nie durchgesetzt), `tenant_key` (Verschlüsselung). Seit
  0.4.7 hinterlegt der Eigentümer unter Installation › Preise (`settings.pricing`,
  `GET/PUT /api/v1/settings/pricing`, auditiert `settings.pricing.updated`) einen Monatspreis je
  Postfach (Zählregel der Postfach-Nutzung) und je GB oder TB gespeicherter Sicherungen
  (dedupliziert und komprimiert, dezimale Einheiten); die Übersicht jedes Mandanten und das
  Dashboard zeigen den Anbieter-Admins in einer Kachel, was er zu diesen Preisen ausmacht
  (`GET /api/v1/settings/pricing/estimate`, die eine Quelle aller Preiskacheln). Abgerechnet wird
  nichts. Seit 0.4.8 kann der Eigentümer mit `tenants.additional` je Mandant eigene Preise
  hinterlegen (`tenants.pricing`, `GET/PUT /api/v1/tenants/:id/pricing`, auditiert
  `tenant.pricing.updated`; ohne die Erweiterung gelten wieder die Preise der Installation). Den
  ersten Mandanten legt der Kern immer an; jeder weitere existiert nur, solange eine Erweiterung
  `tenants.additional` freischaltet (siehe unten).
- Preise je geschützter Einheit (0.5.0): Auf Wunsch kommt je Art ein Monatspreis je geschützter
  Einheit hinzu (`serverPrice`, `clientPrice`, `vmPrice`, `containerPrice`, `fileSharePrice`, in
  `settings.pricing` und als eigener Preis eines Mandanten in `tenants.pricing`; leer = wird nicht
  berechnet, gleiche Währung, ungerundet wie der Postfachpreis). Ohne diese Preise zählen Rechner,
  Gäste und Freigaben nur über ihren Speicher. Die Zählregel (`apps/api` `usage/units.ts`
  `countProtectedUnits`) folgt der der Postfächer: Es zählt, was jetzt geschützt ist, je Einheit
  einmal, gleich ob im Monat eine Sicherung lief.
  - Server und Clients: Rechner mit Agent nach ihrem Profil (`server`, `client`), aktiv (nicht
    gesperrt), nicht aus Restow entfernt (`removed_at` leer) und Mitglied eines Backup-Jobs (wie
    „geschützt“ im Dashboard).
  - VMs und Container: Proxmox-VE-Gäste nach ihrer Art, nicht stillgelegt (`retired_at` leer) und
    in einem aktiven PVE-Job, dem eigenen oder dem für alle Gäste (`pveJobOfGuest`: vom Knoten
    gemeldet, keine VM-Vorlage, nicht ausgeschlossen, keine wiederhergestellte Kopie ohne Job).
  - Dateifreigaben: nicht stillgelegt und Mitglied eines aktiven Freigabe-Jobs
    (`PROTECTED_SHARE_SQL`).

  Die Schätzung (`GET /api/v1/settings/pricing/estimate`) führt je Mandant zusätzlich die Zahlen
  (`servers`, `clients`, `vms`, `containers`, `fileShares`), die geltenden Preise und je Zeile den
  Betrag (`amount.servers` usw.) und `overridden.server` usw.; die bisherigen Felder bleiben. Die
  Preise sind JSON-Schlüssel der vorhandenen Spalten, eine Migration braucht es nicht.
- Eigene Organisation (`tenant.kind`): Ein Mandant ist `customer` (Standard) oder `internal`,
  die eigene Organisation des Betreibers mit seinem eigenen M365, seinen Servern und seinem
  Speicher. Höchstens einer je Provider ist `internal` (partieller Unique-Index
  `tenants_internal_uq`). Der Setup-Wizard legt ihn aus dem Namen der Organisation an
  (`providers.name`); eine Installation aus 0.1.x bekommt ihn beim API-Start, wenn sie
  höchstens einen Mandanten haben kann (`tenants.additional` aus) und genau einen hat; sonst
  markiert ein Provider-Admin einen Mandanten (`POST /api/v1/tenants/:id/internal`, mit
  `confirmSwitch: true`, wenn die Markierung von einem anderen wandern soll) oder legt sie an
  (`POST /api/v1/tenants/internal`). Ein interner Mandant lässt sich nicht löschen
  (409 `urn:restow:problem:internal-tenant-protected`). `GET /me` und `GET /tenants` führen
  `kind` und `customerNumber` und stellen die eigene Organisation an den Anfang.
- `source` je Mandant: `m365` (App-Consent, Tenant-ID), `imap` (Host, Auth) oder `import`
  (Mail-Dateien, kein Server; ihre importierten Postfächer sind `protected_objects` der Art
  `imap` im Speicherformat des IMAP-Backups, siehe docs/IMPORT.md)
- `protected_object`: Postfach, OneDrive, IMAP-Konto, SharePoint-Website (`site`, ohne
  Nutzer; docs/MICROSOFT.md „SharePoint Online"); Herkunft `directory_sync` oder
  `manual`; Schutzstatus (aktiv, ausgeschlossen, verwaist). Ein verwaistes Microsoft-365-Postfach,
  das noch an der Quelle steht, trägt seinen Grund in `status_reason`
  (`account_disabled`, `no_license`, `locked` für ein OneDrive oder eine Website, die Microsoft mit
  HTTP 423 sperrt; ab 0.4.7, docs/MICROSOFT.md „Deaktivierte und unlizenzierte Konten" und
  „OneDrive"): neutral wie jedes verwaiste Objekt, nimmt die Sicherung von selbst wieder auf.
  Ein IMAP-Konto trägt `login_refused` (ab 0.4.8), wenn ein Administrator die Frage „Wurde dieses
  Konto abgeschaltet?“ nach wiederholt abgelehnter Anmeldung mit Ja beantwortet hat (docs/IMAP.md
  „Anmeldung abgelehnt: Konto abgeschaltet?"): sechs Spalten `login_*` zählen die Fehlschläge, die
  Prüfung `protected_objects_login_refused_ck` (Migration 0070) lässt den Grund nur mit Art `imap`,
  Status `orphaned` und Bestätigung zu, der Planer `apps/scheduler/src/login-probes.ts` stellt alle
  7 Tage die Anmeldeprobe als Sicherungslauf ein (`login_probe_due_at`).
  Seine Läufe zählen nicht als fehlgeschlagen (`NOT_BACKED_UP_CAUSES`,
  `apps/api/src/lib/service-limit.ts` `notCountedFailureJob`).
- Bestätigung verwaister Objekte (ab 0.4.7, docs/MICROSOFT.md „Nicht mehr gesichert:
  Bestätigung"): `inactive_since` (seit wann verwaist), `inactive_notified_at` (einmalige Meldung
  raus), `status_confirmed_at`/`status_confirmed_by` („Ja, beabsichtigt“). Der Trigger
  `protected_objects_inactive_state` (Migration 0069) setzt beim Übergang nach `orphaned` ein
  neues Datum und löscht Meldung und Bestätigung (kommt das Objekt aus `excluded`, gilt es als
  bestätigt und gemeldet, `status_confirmed_by = 'excluded'`: es wurde nie gesichert; mit dem Grund
  `login_refused` behält es die Bestätigung des Administrators, die die Antwort mitbrachte, und
  plant die erste Probe in 7 Tagen, Migration 0070), beim Verlassen von `orphaned` alle fünf Spalten
  (und bei jedem Statuswechsel, der nicht in `login_refused` endet, auch die sechs `login_*`-Spalten);
  so gilt das in jedem Schreibpfad (Abgleich, Backup, API). Unbestätigt (`inactiveState`
  `to_confirm`, core `directory/inactive.ts`) hält ein Objekt den Mandanten auf mindestens gelb
  (`toConfirm` in der Bereitschaft), bestätigt ist es neutral. Vor 0.4.7 verwaiste Objekte setzt
  der Backfill der Migration auf bestätigt (`migration`).
- Rollen: `provider_admin`, `tenant_admin` (inkl. entra_global_admin via SSO),
  `tenant_restore` (Restore-Operator: durchsucht, stellt wieder her und exportiert alle
  Konten des Mandanten und die Dateien der Sicherungsstände von Servern, Clients und
  Proxmox-VE-Gästen (Dateiwiederherstellung), ändert aber keine Quellen, Jobs, Einstellungen
  oder Mitglieder, löscht nichts und sieht kein Repository-Passwort; better-auth-Rolle
  `restore`), `tenant_user` (nur das eigene Postfach/OneDrive). Beim Anlegen oder Einladen
  einer Person ist die Rolle immer eine bewusste Wahl, nie vorbelegt.
- Row Level Security: jede Tabelle mit `tenant_id` hat eine Policy; API setzt
  `SET LOCAL app.tenant_id` je Request. Provider-Admin arbeitet mit explizitem
  Mandantenwechsel, nie tenant-übergreifend in einer Query.
- Datenbankrollen (packages/db/src/roles.ts), damit RLS tatsächlich greift und nicht
  nur auf dem Papier steht:
  - Owner (`DATABASE_MIGRATION_URL`, in Compose `POSTGRES_USER`): führt nur die
    Migrationen aus und besitzt alle Tabellen.
  - Anwendungsrolle (`DATABASE_URL`): `NOSUPERUSER`, `NOBYPASSRLS`, besitzt keine
    Tabelle. Alle Mandantenarbeit läuft darauf in `withTenantTx`; eine Abfrage ohne
    Mandantenfilter sieht trotzdem nur den gepinnten Mandanten, ohne Pin gar nichts.
    Sie erreicht ausschließlich Mandantendaten: keine better-auth-Tabelle (Sessions,
    Passwort-Hashes, TOTP-Geheimnisse, Passkeys, Verifikations-Token, Mitgliedschaften,
    Einladungen, Rate-Limit-Zähler) außer Name und E-Mail-Adresse eines Benutzers
    (`user.id`, `user.name`, `user.email`, für „angefordert von“ an Restores, Exporten,
    Importen und API-Keys), keine Installationstabelle (`settings`, `license`,
    `providers`, `service_heartbeats`, Provider-Team) und in `pgboss` nur das
    Einstellen eines Jobs (`INSERT` auf `pgboss.job`, die zurückgegebene `id`, Lesen
    von `pgboss.queue`); Payloads anderer Jobs lesen, Jobs ändern, abbrechen oder
    löschen kann sie nicht (Abbrechen läuft über die Installationsrolle). Ein Fehler im
    mandantenbezogenen Code (fehlender Filter, Injection) erreicht damit weder fremde
    Sessions noch zweite Faktoren noch Installationseinstellungen.
  - Auth-Rolle (`DATABASE_AUTH_URL`, optional): `NOSUPERUSER`, `NOBYPASSRLS`, besitzt
    keine Tabelle. better-auth (`drizzleAdapter` in apps/api/src/auth.ts) und Restows
    eigener Code auf dessen Tabellen (Sitzungs-Hooks, Konten und Set-Password-Links,
    Mitglieder und Einladungen, Passwort-Reset, Provider-Team-Links) laufen auf diesem
    Pool (`authDb`). Sie erreicht die better-auth-Tabellen und von Restows Tabellen nur
    `tenants` (lesen) und `audit_log` (lesen, anhängen), beides unter RLS: das Einlösen
    eines Set-Password-Links prüft Mandant und Mitgliedschaft und schreibt Passwort und
    Audit-Eintrag in einer auf den Mandanten gepinnten Transaktion. Ohne
    `DATABASE_AUTH_URL` wird ihr Login aus den beiden anderen abgeleitet: Name
    `<Anwendungsrolle>_auth` (z. B. `restow_app_auth`), Passwort ein HMAC-SHA-256
    dieses Namens mit dem Passwort der Installationsrolle als Schlüssel
    (`deriveAuthLogin`). Migrationsschritt und api kommen so ohne neue Einstellung auf
    dasselbe Login; wer das Installationspasswort kennt, hält ohnehin die stärkere Rolle.
  - Installationsrolle (`DATABASE_PROVIDER_URL`, `BYPASSRLS`): nur für Lookups, bevor
    ein Mandant feststeht (Session-Mandant, API-Key, Mandantenliste, `/me`),
    installationsweite Daten (Settings, Lizenz – auch für die Feature-Gates –,
    Provider-Secrets, Provider-API-Keys, die Lizenztabelle des Moduls `ee/licensing`,
    Installations-Auditkette, Service-Heartbeats), Provider-Übersichten, die
    mandantenübergreifenden Scans (Scheduler, Webhook-Zustellung, Audit-Anker) und
    pg-boss (Eigentümer des Schemas `pgboss`).
  Der Migrationsschritt legt die drei Login-Rollen mit Name und Passwort aus ihren
  Connection-Strings an (SCRAM-Verifier clientseitig berechnet, das Klartextpasswort
  steht in keinem SQL-Statement) und vergibt die Rechte; `audit_log`, `audit_anchor`,
  `archive_anchor` sind für keine Rolle änderbar, `archive_items` löscht nur die
  Installationsrolle (Retention). Welche Rolle welche Tabelle erreicht, steht in
  `TABLE_ACCESS` (packages/db/src/roles.ts): jede Tabelle ist entweder Mandantendatum
  unter RLS (sql/rls.sql) oder dort als `auth` oder `installation` eingeordnet; der
  Schematest schlägt bei einer nicht eingeordneten Tabelle fehl, der Postgres-Test
  prüft die tatsächlichen Rechte jeder Tabelle. Die Rechte der Anwendungsrolle auf
  `pgboss` vergeben der Migrationsschritt (wenn das Schema schon existiert) sowie
  worker und scheduler direkt nach dem Start von pg-boss, das das Schema anlegt oder
  migriert (`grantQueueAccess`). Bis 0.3.4 vergebene weitergehende Rechte entzieht der
  Migrationsschritt beim Update von selbst. api, worker und scheduler prüfen beim Start,
  dass Anwendungs- und Auth-Rolle RLS nicht umgehen können und alle Rollen verschieden
  sind, und starten sonst nicht.

## Chunk-Store (offenes Format)

Ziel: Dedupe über Mandanten hinweg ist nicht erlaubt (Schlüssel je Mandant), innerhalb
eines Mandanten über alle Objekte.

- Chunking: FastCDC, min 256 KiB, avg 1 MiB, max 4 MiB. Kleine Objekte (< 256 KiB)
  sind ein Chunk.
- Chunk-ID: SHA-256 über Klartext (Dedupe-Schlüssel), HMAC-SHA-256 mit Mandanten-
  Key als gespeicherte ID (verhindert Inhaltsraten über IDs).
- Verschlüsselung: AES-256-GCM je Chunk, Nonce zufällig, AAD = Chunk-ID. Schlüssel:
  Mandanten-Datenkey (DEK), verschlüsselt mit Master-Key aus Umgebung/KMS (KEK).
  Rotation: neue DEK für neue Chunks, alte bleiben lesbar (Key-Version im Header).
  Jeder Leser (Restore, Verify, Standalone-Restore) prüft einen Chunk, bevor er dessen
  Bytes herausgibt: die im versiegelten Header gebundene ID (AAD) muss der angeforderten
  ID entsprechen, und die aus dem Klartext neu berechnete gespeicherte ID ebenso.
  Abweichung ist ein Integritätsfehler (`RestoreIntegrityError`), bevor Bytes ein
  Restore-Ziel erreichen.
- Pack-Dateien: bis 64 MiB, Chunks hintereinander, Index am Ende (Chunk-ID, Offset,
  Länge), Datei-Header mit Magic `RESTOWPK`, Version, Mandanten-ID. Eine Chunk-ID steht
  in einem Pack höchstens einmal: der Writer hängt ein Duplikat nicht an, und parallele
  Schreibvorgänge desselben Writers beanspruchen jede neue ID genau einmal. Ältere Packs
  mit doppeltem Index-Eintrag liest der Reader mit dem ersten Eintrag, so wie im
  Chunk-Index die erste Zeile gilt.
- Speicherlayout: `tenants/<tid>/packs/<xx>/<packid>`, `tenants/<tid>/manifests/
  <snapshot>.json.zst`, `tenants/<tid>/keys/` (nur verschlüsselte DEKs),
  `tenants/<tid>/archive/...` (versiegelte Archiv-Datensätze; auf S3 mit Object Lock nur
  diese Datensätze mit Retention, nicht die Packs, siehe ARCHIVE.md).
- Manifeste: je Snapshot eine Objektliste mit Pfad, Größe, mtime, Metadaten,
  Chunk-Liste. Postgres hält denselben Index für Suche und Restore; Manifest im
  Speicher ist die Wahrheit für den Standalone-Restore.
  Serialisierung (Manifest-Format 2, `packages/core/src/manifest.ts`): 1 Byte
  Codec-Tag, dann der Inhalt. `0x03` = NDJSON mit zstd, `0x02` = NDJSON ohne
  Kompression (Laufzeit ohne zstd). NDJSON heißt: UTF-8, ein JSON-Wert je Zeile, jede
  Zeile endet mit LF. Zeile 1 ist der Kopf (alle Manifest-Felder außer `objects`,
  dazu `objectCount`), jede weitere Zeile genau ein Objekt in Manifest-Reihenfolge.
  Ein Leser muss genau `objectCount` Objektzeilen finden, sonst gilt das Manifest
  als abgeschnitten und wird abgelehnt statt als kleinerer Snapshot gelesen.
  Geschrieben und gelesen wird zeilenweise und als zstd-Stream, nie als ein String
  des ganzen Manifests: V8 begrenzt Strings auf rund 2^29 Zeichen, ein einzelnes
  JSON-Dokument scheiterte daher ab etwa 500.000 Objekten (großes Shared- oder
  Archivpostfach). Format 1 (`0x00` JSON, `0x01` JSON mit zstd, ein Dokument) bleibt
  lesbar, wird aber nicht mehr geschrieben.
  Versiegelung (`packages/core/src/engine/sealed-manifest.ts`): im Speicher liegt jedes
  Manifest und jeder Checkpoint versiegelt. Codec-Tag `0x10`, danach ein versiegelter
  Blob im Chunk-Layout (AES-256-GCM mit der aktuellen Mandanten-DEK, Key-Version im
  Header), dessen Klartext die unversiegelte Serialisierung oben ist. AAD ist der
  UTF-8-Speicherschlüssel (`tenants/<tid>/manifests/<snapshot>.json.zst` bzw.
  `.partial`); er steht im Header im Klartext, nennt nur Mandanten- und Snapshot-ID (die
  der Pfad ohnehin zeigt) und bindet das Manifest an seinen Ort: an einen anderen
  Schlüssel kopiert, öffnet es sich nicht, und Mandant und Snapshot im Inhalt müssen zum
  Schlüssel passen. Grund: Pfade (aus Betreffen, Kontakt- und Dateinamen), Message-IDs,
  Ordnernamen und der Klartext-SHA-256 jedes Objekts wären sonst für jeden lesbar, der
  das Speicherziel lesen kann (Anbieter einer Offsite-Kopie, Storage-Admin); der
  Klartext-Hash würde bei Objekten unter 256 KiB (ein Chunk) zudem die HMAC-IDs
  aushebeln. Unversiegelte Manifeste älterer Versionen (`0x00` bis `0x03`) bleiben
  lesbar.
- Backends: lokaler Speicher im App-Container (Docker-Volume) als Standard ohne
  Zusatzdienst, S3-kompatibel (AWS SDK v3, Pfadstil und virtuelle Hosts) und weiteres
  gemountetes Dateisystem (NFS). Object Lock (Retention-Datum) für die Archiv-Datensätze auf
  S3-Zielen mit Object Lock (ARCHIVE.md, "Speicherung"). Unveränderbare Backups je Ziel
  (`storage_targets.immutability`, STORAGE.md "Immutable backups"): auf S3 mit Object Lock
  erhalten Packs, fertige Manifeste, Schlüssel und die restic-Objekte (außer `locks/` und
  `index/`) beim Schreiben eine Retention von Zeitraum plus 7 Tagen Puffer
  (`ImmutableStorageBackend`, packages/core/src/storage/immutability.ts); der tägliche
  Aufbewahrungslauf verlängert sie für alles noch Verwendete, sobald die letzte Verlängerung
  6 Tage alt ist, und prüft eine Stichprobe per HeadObject. Löschen löscht alle Versionen und
  verweigert gesperrte (`ObjectLockedError`); Retention, GC und restic prune stellen solche
  Löschungen zurück. Auf lokalem Speicher, NFS gibt es keine Hardware-Unveränderbarkeit, nur
  eine Löschverzögerung, die Restow selbst einhält (kein Schutz gegen Zugriff auf den Server). Mehrere Ziele je Mandant (Primär plus Kopie) und der Wechsel des Primärziels
  (Speicherziel hinzufügen, Migration mit oder ohne Kopie der Altbestände, Umschalten):
  docs/STORAGE.md.
- Garbage Collection: Referenzzählung in Postgres, Chunks ohne Referenz nach Ablauf
  der Snapshot-Retention in neue Packs umkopieren, alte Packs löschen (nie in-place).
  Checkpoints (`<snapshot>.partial`) halten ihre Chunks nur, solange ein Retry sie noch
  fortsetzen kann (Job `queued` oder `active`). Endet der Job endgültig (abgeschlossen,
  nach dem letzten Retry fehlgeschlagen, abgebrochen), löscht der Worker Checkpoint,
  ein liegengebliebenes Manifest eines gescheiterten Commits und die laufende
  Snapshot-Zeile; ein Retry, der einen unlesbaren oder veralteten Checkpoint verwirft,
  räumt ihn ebenso weg. Der Scrub räumt nach, was dabei liegen blieb, und die GC löscht
  Checkpoints ohne fortsetzbaren Job, statt ihre Chunks zu behalten. Ein unlesbarer
  Checkpoint stoppt die GC nur, solange ihn noch ein Retry fortsetzen könnte.
- Integrität: jeder Pack hat SHA-256 der Gesamtdatei; wöchentlicher Scrub prüft
  Stichproben, monatlich alles (konfigurierbar).
- Beschädigte Packs: findet der Scrub ein Pack auf keinem Ziel intakt und ist der Schaden
  belegt (kein Ziel mit I/O-Fehler, und mindestens ein anderes geprüftes Pack ist intakt,
  sonst ist es eher ein Speicherausfall), setzt er `packs.damaged_at`. Chunks
  beschädigter Packs zählen für die Deduplizierung nicht mehr: das nächste Backup, das
  denselben Inhalt sieht, schreibt eine intakte Kopie, und die Chunk-Zeile zieht beim
  Eintragen des neuen Packs dorthin um (Referenzen bleiben). Eine Vollsicherung schreibt
  so alles neu, was die Quelle noch enthält; die Oberfläche sagt das beim Schaden dazu.
  Ein beschädigtes Pack ohne Chunk-Zeile nimmt der Scrub aus dem Katalog, die Datei wird
  wie ein ersetztes Pack frühestens nach der Wartezeit gelöscht. Prüft ein markiertes
  Pack wieder intakt, entfällt die Markierung.

Der Standalone-Restore (`packages/cli`) braucht: Speicherzugang, Manifest, DEK (der
Betreiber exportiert ihn verschlüsselt mit einem Passwort). Damit ist Restore ohne
laufenden Restow möglich. Das ist Vertragsbestandteil gegenüber Kunden. Ein versiegeltes
Manifest nennt im Header den Mandanten, dessen Schlüssel es öffnet; das Werkzeug lädt
diese Schlüssel zuerst und öffnet damit das Manifest.

## Job-System

- pg-boss in Postgres, Queues: `backup`, `restore`, `verify`, `archive`, `directory`,
  `retention`, `scrub`, `storage_migration`, `import`, `export`. Prioritäten: restore >
  export > verify > backup (import liegt zwischen archive und backup).
- Ein Backup-Job je geschütztem Objekt; ein Snapshot je Objekt je Lauf. Fortschritt in
  `job_progress` (Elemente gesamt/erledigt/fehlgeschlagen, Bytes, ETA), per SSE an UI.
- Durchsatz je Lauf (seit 0.2.0): `run_samples` hält kumulative Zähler `[epoch ms, verarbeitet, übertragen]`
  höchstens 300 Punkte je Lauf (`packages/db/src/run-samples.ts`; die ältere Hälfte wird ausgedünnt, Raten ergeben
  sich aus Nachbarpunkten). Mail-Läufe schreiben über den `PgProgressSink` des Workers, Agent-Läufe über
  `/agent/v1/runs/:id/progress` (übertragen = Wachstum von `endpoints.repository_bytes` seit Laufbeginn; der
  Agent meldet ab 0.2.0 alle 5 s). Die Oberfläche zeichnet die Übertragung als Durchschnitt über 15 s, weil
  Daten in Paketen im Repository ankommen und die rohe Rate sonst eine Rechteckwelle ergibt.
- Ein Live-Kanal je Browser-Tab: `GET /api/v1/live` (SSE, nur Session, Mandantenadministratoren) liefert Läufe beider
  Quellen als eine Form (`RunDto`, `apps/api/src/features/history`), die Job-Definitionen mit letztem und nächstem Lauf
  und den Verbindungszustand der Maschinen. Der Server fragt alle 2 s die Datenbank und sendet nur Änderungen
  (Ereignisse `snapshot`, `run`, `definition`, `machine`, `pve_run`, `gone`; alle 15 s ein Kommentar als Keep-alive).
  Die laufenden Läufe von Proxmox-VE-Gästen (eigene Tabelle `pve_runs`, letzter Fortschrittsbericht des Knotens)
  kommen als `pve_run` (jede zweite Abfrage, Snapshot-Feld `pveRuns`). Der Client
  schreibt sie in den React-Query-Cache (`apps/web/src/features/history/live`), hält den Kanal auch im
  Hintergrund-Tab offen und schließt ihn erst nach 10 Minuten dort oder sofort, wenn der Browser den Tab einfriert
  (Page Lifecycle `freeze`); zurück im Vordergrund liest er nur nach, was der neue Snapshot nicht abdeckt. Solange der
  Kanal nicht steht, pollen die Seiten weiter. Die Einträge „Jobs“ der Seitenleiste zählen laufende und wartende
  Backups aus demselben Kanal (ohne eigenen Request; ohne Kanal aus der Job-Liste). Das Dashboard-Widget „Läuft gerade“
  (`running` in `GET /api/v1/dashboard`, nur Administratoren) zeigt dieselben Läufe samt Durchsatz-Verlauf: erster Stand
  aus der Dashboard-Antwort, danach aus dem Kanal; ohne Kanal bleibt der letzte Stand mit Hinweis stehen. Je Mandant werden 50 Läufe gelistet (nur Backup, Restore und Restore-Prüfung; der Kanal liefert bis zu 51 PVE-Läufe, der 51. zeigt, dass weitere laufen); die Kurven nehmen je neuem Bericht einen Punkt. Unter „Alle
  Mandanten“ gibt es keinen Kanal: `GET /api/v1/tenant-running` (Provider-Admins, auf die Mandanten der Teamrolle
  beschränkt, je Mandant eine eigene Transaktion, 8 s Zwischenspeicher) wird alle 10 s abgefragt. `/api/v1/jobs/events` bleibt unverändert. Der Verlauf (`/api/v1/history`,
  `/history/:id`) ist ein Lesemodell über `jobs` und `endpoint_runs`, ohne eigene Tabelle.
- Throttling: Der Graph-Client (`packages/core/src/graph/client.ts`) befolgt 429, 503 und 504
  mit `Retry-After` (sonst Backoff mit Jitter), fasst Anfragen in `$batch` zu je 20 zusammen und
  wiederholt gedrosselte Teilantworten einzeln. Die Last je Mandant begrenzt die Zahl gleichzeitiger
  Jobs je Worker-Prozess (`WORKER_TENANT_CONCURRENCY`, Standard 2; für die Archiv-Erfassung
  `ARCHIVE_CAPTURE_TENANT_CONCURRENCY`, `TenantConcurrencyLimiter` in
  `apps/worker/src/handlers/framework.ts`). Ein gemeinsames Budget je Source über alle Prozesse
  (Token-Bucket in Postgres, das sich nach 429 verkleinert) gibt es nicht.
- Wiederaufnahme: Job speichert Cursor (Ordner, Delta-Token, letzte Item-ID); Neustart
  setzt fort, nichts wird doppelt geladen.
  Eine Unterbrechung durch das Zeitlimit (95 % der 23-Stunden-Frist von pg-boss) oder einen
  Neustart verbraucht keinen der Wiederholungsversuche, solange der Versuch einen Checkpoint
  gespeichert hat, bis 21 Tage nach dem ersten Start (`apps/worker/src/continuation.ts`, #47):
  eine mehrtägige Erstsicherung eines großen Postfachs läuft bis zum Ende. Graph-Anfragen
  ohne Antwort brechen nach 5 Minuten ab und werden wiederholt; Anfragen und
  Throttling-Wartezeiten enden mit dem Job (Abbruch, Zeitlimit, Neustart).
- Fehlgeschlagene Elemente bleiben als `item_failures` sichtbar mit Grund und werden
  beim nächsten Lauf erneut versucht; nach 3 Läufen in Folge schreibt der Worker eine Warnung ins
  Log (`item.failure.repeated`). Je Lauf bleiben die ersten 200 als Zeilen, alle zählt
  `jobs.item_failure_summary` je Ursache. Ein Lauf mit solchen Elementen ist eine Warnung, die
  sich bestätigen lässt (`warning_acknowledgements`, docs/MICROSOFT.md, „Warnungen").
- Fehlerursachen: Jeder gespeicherte Fehler wird im Kern (`packages/core/src/failures`)
  in eine stabile Ursache eingeordnet (`FailureCause`: Code wie `graph.consent_missing`,
  `graph.permission_missing`, `graph.throttled`, `imap.auth_failed`, `storage.full`,
  `crypto.key_missing`, `verify.hash_mismatch`, dazu Parameter, `transient` und redigierte
  technische Details wie HTTP-Status, Graph-Code, Request-IDs). Der Worker legt sie als jsonb
  neben den Klartext ab (`jobs.failure`, `item_failures.failure`, `sources.failure`,
  `protected_objects.credential_failure`, in `verify_reports.details` je Element und
  Testwiederherstellung); die alten Textspalten bleiben gefüllt, alte Zeilen ohne Ursache
  bleiben gültig. Der Katalog (`failures/catalog.ts`) kennt je Code die Schritte (mit Ziel
  in der UI), ob Warten genügt und ob ein manueller Neuversuch sinnvoll ist; die API
  liefert das als `failure` (Schritte, Doku-Link aus `RESTOW_DOCS_TROUBLESHOOTING_URL`), auch
  in Integrations-API und `job.failed`-Webhook. Die Texte je Code stehen in
  `packages/i18n/resources/{de,en}/failures.json`; ein Test schlägt fehl, wenn ein Code
  ohne Text bleibt. Neue Quellen von Fehlern (etwa Endpunkt-Läufe) hängen sich mit
  `FailureError`/`classifyFailure` und einem eigenen Code im Katalog ein.

## Jobs (Sicherungsdefinitionen)

Seit 0.2.0 ist ein **Job** (`backup_jobs`, Migration 0023) die Vorlage dafür, was gesichert wird, wann,
wohin und wie lange, für viele Objekte oder Rechner zugleich. Ein **Lauf** ist, was daraus entsteht
(`jobs`, `endpoint_runs`); die Integrations-API nennt Läufe weiter `/api/v1/jobs` (Alias
`/api/v1/runs`), die Definitionen heißen `/api/v1/backup-jobs` (Session-API der Weboberfläche).

- **Modell.** `backup_jobs`: Mandant, Art (`mail` oder `endpoint`), Name (je Mandant und Art
  eindeutig, ohne Groß/Klein), Umfang (`selected` = die Mitglieder, `all` = jedes geeignete Objekt des
  Mandanten, das in keinem anderen Job ist, auch später hinzukommende; höchstens ein `all`-Job je
  Mandant und Art), `schedule` (Intervall, Cron oder bei Rechnern täglich/bei Verbindung, mit
  Zeitzone; NULL = nur von Hand) und `verify_schedule` (nur Mail: Restore-Prüfung; NULL = keine),
  Repository (`storage_target_id`, NULL = Primärziel des Mandanten, das einzige, in das geschrieben
  wird), Aufbewahrung (Mail: `retention_policy_id` auf eine Snapshot-Richtlinie, NULL = Standard des
  Mandanten; Rechner: `settings.retention`), `settings` (Rechner: Pfade, Ausschlussmuster,
  Größenlimit, Hooks, Bandbreite in kbit/s als Standard plus optionale Zeitfenster `bandwidthWindows`), `enabled`, `origin` (`user` oder `migration`) und die
  Laufzeitspalten des Schedulers (`next_run_at`, `last_run_at`, `verify_*`). `backup_job_members`:
  ein Objekt oder ein Rechner (genau eines von `protected_object_id` und `endpoint_id`, je höchstens
  in einem Job) mit `overrides` (jsonb) und denselben Laufzeitspalten für ein eigenes Intervall.
  Beide Tabellen haben Row Level Security wie jede Mandantentabelle.
- **Ausführung Mail.** Der Scheduler plant Sicherung und Restore-Prüfung aus den Jobs
  (`apps/scheduler/src/planning.ts` `expandJobUnit`, `store.ts` `loadDueUnits`/`enqueueUnit`): ein Job
  auf seinem Takt für seine Objekte, ein Objekt mit eigenem Zeitplan auf dem Takt seines Mitglieds.
  Der Umfang eines Jobs ist eine reine Regel im Kern (`mailJobObjectIds`), die Scheduler, API und
  Worker teilen. Jeder geplante Lauf trägt `backupJobId` in der Nutzlast. Der Worker reiht nach einer
  Sicherung eine Restore-Prüfung ein, wenn der Job (oder das Mitglied) eine hat (`verifyBackupJobId`),
  sonst, wenn ein Zeitplan älterer Version das verlangt (`verifyScheduleId`).
- **Ausführung Rechner.** Der Agent plant selbst; der Server schreibt die Wirk-Konfiguration (Job plus
  Override) in `endpoints.config` und erhöht `config_version`, nur dort und nur bei einer Änderung
  (`apps/api/src/features/backup-jobs/endpoint-sync.ts`, docs/AGENT.md "Jobs"). Die Zeitfenster der
  Bandbreite (`bandwidthWindows`) stehen mit in dieser Konfiguration; ausgewertet werden sie beim Abruf
  `GET /agent/v1/config` für den Moment der Anfrage (reine Regel `effectiveBandwidthKbps` im Kern), ohne
  etwas zu schreiben und ohne `config_version` zu ändern. Der Agent liest die Konfiguration zu Beginn jeder
  Sicherung neu und bleibt dafür unverändert.
- **Rechner ohne Job sichern nicht (seit 0.2.1).** Die Anmeldung schreibt den Zeitplan `none`
  (`enrolledEndpointConfig`), und ein Rechner, der seinen Job verlässt (Mitglied entfernt, Umfang ohne ihn,
  Job gelöscht), bekommt ihn zurück (`releaseEndpointConfigs`). Ordner und übrige Einstellungen bleiben
  gespeichert; `GET /agent/v1/config` liefert bei `none` aber leere `paths` und keine Hooks
  (`agentFacingConfig`), damit ein Agent vor 0.2.1, der `none` nicht kennt und auf den Standard seines
  Profils zurückfällt, nichts sichert. "Jetzt sichern" und ein Zeitplan von Hand sind für einen Rechner
  ohne Job gesperrt (409 `endpoint-no-job`), die Liste markiert ihn mit `no_job`. Rechner, die schon vor
  0.2.1 ohne Job waren, behalten ihren Zeitplan. Einzelheiten in docs/AGENT.md, "Rechner ohne Job".
- **Wartung bleibt in `schedules`:** Aufbewahrungslauf, Speicherprüfung (scrub), Verzeichnisabgleich,
  Archiv-Sync. Auch ein Zeitplan älterer Version, den kein Job übernehmen konnte, läuft weiter.
- **Aufbewahrung Mail.** Die Objekte eines Jobs, der eine Richtlinie nennt, folgen ihr; eine Richtlinie,
  die auf genau das Objekt zeigt, gilt weiter vor der des Jobs (`withJobRetention` im Kern, vom Worker
  und von der Vorschau der API gleich benutzt). Eine Richtlinie, die ein Job nennt, lässt sich nicht
  löschen (409).
- **Migration älterer Installationen** (`apps/api/src/features/backup-jobs/migration.ts`, Regeln in
  `packages/core/src/backup-jobs/migration.ts`). Beim Start der API, einmal je Mandant
  (`tenants.backup_jobs_migrated_at`), eine Transaktion je Mandant, Advisory-Lock, nichts wird gelöscht:
  Mail: ein Job aus den aktivierten Zeitplänen `backup` und `verify`; objektbezogene Zeitpläne werden
  Overrides des Mitglieds, wenn ihre längste Pause zwischen zwei Läufen nicht länger ist als der kürzeste
  Abstand des Job-Zeitplans (`scheduleGaps`, über die nächsten fünf Wochen; sonst läuft der alte weiter,
  damit kein Objekt seltener gesichert wird, auch nachts, am Wochenende oder über den Monat nicht); hat
  ein Objekt mehrere eigene Zeitpläne einer Art, wird der mit den kürzesten Pausen sein Override und die
  übrigen laufen weiter;
  Zeitpläne, die ein Job übernimmt, behalten ihre Zeile und bekommen `superseded_by_job_id` (ohne
  Fremdschlüssel: ein gelöschter Job erweckt sie nicht wieder); Takte (`next_run_at`) werden übernommen,
  die Zeitpläne werden dafür gesperrt (ein Scheduler, der gerade einen davon ausführt, wird abgewartet;
  die Mandantenzeile nur mit `FOR NO KEY UPDATE`, damit kein Deadlock mit Einfügungen entsteht, die auf
  den Mandanten verweisen). Hat der Mandant schon einen Mail-Job, bleiben seine Zeitpläne und werden im
  Audit als `mail_job_exists` genannt. Rechner: aktive Rechner mit gleichem Profil, System und Zeitplan
  (so wie der Agent ihn liest, Zeitzone eingeschlossen) ergeben einen Job; die Einstellungen, die die
  meisten teilen, sind die des Jobs, der Rest ist Override; die Konfigurationen ändern sich dabei nicht.
  Rechner mit dem Zeitplan `none` (seit 0.2.1) bleiben ohne Job. Zusammenfassung als Audit-Eintrag
  `backup_job.migrated` je Mandant und einer für die Installation. Ein zweiter Lauf ändert nichts.
- **Neue Mandanten** bekommen den Standard-Job (Sicherung alle 8 Stunden, Restore-Prüfung sonntags
  03:00, Umfang `all`) statt zweier Zeitpläne, sobald sie die erste aktive Quelle haben
  (Scheduler, `applyRecommendedDefaults`, oder "Empfohlene Zeitpläne anwenden").
- **Rechte und Demo.** Alle Routen verlangen `tenant_admin` (oder Provider); Provider-Rollen: Ansehen ab
  "Nur lesen" (Hook-Texte maskiert unter "Administrator"), "Jetzt ausführen" ab "Techniker", Anlegen,
  Ändern, Umfang, Löschen ab "Administrator". Ein Hook im Job braucht die frische Anmeldung. In der Demo
  sind alle Schreibzugriffe gesperrt (Standardverweigerung des Demo-Wächters).
- **Audit:** `backup_job.created`, `.updated` (mit den geänderten Feldern, nie Hook-Texte),
  `.deleted`, `.scope.changed` (hinzugefügt, entfernt, Overrides, bei Verschieben auch im Ausgangsjob),
  `.run_requested`, `.migrated`.

## Restore

- Restore-Job mit Quelle (Snapshot, Auswahl), Ziel (Original, anderes Konto, Download),
  Modus (rename/skip), Ausführender (User oder Admin mit Grund). Ein Restore ersetzt nie
  ein vorhandenes Element: "replace" wird für jedes Konto-Ziel von der API abgelehnt (422
  `urn:restow:problem:restore-replace-not-allowed`), nur beim Download ist der Modus
  wirkungslos und wird als "rename" gespeichert. Ausnahme: SharePoint-Websites, bei denen
  "Überschreiben" eine ausdrückliche Wahl ist (Datei wird in SharePoint zur Vorversion,
  Listenelement erhält die gesicherten Werte). Der `restore_mode`-Enum behält den Wert
  für die Historie und für SharePoint. Hinter der API sichern die Engines dasselbe noch
  einmal ab: Postfach, IMAP und OneDrive führen einen gespeicherten Auftrag mit "replace"
  als "rename" aus und sagen das an jedem Element (`mailboxRestoreMode` in
  packages/core/src/restore/common.ts, `oneDriveRestoreMode` in
  packages/core/src/restore/onedrive.ts). Das Überschreiben im Code der gemeinsamen
  Upload-Sitzung (`OneDriveRestoreSession`) erreicht nur die SharePoint-Engine. Geplant für
  später: "replace" für OneDrive-Dateien, bei dem die aktuelle Datei zur Vorversion wird
  statt gelöscht zu werden.
- Datei-Explorer für den Restore: Browsen durch Snapshots, Ordnerbaum und Datei-Versionen
  (Zeitpunkt wählbar), Auswahl einzelner Dateien oder ganzer Ordner. Gilt für OneDrive und
  die Infrastruktur-Dateibackups. Wiederherstellen an Ort, in ein anderes Ziel oder als
  Download.
- Übersicht, Zeitpunkt und Zeitraum (seit 0.6.0): Über den Spalten zeigt der Explorer, was
  der gewählte Sicherungsstand je Bereich enthält (E-Mails, Termine, Kontakte, Dateien: Anzahl,
  Größe, Ordner, in der Quelle gelöscht, aber noch enthalten), daneben, was Microsoft 365 beim
  Lauf meldete (`snapshots.source_signal`, eine Kopie des Manifest-Felds `sourceSignal`;
  `GET /snapshots/:id/summary`). „Zeitpunkt“ öffnet den Sicherungsstand, der zu Datum und
  Uhrzeit galt (`GET /snapshots?before=`). Die Suche ordnet alle Treffer vor dem Seitenschnitt
  nach Datum, neueste zuerst (E-Mail nach Eingang, Termin nach Beginn, Datei nach Änderung),
  liefert die Gesamtzahl und lädt weiter beim Scrollen; ein Zeitraum (`from`, `to`) grenzt mit
  oder ohne Suchtext ein, `across=period` durchsucht alle Sicherungsstände des Zeitraums samt
  dem bei seinem Beginn geltenden, jedes Element einmal in seiner neuesten Fassung dort.
- Download-Restore: ZIP mit EML/Dateien wird serverseitig gestreamt (kein Temp auf
  Platte über 1 GiB), Link mit Ablauf 24 h.
- Aus dem Archiv (seit 0.5.0, #48): Der Explorer bietet Administratoren je Postfach oder
  IMAP-Konto die archivierte Mail seit der neuesten Sicherung als zusätzliche, nur lesende
  Quelle (`GET /archive/gap`). Zurückgeholt wird sie als gewöhnlicher Restore-Job ohne
  Sicherungsstand (`restore_jobs.snapshot_id` NULL, `source_selection.archiveItemIds`): Der
  Worker gibt die Archivobjekte den Engines als Quelle (`RestoreRequest.source`, core
  `restore/archive-source.ts`) statt eines Manifests, immer in einen eigenen Ordner des
  ursprünglichen Kontos. Regeln, Rechte und Audit: docs/ARCHIVE.md, "Aus dem Archiv im
  Restore-Explorer".
- Export als Mail-Dateien (EML-ZIP, MBOX, ggf. MSG) aus Sicherung, importiertem Postfach und
  Archiv: eigener Job `export`, Ergebnis versiegelt im Speicherziel, Download mit Ablauf und
  Audit; Import von Mail-Dateien in ein importiertes Postfach: Job `import`
  (docs/IMPORT.md).
- Verifikation: `verify`-Job stellt eine Zufallsauswahl in ein Prüfziel wieder her
  (Testpostfach je Mandant oder Restow-interner Vergleich MIME-Hash), Ergebnis
  `recovery_readiness` je Objekt (grün/gelb/rot, Datum).
- Health Check (opt-in, rechenintensiv): tiefer Abgleich (Reconciliation) zwischen
  Live-Quelle und letztem Snapshot über alle Quelltypen (M365, IMAP, Infrastruktur) —
  fehlende Objekte, Hash-Abweichungen, Drift — plus vollständiger Storage-Scrub. Kostet
  Graph-/IMAP-Kontingent bzw. CPU, daher je Mandant/Objekt schaltbar; Ergebnis ergänzt
  `recovery_readiness` als eigener Report.

## Audit-Log

`audit_log` ist append-only (Trigger verbietet UPDATE/DELETE), Hash-Kette je Mandant
(prev_hash), täglicher Anker-Hash in `audit_anchor`. Ereignisse: Login, Consent,
Restore, Impersonation, Export, Retention-Löschung, Legal Hold, Schlüsselzugriff,
Lizenzänderung, Lesen von Sicherungsinhalten im Explorer (Ordner, Versionsverlauf,
Suche; mit `onBehalfOf`, wenn es nicht die eigenen Daten sind).

Stand 0.1.0: Aufgezeichnet wird immer, vom Kern. Die Ansicht (Liste, Filter, Detail,
Kettenprüfung) ist ein Modul unter `ee/api/src/audit-log` (Business und Service Provider,
Capability `audit.log`); ein CSV-/PDF-Export ist geplant. Die Kette ist
manipulationserkennend (Hash-Kette plus tägliche Anker, die Anwendungsrollen dürfen nicht
ändern oder löschen), nicht manipulationssicher gegenüber jemandem mit Eigentümerrechten an
der Datenbank.

## API

REST unter `/api/v1`, OpenAPI aus Zod-Schemas, im Kern. API-Keys je Mandant
mit Scopes (`status:read`, `jobs:read`, `items:read`, `users:read`, `restore:write`,
`verify:write`, `users:write`, `webhooks:manage`, ...). Neben Backup/Restore/Verify und
Archiv-Nachweisen liefert die API eine saubere Nutzer-/Postfach-Aufstellung je Mandant
(Directory) zur Anbindung an RMM, PSA und Ticketsysteme; mandantenübergreifend über einen
Provider-Key, solange eine Erweiterung `apiKeys.provider` freischaltet (in der Vollversion:
Service Provider). `GET /tenant` nennt seit dem 01.10.2026 keine Edition mehr.
Seit 0.5.0 (Vertrag 1.10.0, additiv) liefert `GET /provider/billing` mit dem Bereich
`billing:read`, den nur ein Provider-Key tragen kann, je Mandant Kundennummer, Status und eine
Zeile je bepreister Menge (Postfächer, Speicher, Server, Arbeitsplätze, VMs, Container,
Freigaben: Menge, Einheit, Stückpreis, Herkunft des Preises, Betrag) samt Summe, für PSA- und
Abrechnungstools; dieselbe Schätzung wie die Preiskarten der Oberfläche, live zum Zeitpunkt
`generatedAt`, mit `?tenant=` oder `?customerNumber=` auf einen Mandanten eingeschränkt. Jeder
Abruf steht im Audit-Log jedes enthaltenen Mandanten (`api.provider.billing.read`). Den festen
Monatsabschluss dazu gibt es seit 0.6.0 (unten, "Monatsabschluss der Abrechnung").
SSE `/api/v1/jobs/{id}/events`. Die Läufe heißen in der Integrations-API weiter `/jobs`; seit 0.2.0 (Vertrag
1.2.0, additiv) gibt es sie auch unter `/runs` (`listRuns`, `startRunBackup`, `getRun`, `streamRunEvents`).
Die Job-Definitionen (`/api/v1/backup-jobs`) sind Session-API und nicht Teil der Integrations-API.
Webhooks je Mandant (Ereignis,
HMAC-Signatur); seit 0.6.0 hat der Provider eigene Webhooks für Ereignisse der Installation
(unten, "Webhooks des Providers"). Jeder lesende Zugriff auf Nutzer-/Backupdaten ist auditiert.

Der Ereignisstrom der Webhooks kennt `job.failed`, `job.completed` und `verify.completed`; die
Namen sind öffentlicher Vertrag und bleiben. Die Liste ist nicht mehr dreifach definiert, sie
leitet sich aus dem Ereigniskatalog ab (`packages/core/src/reports/catalog.ts`: jedes
Katalogereignis nennt in `webhookEvent` das Stromereignis, das es trägt; API und Worker nehmen
`WEBHOOK_EVENTS` von dort, die Weboberfläche aus ihrem Spiegel des Katalogs). `backup.succeeded`
ist der Katalogname dessen, was der Strom `job.completed` nennt (ein Alias, keine Umbenennung):
Ein Webhook, der `job.completed` abonniert hat, bekommt es weiter mit unveränderter Nutzlast.
Welche Zeile der Benachrichtigungsmatrix eine Stromzustellung betrifft, liest `webhookEventRow`
aus der Warteschlange des Laufs (`data.job.queue`): eine Wiederherstellung (auch einer
Dateifreigabe oder eines Rechners) ist `restore.completed`/`restore.failed`, Archiv- und
Verzeichnisabgleich sind `archive.failed`/`directory.failed`, jeder andere Lauf zählt als
Sicherung (`backup.succeeded`/`backup.failed`); `verify.completed` ist `verify.completed`.
`webhooks.events` hält beides: die abonnierten Stromereignisse und die Spalte des Webhooks in der
Matrix (Katalogereignisse). Eine Stromzustellung geht nur hinaus, wenn beide gesetzt sind
(`emitWebhookEvent` in `apps/api/src/lib/webhooks.ts` und `apps/worker/src/handlers/webhooks.ts`).
Die Webhook-API spricht weiter Stromereignisse: `events` beim Anlegen und Ändern sind die
abonnierten Stromereignisse, ein neu abonniertes schaltet seine Katalogereignisse ein, ein
abbestelltes beendet nur den Strom; ohne `events` beginnt ein neuer Webhook mit den Vorgaben seines
Formats (Chat: Fehler und Warnungen, `restow`: alles). Die Session-API liefert die Spalte
zusätzlich als `notifyEvents`.

Jeder Webhook hat ein Format (`webhooks.format`, Migration 0026, seit 0.3.0; Vertrag 1.3.0,
additiv). `restow` (Standard, alle bestehenden Webhooks) ist der signierte JSON-Umschlag mit
`X-Restow-Signature`, `X-Restow-Event`, `X-Restow-Delivery` und `X-Restow-Attempt`. `discord`,
`slack` und `teams` sind Chatnachrichten in der Form, die die eingehenden Webhooks dieser Dienste
annehmen: Discord `content` plus ein Embed (Titel, Beschreibung, Farbe nach Schwere, Felder,
Zeitstempel, `allowed_mentions` leer), Slack `text` als Rückfall plus Blöcke (Header, Section,
Context), Teams eine Adaptive Card in `{"type":"message","attachments":[...]}` (Workflows /
Power Automate, "Post to a channel when a webhook request is received"; die alten
Office-365-Connectors `*.webhook.office.com` nehmen dieselbe Form an). Die Weboberfläche wählt das
Format beim Eingeben der URL (`discord.com`/`discordapp.com` mit `/api/webhooks/`,
`hooks.slack.com`, `*.webhook.office.com`, `*.logic.azure.com`, `*.powerautomate.com`,
`*.powerplatform.com`); es lässt sich von Hand ändern. Chatformate werden ohne Signatur und ohne
die `X-Restow-*`-Header gesendet, die Oberfläche zeigt für sie kein Secret (gespeichert wird
trotzdem eines, damit ein Wechsel zu `restow` sofort signiert; die Oberfläche erneuert es dann und
zeigt es einmal). Der Worker rendert die Nachricht erst beim Zustellen aus dem gespeicherten
Umschlag (`apps/worker/src/handlers/webhook-formats.ts`), in der Sprache des Mandanten (sonst der
Installation) mit denselben Texten wie die Alarm-Mails (Ursache, Schritte), mit Link auf die
öffentliche URL aus den Einstellungen (sonst `RESTOW_PUBLIC_URL`) und gekürzt auf die Grenzen des
Dienstes (Discord: Inhalt 2000, Titel 256, Beschreibung 4096, Feldwert 1024, Embed gesamt 6000;
Slack: Header 150, Section 3000; Teams: Text 4000). Das Zustellprotokoll zeigt weiter den
Umschlag. Antwortet ein Chatdienst mit 400, 401, 403, 404, 410, 413 oder 422, endet die
Zustellung sofort (URL oder Nachricht falsch, ein gelöschter Discord-Webhook antwortet 404);
429 und 5xx werden wiederholt, frühestens nach `Retry-After`. Für `restow` beendet weiter nur 410
die Zustellung sofort.

### Monatsabschluss der Abrechnung (0.6.0)

`GET /provider/billing` ist eine Schätzung zum Zeitpunkt des Abrufs. Für die Rechnung gibt es seit
0.6.0 (Service Provider, Capability `provider.crossTenantApi`, Vertrag 1.11.0, additiv) einen
festen Monatsabschluss: Je Mandant und Zeile wird die **Spitze des Monats** abgerechnet, die
höchste Tagesmenge, zu den Preisen des Monatsendes, und ein abgeschlossener Monat ändert sich nie
mehr. Der Code liegt unter `ee/api/src/billing-close` (Tagesmenge, Abschluss, Korrekturen, Routen
der Oberfläche), `ee/api/src/provider-api` (Routen der Integrations-API),
`ee/api/src/provider-webhooks` (Webhooks des Providers) und `ee/web/src/billing` (Installation ›
Abrechnung).

**Zeitzone.** Ein "Provider" ist die Installation (`providers` hat genau eine Zeile), seine
Zeitzone die der Installation: `settings.time_zone`, sonst `RESTOW_TIME_ZONE`, sonst `TZ`, sonst
Europe/Berlin (@restow/core `resolveInstallationTimeZone`, eingestellt unter Installation › Server).
Tage und Monate sind Kalendertage in dieser Zone.

**Tabellen** (Migrationen 0108 und 0109, alle nur für die Installationsrolle, `TABLE_ACCESS`
"installation"; die mit `tenant_id` tragen zusätzlich die Mandanten-Policy aus `sql/rls.sql` als
zweite Linie):

- `billing_samples`: eine Zeile je Mandant und Tag (`tenant_id`, `day`, eindeutig), in
  `quantities` die Mengen dieses Tages: `mailboxes`, `storedBytes` (die gespeicherten Bytes, noch
  ohne Rundung) und je Stückzeile (`servers`, `clients`, `vms`, `containers`, `fileShares`) die
  Anzahl. JSONB, damit eine neue bepreiste Menge keine Migration braucht. Gezählt wird genau wie
  in der Schätzung (`readTenantFigures` in `apps/api/src/features/settings/pricing-estimate.ts`),
  für jeden Mandanten, auch ohne Preis: Ein Preis, der erst später im Monat gesetzt wird, gilt
  beim Abschluss für den ganzen Monat. In `prices` (Migration 0109) die Preise, die an dem Tag
  gelten: je abgerechneter Zeile Stückpreis und Herkunft (der eigene Preis des Mandanten, wenn das
  Gate `tenants.additional` offen ist und er einen hat, sonst der der Installation), dazu
  Währung, Speichereinheit und -rundung, die Preise der Installation und ob eigene Preise galten.
  Die Zeilen eines abgeschlossenen Monats werden nach 400 Tagen gelöscht.
- `billing_periods`: eine Zeile je abgeschlossenem Monat (`period` `YYYY-MM`, eindeutig) mit
  Zeitzone, Beginn und Ende als Zeitpunkte, Abschlusszeit, Währung, Speichereinheit und
  -rundung, den Preisen der Installation am Monatsende, Tagen des Monats und Tagen mit Messung.
- `billing_period_tenants`: je Monat und Mandant Name, Kundennummer, Art und Status beim
  Abschluss, die Zeilen (wie `/provider/billing` plus `peakDate`) und die Summe.
- `billing_corrections`: Korrekturen eines abgeschlossenen Monats (Mandant, optional die Zeile,
  Betrag mit Vorzeichen, Begründung, wer).

`billing_periods`, `billing_period_tenants` und `billing_corrections` sind unveränderlich wie das
Audit-Log: Ein Trigger (`restow_forbid_mutation`) weist jedes UPDATE und DELETE ab, den Rollen ist
UPDATE, DELETE und TRUNCATE entzogen (`BILLING_CLOSE_TABLES` in `roles.ts`). Eine Korrektur ist
immer ein neuer Eintrag, nie eine Änderung am Abschluss (Aussage BILLING-001 in docs/CLAIMS.md).

**Tagesmessung.** Ein Hintergrunddienst des API-Prozesses (`billingCloseService`, registriert über
`services` der Erweiterungsschnittstelle; im API-Prozess, weil dort die Zählregeln der Schätzung
liegen und Abschluss und Schätzung so nie auseinanderlaufen) läuft jede Minute, solange die
Lizenz `apiKeys.provider` freischaltet (nicht in der Demo). Ein Durchgang bestimmt den heutigen
Tag in der Zone und misst die Mandanten (nicht `deleting`), die für heute noch keine Zeile haben,
mit den Preisen, die in diesem Moment gelten,
höchstens 50 je Durchgang, einige gleichzeitig; der nächste Durchgang nimmt den Rest. Die Zeile
wird mit `ON CONFLICT DO NOTHING` geschrieben: Zwei Prozesse, die denselben Mandanten messen,
schreiben eine Zeile; ein Mandant, dessen Zahlen nicht lesbar sind, bleibt fällig und wird eine
Minute später wieder versucht. Nach einem Stillstand misst der erste Durchgang sofort den
laufenden Tag. Vergangene Tage lassen sich nicht nachmessen (die Zahlen sind nur jetzt lesbar);
sie bleiben ohne Zeile und werden nicht erfunden. Die Spitze gilt dann über die gemessenen Tage,
und der Abschluss zeigt die Lücke (`days`, `sampledDays` des Monats und je Mandant).

Ein Mandant, der im Monat angelegt wird, wird ab dem Tag gemessen, an dem es ihn gibt; einer, der
gelöscht wird (`deleting`), ab da nicht mehr. Abgerechnet wird bei beiden die Spitze der
gemessenen Tage, ohne Anteilsrechnung (das ist die Regel der Spitze); der gelöschte steht mit
Status `deleting` im Abschluss. Die Zeile eines Mandanten bleibt, bis der Monat abgeschlossen ist
(die Mandantenzeile selbst wird nie gelöscht, das Audit-Log hält sie).

**Abschluss.** Derselbe Dienst schließt in jedem Durchgang, vor der Messung, jeden Monat ab, der
vor dem laufenden Monat der Zone liegt, Messungen hat und noch keinen Abschluss: am 1. um
00:00 in der Zone, innerhalb einer Minute; war der Server dann aus, beim ersten Durchgang danach,
mehrere offene Monate der Reihe nach. Ein Abschluss ist eine Transaktion: Sperre
(`pg_advisory_xact_lock`, `restow:billing-close`), Prüfung, ob der Monat schon abgeschlossen ist,
Berechnung, Einfügen von Monat und Mandantenzeilen, Audit-Eintrag, Zustellungen an die Webhooks
des Providers (unten). Die eindeutige Spalte
`period` und die Sperre sorgen dafür, dass ein Monat genau einmal abgeschlossen wird, auch wenn
zwei API-Prozesse gleichzeitig laufen; bricht der Prozess mitten im Abschluss ab, rollt die
Transaktion zurück und der nächste Durchgang schließt erneut ab. Die Tagesmessung schreibt unter
derselben Sperre (geteilt) und nie in einen abgeschlossenen Monat, so kann eine späte Messung des
letzten Tages den Abschluss nicht unterlaufen.

Je Mandant und Zeile nimmt der Abschluss die höchste Tagesmenge des Monats (beim Speicher die
höchsten gespeicherten Bytes, danach gerundet, wie es am Monatsende galt) und als `peakDate` den
ersten Tag, an dem sie erreicht wurde. Daraus rechnet er mit denselben Funktionen wie die
Schätzung (`estimateTenant`, `billingLines`) mit den **Preisen des Monatsendes**: denen, die die
letzte Messung des Mandanten im Monat festgehalten hat (für einen im Monat gelöschten Mandanten
seine letzte Messung). Währung, Speichereinheit, -rundung und Preise der Installation des Monats
stammen aus der letzten Messung des Monats. Sie werden im Abschluss gespeichert (je Zeile
Stückpreis und Herkunft), eine spätere Preisänderung ändert ihn nicht. Eine Preisänderung mitten
im Monat zählt ab dem Monatsende: Es gilt der Preis des letzten gemessenen Tages. Ein Abschluss,
der wegen eines Ausfalls Tage später läuft, rechnet trotzdem mit den Preisen des Monatsendes;
wer die Preise am 1. ändert, ändert den Vormonat nicht. Nur Messungen ohne festgehaltene Preise
(vor Migration 0109 geschrieben) nehmen die Preise, die beim Abschluss gelten.

**Randfälle.** Ein Mandant ohne Kundennummer steht mit `customerNumber: null` im Abschluss
(`?customerNumber=` findet ihn nicht, `?tenant=` schon); die Kundennummer wird beim Abschluss
festgehalten. Die eigene Organisation (`internal`) steht mit ihren Zeilen darin und zählt nicht in
`total`. Ein Mandant ohne Preis steht ohne Zeilen und mit `total: null` darin. Sommerzeit: Ein Tag
ist ein Kalendertag, auch mit 23 oder 25 Stunden, und hat eine Messung; Beginn und Ende des
Monats sind 00:00 in der Zone (gibt es 00:00 an dem Tag nicht, die erste Minute danach). Ändert
jemand die Zeitzone im Monat, verschiebt sich die Tagesgrenze ab da; ein Tag kann dabei einmal
ausfallen, doppelt gemessen wird keiner (eindeutig je Mandant und Tag). Der Abschluss nennt die
Zone, mit der er gerechnet hat. Der erste Monat nach dem Update auf 0.6.0 hat Messungen erst ab
dem Update und wird trotzdem abgeschlossen (`sampledDays` zeigt es).

**API** (Bereich `billing:read`, nur Provider-Key, wie `/provider/billing`):

- `GET /provider/billing/periods`: die abgeschlossenen Monate, neueste zuerst (Monat, Zone,
  Beginn, Ende, Abschlusszeit, Währung, Zahl der Mandanten, `total`, `correctedTotal`, Zahl der
  Korrekturen), und unter `open` der laufende Monat mit `closesAt`. Enthält keine Daten eines
  Mandanten und wird nicht auditiert.
- `GET /provider/billing/periods/{YYYY-MM}`: der Monat in der Form von `/provider/billing`
  (`currency`, `storageBilling`, `tenants` mit `lines`, `total`, `missing`) plus `period`,
  `status: "closed"`, `timeZone`, `startsAt`, `endsAt`, `closedAt` (auch als `generatedAt`),
  `days`, `sampledDays`, je Zeile `peakDate`, je Mandant `sampledDays`, `corrections` und
  `correctedTotal`, und `correctedTotal` über alle Kunden. Mit `?tenant=` oder
  `?customerNumber=` wie dort. Der laufende (offene) Monat wird hier nicht geliefert: 404 mit
  `urn:restow:problem:billing-period-open` und `closesAt`; ein vergangener Monat ohne Abschluss
  (keine Messungen) 404. Jeder Abruf steht im Audit-Log jedes enthaltenen Mandanten
  (`api.provider.billing.period.read`).
- `POST /provider/billing/periods/{YYYY-MM}/corrections` (Bereich `billing:write`, neu, nur
  Provider-Key): eine Korrektur `{tenantId, type?, amount, reason}`, Betrag mit Vorzeichen in der
  Währung des Monats. Nur für einen abgeschlossenen Monat und einen Mandanten darin. Der
  Abschluss bleibt, wie er war; die Korrektur steht daneben und in `correctedTotal`.

**Oberfläche** (Installation › Abrechnung, `ee/web/src/billing`, Service Provider; die
Session-Routen unter `/api/v1/billing/periods` in `ee/api/src/billing-close/routes.ts` liefern
dieselben Antworten): die Liste der Monate (der offene mit "schließt am …", die abgeschlossenen
mit Summe und Summe mit Korrekturen), ein Monat mit seinen Mandanten, je Zeile Spitze, Tag der
Spitze, Stückpreis mit Herkunft und Betrag, gemessene Tage gegen Tage des Monats, die
Korrekturen und der CSV-Export. Jede Rolle des Provider-Teams liest, nur der Eigentümer trägt
eine Korrektur ein (Betrag und Begründung). Der Export steht als `billing.period.exported` in der
Kette der Installation.

Die CSV-Datei (RFC 4180, UTF-8 mit BOM, Formelzeichen am Zellanfang mit `'` entschärft, wie die
Statistik-Exporte) hat eine Zeile je Mandant und Zeile, eine Zeile je Korrektur und für einen
Mandanten ohne Zeile eine Zeile mit leeren Zeilenspalten. Spalten (Feldnamen der API, in jeder
Sprache gleich): `period`, `tenantId`, `tenantName`, `customerNumber`, `kind`, `status`,
`sampledDays` (des Mandanten), `days` (des Monats), `row` (`line` oder `correction`), `type`
(die Zeile; bei einer Korrektur die korrigierte oder leer für die ganze Rechnung), `quantity`
(die Spitze), `unit`, `unitPrice`, `priceSource`, `amount` (Betrag der Zeile oder der
Korrektur), `peakDate`, `currency`, `reason` (nur Korrektur), `createdAt` (nur Korrektur).

**Audit.** `billing.period.closed` in der Kette der Installation (Akteur `system`; Monat, Zone,
Mandanten, Summe), in der Transaktion des Abschlusses; `billing.correction.created` in der Kette
des Mandanten (Monat, Zeile, Betrag, Begründung, Key oder Person), in der Transaktion der
Korrektur; `api.provider.billing.period.read` je Mandant beim Lesen eines Monats über die API;
`billing.period.exported` beim CSV-Export.

**Webhook.** `billing.period_closed` geht an die Webhooks des Providers (unten), eingereiht in der
Transaktion des Abschlusses: genau dann, wenn der Abschluss festgeschrieben ist, und genau einmal
je Monat. Inhalt `data`: `period`, `closedAt`, `currency`, `tenants` (Anzahl), `total` und `url`
(der Monat in der Integrations-API, absolut mit der öffentlichen URL der Installation, sonst als
Pfad), keine Zahlen eines Mandanten: die liest das Tool unter `url`, auditiert.

### Webhooks des Providers (0.6.0)

Neben den Webhooks je Mandant hat der Provider eigene (Service Provider, `provider_webhooks`,
Migration 0109, nur für die Installationsrolle): für Ereignisse der Installation, nicht eines
Mandanten, zuerst `billing.period_closed`. Ein Mandanten-Webhook taugt dafür nicht (der Mandant
bekäme die Abrechnung seines Providers), die Empfänger des Providers bekommen nur Mails.

- **Verwaltung:** Integrations-API `/provider/webhooks` mit einem Provider-Key und dem Bereich
  `webhooks:manage` (derselbe, mit dem ein Mandanten-Key die Webhooks seines Mandanten verwaltet):
  Liste, Anlegen (der Signaturschlüssel steht nur in dieser Antwort), Ändern (Name, URL,
  Ereignisse, aktiv), Löschen, Schlüssel erneuern, `webhook.test` senden, die letzten 50
  Zustellungen. In der Oberfläche unter Installation › Provider-API unter den Provider-Keys
  (`ee/web/src/provider-api/provider-webhooks-card.tsx`; Session-Routen `/api/v1/provider-webhooks`):
  jede Rolle des Provider-Teams sieht sie, nur der Eigentümer ändert sie, wie die Provider-Keys.
  Jede Änderung steht in der Kette der Installation (`provider_webhook.created`, `.updated`,
  `.deleted`, `.tested`, `.secret_rotated`), die URL nur mit ihrem Ursprung.
- **Zustellung:** dieselbe Tabelle `webhook_deliveries` wie die Mandanten-Webhooks, mit
  `tenant_id` und `webhook_id` leer und `provider_webhook_id` gesetzt; die Prüfung
  `webhook_deliveries_owner_ck` verlangt genau einen Eigentümer (Mandant mit Webhook oder
  Provider-Webhook). Mandanten-Sitzungen sehen diese Zeilen nie (Mandanten-Policy). Der
  Zustell-Worker (`apps/worker/src/handlers/webhooks.ts`) holt sie mit den anderen ab, liest sie
  auf dem Installations-Pool statt in einer Mandanten-Transaktion und signiert mit dem Schlüssel
  des Webhooks, der auf Installationsebene versiegelt ist (`RESTOW_MASTER_KEY`); Wiederholungen
  (8 Versuche über etwa einen Tag), Lease, `Retry-After` und Aufräumen nach 30 Tagen wie dort.
- **Form:** immer der signierte `restow`-Umschlag `{id, event, version, createdAt,
  scope: "provider", data}` mit `X-Restow-Event`, `X-Restow-Delivery`, `X-Restow-Attempt` und
  `X-Restow-Signature: sha256=<HMAC-SHA-256 des Rohkörpers>`; Chat-Formate gibt es hier nicht.
- **Gesundheit:** wie bei einem Mandanten-Webhook (`failing_since`, `consecutive_failures`,
  `last_failure`): Ein endgültiger Fehler oder drei Fehlversuche über mindestens 15 Minuten
  melden `notification.delivery_failed` einmal je Episode, als Meldung ohne Mandant in der Glocke
  des Providers und als `report_events`-Zeile mit `audience: "provider"` für die Empfänger des
  Providers; die nächste erfolgreiche Zustellung beendet die Episode. Wie ein Mandanten-Webhook
  wird ein fehlschlagender Webhook nicht von selbst abgeschaltet, sondern von Hand pausiert.

## Berichte und Benachrichtigungen

Regeln je Mandant in `report_rules`, zwei Auslöser:

- **Ereignis** (immer, Kern): Der Worker schreibt jedes Ereignis als In-App-
  Benachrichtigung (`notifications`, die Glocke) und legt in derselben Transaktion für
  jede aktive Ereignisregel des Mandanten, die das Ereignis nennt, Zustellungen in
  `report_deliveries` an (`apps/worker/src/reporting.ts`). Ereignisse (Katalog in
  `packages/core/src/reports/catalog.ts`, jedes mit Gruppe und Schwere `error`, `warning` oder
  `info`): `backup.failed`, `backup.succeeded`, `restore.failed`,
  `restore.completed`, `archive.failed`, `directory.failed`, `verify.red`,
  `verify.yellow`, `verify.recovered`, `verify.completed`, `scrub.corrupt`, `scrub.repaired`,
  dazu für Server und
  Clients `endpoint.stale`, `endpoint.suspicious_snapshot`, `endpoint.storage_quota` und
  `endpoint.repository_locked` (docs/AGENT.md, "Alarme"), sowie `backup.suspicious`
  (Gruppe Wiederherstellbarkeit, Fehler): ein Sicherungsstand eines Rechners, einer Freigabe,
  eines Proxmox-VE-Gasts, Postfachs oder OneDrives zeigt Anzeichen von Ransomware, einmal je
  Objekt und Episode (siehe "Ransomware-Erkennung" unten und docs/RANSOMWARE.md). Drosselung je
  Regel und Gegenstand (Objekt, Rechner, Gast, sonst Auftragstyp) über `throttle_minutes`.
  `backup.overdue` (`apps/worker/src/overdue.ts`, mit dem Endpoint-Monitor alle fünf Minuten):
  keine erfolgreiche Sicherung eines Postfachs, OneDrives, IMAP-Kontos, Rechners oder Gasts
  (VM oder Container von Proxmox VE) länger als die Zeitpläne seiner aktivierten Backup-Jobs
  vorsehen (doppelter längster Abstand, ohne Zeitplan zwei Tage), einmal je Gegenstand und
  Strecke. Ein Postfach, OneDrive oder IMAP-Konto, das kein aktivierter Mail-Job mehr umfasst
  (aus einem Job mit benannten Objekten genommen, oder nur von einem deaktivierten Job genannt;
  `mailObjectsInNoJob` in `packages/core/src/backup-jobs/scope.ts`), meldet nie
  `backup.overdue`: Es steht als „In keinem Backup-Job“ in der Wiederherstellbarkeit, wird nach
  seiner letzten Sicherung ohne deren Alter bewertet (wie ein aus der Quelle entferntes Objekt)
  und hält den Mandanten vom Grün fern. Eine Ereignisregel mit `backup.overdue` kann eine eigene Frist setzen
  (`report_rules.overdue_after_hours`, 24 bis 720 Stunden, Migration
  `0031_report_rule_overdue_deadline`): Diese Regel bekommt ihre Alarme dann nach ihrer Frist,
  einmal je Gegenstand und Strecke, und nicht mehr mit dem Alarm an der Grenze der Zeitpläne;
  die Glocke folgt weiter den Zeitplänen.
- **Zeitpunkt** (nur solange eine Erweiterung `reports.timed` freischaltet; in der
  Vollversion Business, Capability `reports.scheduled`): Kadenz wie bei Zeitplänen
  (Intervall oder Cron in einer Zeitzone). Der Scheduler legt fällige Berichte als
  Zustellungen an (`apps/scheduler/src/reports.ts`); eine Regel ohne `next_run_at` bekommt
  nur ihren ersten Termin und feuert nicht sofort. Den Inhalt (Kennzahlen des Reiters
  Statistik der Übersicht für den Zeitraum, gewählte Abschnitte) baut das Modul
  `ee/api/src/reports/summary.ts` (FeatureHook `reportSummary`); ohne es, oder solange
  `reports.timed` aus ist, wird eine Zustellung als `skipped` (`not_available`) protokolliert.

`report_deliveries` ist Ausgang und Protokoll in einem, wie `webhook_deliveries`. Ein
Hintergrunddienst im API-Prozess (`apps/api/src/features/reports/dispatcher.ts`)
beansprucht fällige Zeilen mandantenübergreifend (`FOR UPDATE SKIP LOCKED` plus Lease),
rendert sie in der Sprache der Regel oder des Mandanten und stellt sie zu: E-Mail über den
Mail-Transport der Einstellungen, Glocke (nur Berichte; Ereignisse stehen ohnehin dort),
Webhook als signierte Zustellung (`report.alert`, `report.summary`) über den
Webhook-Dispatcher des Workers. Fehlschläge werden nach 1, 5, 15 und 60 Minuten wiederholt,
dann aufgegeben. Im Demo-Modus sendet der Dienst nichts (NoopNotifier). Regeländerungen und
Testsendungen stehen im Audit-Log (`report.rule.*`, `report.test_sent`).

### Ablauf von App-Zugangsdaten (Microsoft 365)

Seit 0.4.7 erinnern zwei Ereignisse, bevor ein Client-Secret oder Zertifikat einer Microsoft-365-App
abläuft (Bedienung: docs/ENTRA-SETUP.md, Teil 3 und "Alternative: eine eigene App pro Quelle"):

- `installation.app_secret_expiring` (Gruppe Installation, Warnung; nur für Provider-Admins wählbar)
  für die zentrale App. Geprüft im API-Prozess von `SecretWatch`
  (`apps/api/src/features/updates/secret-watch.ts`, gebaut wie `DiskWatch`: erster Lauf nach zwei
  Minuten, dann alle 15 Minuten, im Demo-Modus aus). Das Datum kommt aus `resolveEntraApp()`: das
  eingetragene Ablaufdatum des Secrets, `ENTRA_CLIENT_SECRET_EXPIRES_AT` für ein Secret aus der
  Umgebung oder `notAfter` des Zertifikats. Der Stand liegt in `settings.app_secret_alerts`
  (`{ central: { expiresAt, stage, at } }`, Migration `0068_app_secret_alerts`), gelesen mit
  `FOR UPDATE`, damit mehrere API-Instanzen nur einmal melden.
- `object.inactive` (Gruppe Läufe, Hinweis) und `object.inactive_many` (Gruppe Läufe, Warnung):
  Restow sichert ein Objekt nicht mehr, weil die Quelle es als entfernt, deaktiviert, ohne Lizenz
  oder gesperrt meldet. Einmal je Objekt und Übergang (`protected_objects.inactive_notified_at`),
  geschrieben von `apps/worker/src/inactive-notices.ts` nach jedem Verzeichnisabgleich und in der
  Transaktion, in der ein Backup ein Objekt inaktiv markiert. Mehr als 10 Objekte oder mehr als
  20 % der gesicherten Objekte eines Mandanten an einem Tag ergeben eine Warnung statt vieler
  Hinweise (höchstens eine je Tag, Betreff `inactive_many:<Mandant>:<Tag>`); zwei Ereignisse, weil
  die Kanäle nach der festen Stufe des Katalogs filtern. Die Glocke führt zu den geschützten
  Objekten mit dem Filter `to_confirm`. Dieselben zwei Ereignisse tragen ab 0.4.8 die Frage nach
  einem IMAP-Konto mit wiederholt abgelehnter Anmeldung (`details.question = "login"`, einmal je
  Serie von Fehlschlägen, Betreff der Sammelwarnung `inactive_many:<Mandant>:<Tag>:login`);
  `details.kind` bleibt die Art des Objekts, der Filter heißt `login_question`.
- `source.app_secret_expiring` (Gruppe Läufe, Warnung; auch für Mandanten-Admins) für die eigene App
  einer Quelle. Geprüft im Endpoint-Monitor des Workers (`apps/worker/src/source-app-expiry.ts`, alle
  fünf Minuten) über aktive M365-Quellen aktiver Mandanten. Das Datum steht öffentlich in
  `sources.config.ownApp` (`secretExpiresAt`, beim Zertifikat `certificateNotAfter`), es muss nichts
  entsiegelt werden; der Stand in `config.ownApp.expiryAlert`, geschrieben mit `jsonb_set`, damit
  gleichzeitige Änderungen der API erhalten bleiben. `PATCH /sources/:id/own-app/expiry` trägt das
  Datum eines Secrets nach, ohne das Secret erneut einzugeben.

Beide nutzen dieselben Stufen (`packages/core/src/entra/expiry.ts`): `soon30` ab höchstens 30 ganzen
Tagen, `soon7` ab höchstens 7, `expired` ab dem Ablaufzeitpunkt (dann mit Schwere `error`). Gemeldet
wird nur eine Stufe, die über der für dasselbe Datum schon gemeldeten liegt, also höchstens einmal je
Stufe und Datum, ohne Nachholen früherer Stufen; ein neues Datum (Rotation, geändertes Datum, neues
Zertifikat) beginnt von vorn. Die Stufe steht in `details.stage`, und die Drosselschlüssel enthalten sie
(`entra_app:<expiresAt>:<stage>`, `source_app:<sourceId>:<expiresAt>:<stage>`), damit eine Drosselung
die nähere Erinnerung nicht schluckt. Die Badge der Oberfläche
(`apps/web/src/features/shared/credential-expiry.ts`) folgt denselben Schwellen: gelb ab 30, rot ab 7
Tagen. Das Ablaufdatum eines Secrets kommt nicht aus Graph (das bräuchte `Application.Read.All`, das
bewusst nicht angefordert wird), sondern wird eingetragen.

### Benachrichtigungsmatrix: welcher Kanal welches Ereignis bekommt

Seit 0.4.0 (Migration `0038_notification_matrix`) speichert jeder Kanal selbst, welche Ereignisse er
bekommt; die Seite Integrationen › Benachrichtigungen zeigt das je Mandant als Matrix
(`GET`/`PUT /api/v1/reports/matrix`, `apps/api/src/features/reports/matrix.ts`, Oberfläche
`apps/web/src/features/integrations/notifications/`). Zeilen sind die Ereignisse des Katalogs,
gruppiert (Läufe, Wiederherstellbarkeit, Speicher, Installation) und nach Schwere markiert;
Spalten sind die Glocke, jeder Webhook und jeder Benachrichtigungsempfänger; je Spalte gibt es die
Schnellwahl „Nur Fehler", „Fehler und Warnungen", „Alle". Die Spalten:

- Webhook: `webhooks.events` (Katalogereignisse neben den abonnierten Stromereignissen, siehe API).
  Ein Häkchen an einem Ereignis, das der Strom trägt, abonniert auch dessen Stromereignis; ein
  Stromereignis bleibt abonniert, solange eines seiner Ereignisse an ist (`webhookColumnUpdate`).
- Empfänger: `tenant_notification_recipients.events` ersetzt die vier Flags (Katalogereignisse und
  `report.weekly` für den Wochenbericht). Die Kategorien des Assistenten und der Mandantenseite sind
  Abkürzungen für Ereignismengen.
- Glocke: `tenants.bell_events`; null heißt Vorgabe (`DEFAULT_BELL_EVENTS`: alles außer den
  Routineereignissen `backup.succeeded` und `verify.completed`). Die Glocke blendet beim Lesen aus,
  was ihre Spalte abgewählt hat; die Zeilen bleiben (Überfälligkeits- und Speicherprüfung lesen
  einige zurück). Routineereignisse schreibt der Worker nur, wenn die Glocke sie will.

Regeln behalten Drosselung, Zeitpläne und Frist; sie senden aber kein Ereignis an einen Kanal,
dessen Spalte es abgewählt hat. Geprüft wird dort, wo Ereignisse zu Zustellungen werden:
`plannedDeliveries` (`packages/core/src/reports/rules.ts`, mit den Spalten aus
`apps/worker/src/reporting.ts` bzw. `apps/api/src/features/reports/channels.ts`), die
Update-Meldung (`apps/api/src/features/updates/notify.ts`) und beim Senden noch einmal der
Dispatcher (eine inzwischen abgewählte Zustellung wird `skipped`, Grund `channel_off`; Tests und
Berichte nie). Eine Adresse, die nur in einer Regel steht und kein Empfänger des Mandanten ist,
hat keine Spalte und folgt allein der Regel. Installationsweite Ereignisse (`update.available`)
sind Zeilen nur für Provider-Admins; speichert ein Mandanten-Admin, bleiben sie, wie sie waren.

Die Empfänger senden über Regeln mit `recipient_category` (`apps/api/src/features/reports/defaults.ts`):
`jobFailures` und `readinessRed` (die Regeln der Migration 0010, mit ihren Ereignissen) tragen jeden
Empfänger, der eines ihrer Ereignisse will; `weeklyReport` trägt `report.weekly`; jedes weitere
gewünschte Ereignis landet in einer Regel je Schwere (`errors`, `warnings`, `notices`; Letztere ohne
Drosselung), damit eine Erfolgsmeldung nie einen Fehler zum selben Postfach drosselt. Die
Ereignisse dieser drei Regeln folgen den Empfängern.

Vorgaben: Ein neuer Chat-Webhook (Discord, Slack, Teams) bekommt Fehler und Warnungen, ein neuer
signierter JSON-Webhook wie bisher alles. Bestehende Kanäle bekommen mit dem Update genau das, was
sie vorher bekamen: Die Migration übersetzt die Empfänger-Flags in die Ereignisse ihrer Regeln
(„Lizenz- und Update-Hinweise" hatten nie ein Ereignis und entfallen) und nimmt jedes Ereignis auf,
das eine Regel an die Adresse schickt; ein Webhook bekommt die Katalogereignisse seiner
Stromabonnements und jedes Ereignis, das eine Regel an ihn schickt, ohne dass ein Webhook, an den nur
Regeln senden, dadurch den Strom abonniert. Speichern der Matrix steht im Audit-Log
(`report.matrix_updated`, mit Kanal-IDs und Anzahlen, nie Adressen).

### Ransomware-Erkennung

Jeder neue Sicherungsstand wird aus dem beurteilt, was die Sicherung ohnehin gesehen hat; die
gesicherten Daten werden nie ein zweites Mal gelesen (Einzelheiten, Schwellenwerte und Grenzen:
[RANSOMWARE.md](RANSOMWARE.md)).

- **Signale** (`packages/core/src/ransomware/`): Menge der Änderungen (neue und geänderte
  Dateien bzw. Elemente, hinzugekommene Bytes) gegen Median und MAD der letzten unauffälligen
  Sicherungsstände desselben Objekts; massenhafte Löschungen; Umbenennungen mit angehängter
  oder ersetzter Endung; bekannte Ransomware-Endungen und Namen von Lösegeldforderungen
  (versionierte Liste, nur auf dem Server abgeglichen); Shannon-Entropie der ersten und letzten
  64 KiB einiger neuer Dateien, nach Dateityp beurteilt, komprimierte Formate nie.
- **Aktivitätsbericht**: Agent und Freigabe-Runner vergleichen den neuen Snapshot mit dem
  vorigen per `restic diff --json --no-lock` (nur Metadaten) und schicken eine Zusammenfassung
  (`activity`, Version 1) mit dem Abschluss des Laufs; ein OneDrive-Backup bildet sie aus den
  Delta-Elementen. Ältere Agenten schicken keinen: Die Signale heißen dann "nicht verfügbar".
- **Beurteilung** (`apps/worker/src/suspicion/scan.ts`): alle zwei Minuten, in einem Worker,
  jeder fertige Backup-Lauf der letzten 72 Stunden ohne Beurteilung; Ergebnis je Sicherungsstand
  in `restore_point_suspicions` (Migration `0045_ransomware_detection`). Die Vergleichsbasis
  kommt aus den Lauf-Tabellen; verdächtige Sicherungsstände ohne Fehlalarm bleiben draußen.
- **Alarm**: `backup.suspicious` nur für den ersten verdächtigen Sicherungsstand einer Episode;
  eine Episode endet mit einem Sicherungsstand ohne Befund oder einem Fehlalarm.
- **Oberfläche und API**: Badge "Verdächtig" (rot, nie grün) am Sicherungsstand und am Objekt,
  der Hinweis auf den letzten unauffälligen Sicherungsstand in allen Restore-Ansichten,
  Fehlalarm mit Notiz (`/api/v1/suspicions`, auditiert), Schwellenwerte je Installation unter
  Installation > Ransomware-Erkennung (`/api/v1/settings/ransomware`, Inhaber).

### Empfänger des Providers, Sammelmails, Zustellfehler und Branding (0.5.0)

Für Betreiber beschrieben in [NOTIFICATIONS.md](NOTIFICATIONS.md); hier, wie es gebaut ist.

- **Ein Weg für Ereignisse**: `raiseReportEvents` in `packages/db/src/report-events.ts` schreibt
  in der Mandanten-Transaktion die Glocke, plant die Zustellungen der Regeln (Drossel, Spalten der
  Matrix, Sammelmail) und legt für jedes Katalog-Ereignis eine Zeile in `report_events` an. Der
  Worker (`apps/worker/src/reporting.ts`) und die API (Zustellfehler) rufen ihn auf;
  `raiseInstallationEvent` (`apps/api/src/features/updates/notify.ts`) schreibt die
  Installations-Ereignisse mit `tenant_id` NULL.
- **Kritische Ereignisse** (`critical` im Katalog: `backup.suspicious`,
  `endpoint.suspicious_snapshot`, `endpoint.backups_deletion_scheduled`, `scrub.corrupt`,
  `verify.red`, `backup.unusually_large`, `installation.disk_low`,
  `installation.disk_reserve_released`) und
  `notification.delivery_failed` gehen immer sofort, immer an die Pflichtempfänger und immer in
  die Glocke (`bellEventsOf`, `BELL_LOCKED_EVENTS`).
- **Empfänger des Providers** (`provider_notification_recipients`, Installationsrolle): die
  Inhaber des Provider-Teams (`kind = 'owner'`, abgeglichen mit dem Team,
  `syncOwnerRecipients`) und weitere Adressen; Inhaber und `mandatory` sind die
  Pflichtempfänger.
- **Verteilung** (`apps/api/src/features/reports/fanout.ts`): Der Dispatcher holt je Takt die
  nicht verteilten Zeilen aus `report_events` (`FOR UPDATE SKIP LOCKED`) und plant je Empfänger
  des Providers eine Mail mit `tenant_id` NULL und `about_tenant_id`, ohne Adressen, die das
  Ereignis schon über eine Regel des Mandanten bekommen, mit 60 Minuten Drossel je Empfänger und
  Gegenstand (Hinweise ungedrosselt). Row Level Security verbirgt diese Zeilen vor jeder
  Mandanten-Sitzung. Verteilte Ereignisse werden nach sieben Tagen gelöscht.
- **Sammelmails**: `report_deliveries.digest` (`hourly`, `daily`) hält eine Mail bis
  `next_attempt_at` (volle Stunde UTC, 07:00 in der Zeitzone des Mandanten, sonst der
  Installation); `dispatchDigestsOnce` schickt je Mandant (oder Provider), Adresse und Fenster eine
  Mail und vermerkt alle Zeilen mit derselben `digest_group`. Webhooks und die Glocke sammeln nie.
- **Zustellfehler** (`apps/api/src/features/reports/delivery-failure.ts`, Worker
  `handlers/webhooks.ts` `recordWebhookHealth`): Eine Mail, die endgültig scheitert (SMTP 5xx
  an RCPT/DATA und Graph `ErrorInvalidRecipients` sofort und ohne Wiederholung, alles andere nach
  den Wiederholungen), löst je Episode einmal `notification.delivery_failed` aus: der Versand
  insgesamt in `settings.mail_failure`, ein Empfänger an seiner Zeile (`failing_since`,
  `failure_alerted_at`), eine nur in einer Regel genannte Adresse höchstens einmal in 24 Stunden.
  Die Episode wird in derselben Transaktion vermerkt, die den Alarm auslöst. Eine 5xx-Antwort an
  RCPT/DATA, die den Absender nennt („Sender address rejected", „not owned by user",
  `5.2.252 SendAsDenied`), zählt wie eine an MAIL FROM als `smtp_sender_rejected` zum Versand
  insgesamt. Dessen Alarm erreicht die Webhooks aller Mandanten und trägt deshalb nur den Grund,
  nie die Antwort des Servers (die bleibt in `settings.mail_failure` und an der gescheiterten
  Zustellung). Ohne Transport und mit `settings.mail_not_needed` plant die Verteilung keine Mail an
  die Empfänger des Providers, und `mail_not_configured` löst keinen Alarm aus.
  Ein Webhook führt `failing_since`, `consecutive_failures`, `failure_alerted_at` und
  `last_failure`; er meldet bei einem endgültigen Fehler sofort, sonst nach drei Fehlversuchen in
  Folge über mindestens 15 Minuten. Der gestörte Kanal wird beim Planen ausgelassen
  (`deliveryFailureExclusion`); ein Alarm über einen Zustellfehler löst nie einen weiteren aus.
- **Zusammenfassungen**: `report_rules.cadence` (`daily`, `weekly`, `monthly`) wählt den
  Kalenderzeitraum in der Zeitzone der Regel (`packages/core/src/reports/period.ts`),
  `attach_pdf` hängt den Statistikbericht an, `kind = 'customer'` ist der Kundenmonatsbericht.
  Die Zusammenfassungen des Providers über alle Mandanten stehen in `provider_report_rules`; der
  Scheduler legt ihre Zustellungen ohne Mandanten an, `ee/api/src/reports/summary.ts` summiert
  jeden aktiven Mandanten in einer eigenen Mandanten-Transaktion.
- **Branding** (`apps/api/src/features/branding`): `provider_branding` (Installation),
  `tenant_branding` (Row Level Security) und `branding_images` (Installationsrolle, PNG und JPEG
  ohne Metadaten, SVG abgelehnt). `effectiveBrand` wählt nach den Gates (`branding.tenant`, sonst
  `branding.provider`, sonst der Produktname) und hält das Ergebnis eine Minute. Mails tragen das
  Logo als Inline-Anhang (`cid:`); `GET /api/v1/public/branding/:token.(png|jpg)` und
  `/accent/:hex.png` liefern ohne Sitzung nur das Bild, für Discord und Teams.
- **Neue Gates**: `branding.provider` (Business), `branding.tenant` und `reports.customer`
  (Service Provider); im Worker `branding.provider` und `branding.tenant`. Ab 0.7.0
  `storageNode.appliance` (Business): das Installer-ISO des Speicherknotens; der Knoten im
  Container bleibt in jeder Edition.

## Setup und Betriebsmodi

Erststart läuft über einen Setup-Wizard. Konfiguration in `settings` (ein Datensatz je
Installation, in der DB, nicht im Repo). Der Wizard legt den ersten Admin, `settings`,
Provider-Zeile, SMTP-Secret, die Annahme des Betreiberhinweises und die Audit-Einträge in
**einer** Transaktion an und setzt dabei `settings.setup_completed_at`; danach ist der
öffentliche Wizard dauerhaft geschlossen (einseitige Sperre, unabhängig von Konten und
Rollen). Ein abgebrochenes Setup hinterlässt nichts. Der Wizard fragt den Namen der eigenen
Organisation ab (Pflichtfeld `providerName`, gespeichert als `providers.name`); gleich nach der
Setup-Transaktion legt die API daraus den Mandanten `kind = internal` an (Organisation, Zeile,
Schlüssel, Alarmregeln für den ersten Admin, Audit-Eintrag; wie jeder erste Mandant ohne
`tenants.additional`). Scheitert das, bleibt das Setup vollständig, der Fehler wird geloggt und
als `setup.internal_tenant_failed` in die Installationskette geschrieben, und das Dashboard
bietet an, die eigene Organisation anzulegen. Einstellungen ändert der Provider-Admin
danach in der Oberfläche. Der Admin mit Passwort muss vor allem anderen eine
Authenticator-App (TOTP) einrichten.

Nach dem Betreiberhinweis fragt der Wizard einer neuen Installation „Was möchten Sie mit Restow
schützen?": je Modul ein Kästchen, alle vorbelegt, mindestens eines (`modules` im Setup-Request,
sonst 422; ohne das Feld sind alle Module an). Die Wiederherstellung aus einem Dump und der
Worker-Knoten überspringen den Schritt: Der Dump bringt seine Module mit. Die Module der
Installation (`apps/api/src/lib/modules.ts`, dieselbe Liste in `apps/web/src/lib/modules.ts`)
sind die Bereiche des Produkts:

| Modul | Umfang |
| --- | --- |
| `microsoft365` | Microsoft 365: Postfächer, OneDrive, SharePoint-Websites, Gruppen und Teams (Quellen `m365`) |
| `imap` | IMAP-Postfächer (Quellen `imap`); Google Workspace läuft bis zu einer eigenen Quelle darüber |
| `archive` | Mail-Archiv (docs/ARCHIVE.md) |
| `endpoints` | Server & Clients: Rechner mit Agent und Freigaben |
| `pve` | Proxmox VE: VMs und Container (docs/PVE.md) |

Gespeichert werden in `settings.modules` (Migration 0094, JSON `{ hidden: [...] }`) nur die
**ausgeschalteten** Module: Eine Installation aus einem früheren Release hat `{}` und zeigt nach
dem Update alles wie zuvor, und ein Modul, das ein späteres Release ergänzt, ist an, bis es jemand
ausschaltet. Geändert wird unter **Installation › Server & Betrieb › Module** (`GET`/`PUT
/api/v1/settings/modules`, `{ enabled: [...] }` mit mindestens einem Modul; lesen darf jeder
Provider-Admin mit allen Mandanten, ändern Administratoren und Owner; Audit
`settings.modules.updated` mit vorher, nachher und was umgeschaltet wurde). `GET /api/v1/me` trägt
die eingeschalteten Module als `modules`, damit das Menü ohne eigene Anfrage steht; sie gelten für
alle Angemeldeten der Installation, eine Übersteuerung je Mandant gibt es nicht.

Ein ausgeschaltetes Modul wird **nur ausgeblendet**: seine Menüeinträge und die Befehle der
Befehlspalette (`NavItem.modules`, gefiltert in `lib/use-nav-items.ts`), seine Karten in der
Übersicht (`widget-registry.tsx`), seine Bereiche der Mandanten- und der Installationsseite
(Unternavigation) und seine Einträge beim Anlegen (Reiter unter Verbindungen, Job-Typ unter „Neuer
Job"). Was zu mehreren Modulen gehört (die Jobs, der Datei-Restore), bleibt, solange eines davon an
ist. Es wird nichts gelöscht, kein Job angehalten und keine API-Route verweigert: Die Module sind
nie eine Zugriffsregel und unabhängig von den Editionen (`lib/features.ts`). Die Seite Module nennt
für jedes ausgeschaltete Modul, was es über alle Mandanten noch enthält (Verbindungen, geschützte
Objekte, archivierende Jobs, Archive mit Mails, Rechner, Freigaben, Jobs, Knoten, VMs und
Container), und führt zu seiner Seite. Die bleibt über ihre Adresse erreichbar und zeigt oben
einen dezenten Hinweis, dass das Modul in der Navigation ausgeblendet ist.

Erster Schritt des Wizards ist die Sprache (Deutsch oder Englisch, vorbelegt aus der
Browsersprache, sofort angewendet): Sie läuft als `language` im Setup-Request mit und wird die
Sprache der eigenen Organisation (`tenants.language`, auch die Namen ihrer Alarmregeln) und der
Testnachricht. Die Installation hat keine eigene Standardsprache in `settings`; ohne `language`
(ältere Clients) bleibt `tenants.language` null und die Fallback-Konstante `defaultLanguage` aus
`@restow/i18n` greift. Der Mail-Transport ist optional (`mail` fehlt im Request, wenn der
Betreiber den Schritt überspringt): `settings.mail_transport` und `mail_config` bleiben null,
`sendTest` ohne Transport lehnt die API mit 422 ab, und jede Stelle, die Mail verschicken würde,
meldet „kein Transport" (`createInstallationNotifier` liefert null: Einladungen zeigen den Link
zum Kopieren, Berichte werden mit dem Fehler `mail_not_configured` begrenzt wiederholt). Die Einrichtungsliste
(„Start" im Menü, `GET /dashboard?widgets=setup`) behandelt die Mail als den einen optionalen Schritt
(`notificationMail`): ohne Transport (Wizard übersprungen oder Konfiguration entfernt) zählt er als „nicht nötig"
(`state: not_needed`, Grund `mail_skipped`), ein eingerichteter Transport wird durch eine erfolgreiche Testmail
erledigt, und der Installations-Owner kann ihn mit `PUT /settings/mail/not-needed` (`settings.mail_not_needed`,
Audit `settings.mail.not_needed`) als „nicht nötig" markieren. Ein nicht nötiger Schritt zählt wie ein erledigter; sind
alle Schritte erledigt oder nicht nötig, verschwindet „Start" aus dem Menü.

- Setup-Token (`apps/api/src/lib/setup-token.ts`): Wer nur die Adresse einer
  frischen Installation kennt, darf sie nicht übernehmen (Cross-Site-POST aus einer
  besuchten Seite, DNS-Rebinding im lokalen Modus, Wettlauf nach dem Eintrag der Domain in
  die Certificate-Transparency-Logs). Startet die api auf einer nicht eingerichteten
  Installation, erzeugt sie ein zufälliges Einmal-Token (20 Zeichen, rund 100 Bit) und
  schreibt es als markierten Block in ihr Log (`docker compose logs api | grep 'SETUP
  TOKEN'`); jeder Neustart erzeugt ein neues. Alternativ setzt der Betreiber
  `RESTOW_SETUP_TOKEN` (mindestens 16 Zeichen, sonst startet die api nicht; wird nie
  geloggt). Der Wizard fragt das Token im ersten Schritt ab (`POST /api/v1/setup/token`,
  204 oder 403 `urn:restow:problem:setup-token-invalid`) und sendet es mit
  `POST /api/v1/setup` erneut als `X-Restow-Setup-Token`; nach dem Setup ist es verworfen.
  Kein Rate-Limit auf Fehlversuche (100 Bit, ein Limiter je IP würde nur den Betreiber
  aussperren lassen). Alle schreibenden Setup-Routen laufen zusätzlich durch den
  Browser-Schutz der Session-Routen (`requireSameOrigin`: Cross-Site 403, Body nicht JSON
  415). Der Demo-Modus hat kein Setup-Token; dort richtet nur der Seed mit seinem
  Seed-Token ein.
- Wiederherstellungsmodus (`apps/api/src/cli/restore-mode.ts`, `apps/api/src/features/restore-mode`,
  docs/STORAGE.md „Restore mode and progress markers“): Nach dem Zurückspielen eines
  Datenbank-Dumps löscht die Installation nichts, bis ein Provider-Owner die Datenbank geprüft
  hat. `restow restore-mode status|on|check|import-keys|off` läuft im api-Image auch ohne
  laufenden Server (`docker compose run --rm --no-deps --entrypoint restow api restore-mode on
  --reason "..."`, vor dem Start von Worker und Scheduler); `off` verlangt die Adresse eines
  aktiven Owners und eine Beschreibung des Geprüften und schreibt wie die Seite unter
  Installation › Wiederherstellungsmodus `installation.restore_mode.ended` in die
  Installationskette. Jede Löschung läuft über den Deletion Guard (`@restow/core`
  storage/deletion-guard.ts), die Speicher-Backends prüfen ihn selbst; Fortschrittsmarker je
  Speicherziel lassen den Worker eine ältere Datenbank selbst erkennen.
- Was eingerichtet wird (erste Frage nach der Sprache, `STEPS_BY_KIND` in
  `apps/web/src/routes/setup/schema.ts`, die erste Frage von `install.sh`): (1) eine neue
  Installation, (2) die Wiederherstellung einer Installation aus einem Datenbank-Dump oder (3) ein
  Worker für eine bestehende Installation auf einem anderen Host. Die Wiederherstellung
  (`apps/api/src/features/setup-restore`, `apps/api/src/routes/setup-restore.ts`,
  `apps/api/src/updater/restore.ts`, docs/DATABASE.md „Restore an installation from a dump“)
  verlangt ebenfalls das Setup-Token, überspringt Betreiberhinweis, Betriebsart, ersten Admin und
  Mail (der Dump bringt seine Benutzer mit) und läuft über den Updater: Worker und Scheduler
  angehalten, Dump in die eigene Datenbank `restow_restore`, `restow restore prepare` (migrieren,
  Wiederherstellungsmodus mit Quelle `setup` als erster Schreibvorgang, Prüfung, dass
  `RESTOW_MASTER_KEY` alle Mandantenschlüssel und die Installationsgeheimnisse öffnet, sonst
  `master_key_mismatch` und nichts geändert, Vergleich der Speicherziele), Bericht, Bestätigung,
  `restow restore activate` (Umbenennen, die frische Datenbank bleibt als
  `restow_before_restore_<Zeit>`), erst dann Worker und Scheduler. Ohne Updater zeigt der
  Assistent die Wiederherstellung von Hand auf diesem Server (`install.sh --restore` nur für einen
  neuen Host). Bleibt eine Aktivierung `needs_attention`, zeigt der letzte Schritt den Grund aus
  dem öffentlichen Setup-Zustand und die Befehle zum Abschließen. `POST /api/v1/setup` antwortet während einer
  Wiederherstellung 409 `restore-in-progress`.
- Suche der Befehlspalette über Mandanten (`apps/api/src/features/search`, `GET
  /api/v1/search/palette`, docs/GLOBAL-SEARCH.md Stufe S1): nur Provider-Admins, eingeschränkt auf
  die Mandanten ihrer Rolle im Provider-Team (`view(LIST)`, `providerMayEnterTenant`). Gesucht
  werden Anzeigename, Adresse, UPN und externe Id geschützter Objekte sowie Host- und Anzeigename von
  Rechnern, mit einer Abfrage je Art auf dem Installations-Pool, beschränkt auf die Ids der Mandanten
  (wie die Kapazitätskarte), höchstens acht Treffer je Art, Namen mit dem Suchwort am Anfang zuerst.
  Ein Treffer wechselt im Browser zu seinem Mandanten und öffnet dort die Seite. Mandanten-Rollen
  suchen weiter im aktiven Mandanten über `/directory/objects`.
- Suche nach Namen in Sicherungen (`features/search/backups.ts`, `GET /api/v1/search/backups` für
  Provider-Admins über ihre Mandanten, `GET /api/v1/search/tenant/backups` im aktiven Mandanten,
  docs/GLOBAL-SEARCH.md Stufe S2): `manifest_versions` (Microsoft 365, IMAP; Mails über den Betreff
  im Namen) und `file_share_catalog`, je Pfad die neueste Version mit dem neuesten aktiven
  Sicherungsstand, der sie enthält. Je Art höchstens 500 Kandidaten (Namen mit dem Suchwort am
  Anfang zuerst), dann höchstens 20 Treffer, Zeitgrenze 5 Sekunden (`statement_timeout`), ab drei
  Zeichen. Trigramm-Index `manifest_versions_name_trgm_idx` (Migration 0119) wie
  `file_share_catalog_name_trgm_idx` (0035). Im Mandanten unter Row Level Security; `tenant_user`
  nur eigene Postfächer und OneDrives (wie `snapshots/access.ts`), Freigaben nur für
  `tenant_admin` und Provider-Admins. Jede Suche mit Treffern als `snapshot.searched`
  (`details.view = "global_search"`) im Audit-Protokoll jedes Mandanten mit Treffern. Noch nicht
  umgewandelte Manifestzeilen von 0.3.4 (`legacy_manifest_objects`) werden nicht durchsucht.
- Worker-Knoten (`apps/api/src/features/cluster`, Installation › Cluster, docs/SIZING.md
  „Several hosts: worker nodes“): Der Inhaber stellt ein Einmal-Beitrittstoken aus (`rsj_…`,
  nur ein Hash gespeichert, einmal gültig, 15 Minuten bis 24 Stunden, optional an die Adresse
  gebunden, widerrufbar, auditiert; gespeichert als HMAC mit einem aus `BETTER_AUTH_SECRET`
  abgeleiteten Schlüssel, den kein Knoten bekommt, sodass eine untergeschobene Zeile kein Token
  trifft); `install.sh --join` löst es über TLS ein
  (`POST /api/v1/cluster-join`, öffentlich, je IP begrenzt) und bekommt eine Allowlist: eigene
  Datenbank-Anmeldungen des Knotens (`restow_node_<id>_app|_inst`, Mitglieder von
  `restow_nodes`, die beim Anmelden per `ALTER ROLE … SET role` zur Mandantenrolle bzw. zur
  Knotenrolle `<Installationsrolle>_node` wechseln; `packages/db/src/node-roles.ts`). Die
  Knotenrolle hat BYPASSRLS und die Tabellenrechte der Installationsrolle ohne die
  better-auth-Tabellen, das Provider-Team und die Beitrittstokens (nur Lesen von
  `cluster_nodes`), ohne CREATE auf der Datenbank und ohne eigene Objekte. Dazu die CA der Datenbank, den
  Hauptschlüssel und die Speichereinstellungen, nie die Owner-Verbindung oder
  `BETTER_AUTH_SECRET`. Entfernen löscht die Anmeldungen. Nur einmal auf dem Haupt-Host:
  Datenbank, api mit Migrationen, Caddy, Updater, Mounter, Journal-SMTP-Empfang, Importe aus dem
  Server-Ordner, Speicher in Docker-Volumes. PostgreSQL wird standardmäßig nicht veröffentlicht;
  `install.sh --allow-worker <IP>` schaltet TLS und eine auf den Worker-Host beschränkte
  `pg_hba.conf` ein. Failover (ein zweiter Server, der bei Ausfall des Haupt-Hosts übernimmt)
  gibt es nicht; es ist ein Entwurf, keine Funktion in Entwicklung. Nach Verlust des Haupt-Hosts
  führt der Weg über die Wiederherstellung der Datenbanksicherung auf einem neuen Host.
- Admin-Wiederherstellung (`apps/api/src/cli`): Ein verlorener Owner wird über
  die Kommandozeile des Servers wiederhergestellt, nie über den Wizard:
  `docker compose exec api restow admin recover --email <owner>` (Liste:
  `restow admin list`). Nur aktive Owner des Provider-Teams; Rückfrage, neues Passwort
  über verdeckte Eingabe (oder `--password-stdin --yes`), dann in einer Transaktion:
  Passwort setzen (Credential-Konto anlegen, wenn nur Passkeys bestanden), TOTP und alle
  Passkeys entfernen, alle Sessions beenden, Audit `account.access_recovered` (Akteur
  `system`, `via: command_line`) in der Installationskette. Danach Anmeldung mit dem neuen
  Passwort und Pflicht zur TOTP-Einrichtung wie nach dem Setup.
  Jedes andere Mitglied setzt ein Inhaber im Browser zurück (Installation › Mitglieder,
  „Zugang zurücksetzen“, `POST /api/v1/provider-team/:userId/reset-access`, mit kürzlicher
  Anmeldung): in einer Transaktion Passwort (Credential-Konto), Passkeys, TOTP und alle
  Sessions entfernen und einen neuen Set-Password-Link ausstellen (ohne Mail-Dienst zum
  Kopieren angezeigt, mit dem Benutzernamen), Audit `provider_team.access_reset`. Nicht für
  den eigenen Zugang und nie für den letzten Owner.
- Eigenes Passwort (`apps/api/src/lib/password-reset.ts`): Unter Konto › Anmeldesicherheit
  ändert jede Person mit Passwort es selbst (better-auth `/change-password`, aktuelles
  Passwort nötig, wahlweise alle anderen Sitzungen beenden; Audit
  `account.password_changed`), sieht ihre Sitzungen und meldet einzelne ab.
  „Passwort vergessen?“ auf der Anmeldeseite: nur mit Benachrichtigungs-Mail und öffentlicher
  URL, nicht in der Demo (`passwordReset` in `GET /api/v1/setup/state`). Die Mail ersetzt
  nur das Passwort, nie den zweiten Faktor: Einen Link (30 Minuten, auf
  `<öffentliche URL>/reset-password`) bekommt nur ein Konto mit Passwort und
  Authenticator-App, höchstens eine Mail je Konto in 5 Minuten, Anfragen je IP begrenzt
  (`/request-password-reset` 5 in 15 Minuten). Die Antwort ist für bekannte und unbekannte
  Adressen gleich, die Mail geht im Hintergrund raus. Das neue Passwort beendet alle
  Sitzungen (Audit `account.password_reset`); die Authenticator-App bleibt. Wer auch sie
  verloren hat, wird von einem Owner zurückgesetzt oder nutzt `restow admin recover`; die
  Anmeldeseite nennt beide Wege.

- Betreiberhinweis (erster Schritt): Vor allem anderen muss der Betreiber den Hinweis zur
  eigenen Verantwortung annehmen (Restow ist Backup- und Archivwerkzeug; Hardware, Speicher,
  Redundanz, Unveränderbarkeit, Schlüsselverwahrung, Netzwerk- und Zugriffssicherheit und
  Restore-Tests liegen beim Betreiber; das Archiv ist für den GoBD-konformen Einsatz
  ausgelegt, die Konformität des Gesamtverfahrens liegt beim Betreiber). Der Text liegt in den
  Übersetzungsdateien (`setup.json`, Schlüssel `disclaimer`), seine Fassung in
  `apps/api/src/lib/disclaimer.ts` (`DISCLAIMER_VERSION`); ein Test fixiert den Wortlaut, eine
  Textänderung erzwingt eine neue Fassung und damit eine erneute Zustimmung. Der Wizard
  zeigt den Hinweis nach dem Setup-Token; die Annahme reist im Body von `POST /api/v1/setup`
  mit (`disclaimer: { version, accepted: true }`) und wird in der Setup-Transaktion
  gespeichert (Fassung, Zeitpunkt und Client-IP in `settings.disclaimer_*`, Audit-Eintrag
  `settings.disclaimer_accepted` in der Installationskette mit dem neuen Admin als Akteur).
  Ohne Annahme antwortet `POST /api/v1/setup` mit 428
  (`urn:restow:problem:disclaimer-required`), bei anderer Fassung mit 409, serverseitig
  erzwungen. Eine eigene, anonyme Route für die Annahme vor dem Setup gibt es nicht.
  `GET /api/v1/setup/state`
  meldet `disclaimer: { version, accepted }` (vor dem Setup immer `accepted: false`, außer
  im Demo-Modus) und `setupToken: { required, source }`. Eine
  Installation, die vor dem Hinweis eingerichtet wurde (oder deren Textfassung sich ändert),
  zeigt ihn einmalig dem Provider-Admin nach der Anmeldung als blockierenden Dialog
  (`POST /api/v1/settings/disclaimer`, gleiche Aufzeichnung mit Person und IP; annehmen dürfen nur
  Owner und Administrator des Provider-Teams, Technician und Read-only sehen den Hinweis, dass
  zuerst einer von beiden annehmen muss, die Route antwortet ihnen mit 403); Jobs,
  Integrationen und übrige Nutzer laufen währenddessen weiter. Der Demo-Modus gilt als
  angenommen (kein Betreiber, Besucher können nicht schreiben).
- Betriebsmodus: `local` (lokal über IP oder localhost, ohne öffentliche Domain) oder
  `public` (öffentlich erreichbar, Domain plus TLS). Daraus abgeleitet: Basis-URL,
  öffentliche URL, Passkey-RP-ID und -Origin, Entra-Redirect-URI, Journal-Hostname
  (`archive.<domain>`).
- Auth-Folge des Modus: WebAuthn/Passkeys binden an eine registrierbare Domain über
  HTTPS. Restow bietet Passkeys erst an, wenn die Domain nachweislich sauber verbunden
  ist: öffentliche URL auf eine registrierbare Domain gesetzt, per HTTPS mit gültigem,
  vertrauenswürdigem Zertifikat erreichbar, und die vom Browser gemeldete Origin stimmt
  mit der konfigurierten RP-Origin überein. Diese Prüfung (`passkey_ready`) läuft im
  Wizard und als laufender Health Check; schlägt sie fehl (IP-Modus, self-signed,
  Origin-Mismatch), bleibt der Passkey-Weg verborgen und es greift ausschließlich der
  Notfall-Passwort-Weg mit TOTP-Pflicht. localhost ist nur eine ausgewiesene Entwicklungs-
  Ausnahme, nicht für den Produktivbetrieb. Der Wizard sagt den Zustand klar an, statt ihn
  zu verschleiern.
- Erster Admin: Provider-Admin wird im Wizard angelegt (Passkey, sonst Notfall-Passwort
  plus TOTP).
- Mail-Dienst für Benachrichtigungen: ein Transport-Interface mit drei Implementierungen,
  unter Installation → Benachrichtigungs-Mail wählbar, mit Anleitung und Testversand vor dem
  Speichern; jeder Fehlschlag kommt als Grund-Code zurück, den die Oberfläche übersetzt:
  - `smtp`: Host, Port, STARTTLS/implizit, Benutzer/Passwort (verschlüsselt in DB, KEK),
    Absenderadresse (nodemailer).
  - `graph`: Microsoft 365, Graph `sendMail` als App (Client Credentials), Absenderpostfach im
    Tenant, Anwendungsberechtigung `Mail.Send`. Entweder eine eigene Single-Tenant-App für
    Benachrichtigungen (Schlüssel oder Zertifikat versiegelt als `mail_graph_app`, auf das
    Absenderpostfach beschränkbar) oder die App der Sicherung. Kein SMTP-Ausgang nötig. Hat
    der Tenant des Absenders der App der Sicherung nicht zugestimmt (AADSTS700016), lautet
    der Grund `graph_backup_app_not_consented`, mit dem Link zur Administratorzustimmung für
    diesen Tenant (docs/MICROSOFT.md, „Benachrichtigungs-Mail").
  - `google`: Google Workspace, Gmail-API als Dienstkonto mit domainweiter Delegierung nur
    für `gmail.send` (Schlüssel versiegelt als `mail_google_key`).
  Der Wizard bietet SMTP und, nur wenn sie schon nutzbar ist, die App der Sicherung; die
  übrigen richtet der Betreiber danach ein. Delegiertes OAuth mit Benutzeranmeldung ist
  bewusst nicht gebaut (docs/MICROSOFT.md, „Benachrichtigungs-Mail").
- Der SMTP-Journal-Empfänger (Archiv) ist davon getrennt: er empfängt nur, versendet nie
  (docs/IMAP.md).

### Produktname (Branding)

Kein Text, keine Vorlage und kein Renderer schreibt den Produktnamen selbst. Übersetzungen
tragen den Platzhalter `{appName}`; er gilt in jedem Text, ohne dass eine Aufrufstelle ihn
übergibt. Die einzige Quelle ist `packages/i18n/src/branding.ts`: Standard `Restow`,
überschrieben durch `RESTOW_PRODUCT_NAME` (Konfiguration der API, bereinigt: keine
Steuerzeichen, höchstens 60 Zeichen).

- Server: `apps/api/src/config.ts` liest die Variable und setzt den Namen einmal für den Prozess
  (`configureProductName`); jede `createI18n()`-Instanz löst `{appName}` damit auf (Benachrichtigungs-
  und Alarmmails, PDF-Berichte, Zustimmungsseite), ebenso die englischen Problemtexte, der
  OpenAPI-Titel, der Aussteller in der Authenticator-App und der Passkey-Name.
- Web: Die öffentliche Setup-Antwort (`GET /api/v1/setup/state`) trägt `productName`; der
  Wurzel-Guard der Oberfläche wendet den Namen an, bevor etwas rendert
  (`apps/web/src/lib/branding.ts`). Bis dahin, und wenn die API nicht antwortet, gilt der Standard.
- Die statische Wartungsseite entsteht beim Bauen des Web-Images und trägt den Namen des Build-Arguments
  `RESTOW_PRODUCT_NAME`; sie folgt einem zur Laufzeit gesetzten Namen nicht.
- Technische Kennungen werden nicht umbenannt: `RESTOW_*`, `restow-agent`, `restow-restore`,
  `X-Restow-*`, `rsk_`, `urn:restow:problem:*`, `restow-license-v*`, Image- und Dateinamen. Ein Test
  (`packages/i18n/src/product-name.test.ts`) lässt das Wort "Restow" in Übersetzungen nur in
  solchen Kennungen und in ausdrücklich gelisteten Hersteller-Texten zu.

## Updates

Restow wird als Docker-Images ausgeliefert: je Release-Tag ein Anwendungs- und ein Web-Image, in
zwei Builds (voll und Community, docs/CI.md "Two build targets"). Der Standardweg bleibt
`docker compose pull && docker compose up -d`; Migrationen laufen automatisch beim Start.
Darauf setzt ein optionaler Komfortweg auf. Beide Teile sind aus, bis der Betreiber sie
einschaltet, und beide halten die Regel "kein Telefonieren nach Hause" ein: Es wird nur die
Release-Liste der gewählten Quelle gelesen, nie etwas über die Installation gesendet.

### Versionsprüfung (Einstellungen, Reiter "Updates")

- Standardmäßig aus. Der Administrator schaltet sie im Reiter ein; dann liest Restow alle sechs
  Stunden (beim Start der API, wenn die letzte Prüfung älter ist, und bei "Jetzt prüfen") die Release-Liste der Quelle und legt das Ergebnis im Cache ab.
  `RESTOW_UPDATE_CHECK_URL` bleibt als Umgebungs-Override bestehen und hat Vorrang: gesetzt
  (https) ist die Prüfung an, die Quelle schreibgeschützt, und ein gespeichertes Token wird
  dorthin nie gesendet. Reihenfolge: Umgebung, Reiter, Standard (aus, öffentliche
  Projekt-Releases, stable).
- Quelle: standardmäßig die öffentlichen GitHub-Releases von `restow-backup/restow`; wahlweise ein
  anderes Repository (GitHub, Forgejo, Gitea; deren Releases-API ist kompatibel). Nur https, keine
  Zugangsdaten in der URL. Für ein privates Repository ein optionales Zugriffs-Token: verschlüsselt
  im bestehenden Secret-Store (installationsweit, Art `update_source_token`, gebunden an den Origin
  der Quelle), nur als `Authorization`-Header an genau diesen Origin, nie zurück an den Client, nie
  im Log oder Audit (dort nur `tokenSet`). Ein Wechsel auf einen anderen Origin löscht das Token,
  statt es mitzunehmen. Umleitungen auf einen anderen Origin werden nicht verfolgt.
- Kanäle: `stable` (ohne Vorabversionen) und `beta` (mit). SemVer-Vergleich inklusive
  Pre-Release-Tags. Entwürfe (drafts) werden ignoriert. Fehler (Rate-Limit mit Zeitpunkt, 401,
  403, 404, Netzwerk, Zeitüberschreitung, keine Release-Liste) werden mit Grund angezeigt; das
  letzte gute Ergebnis bleibt sichtbar. Nach Fehlschlag frühestens nach einer Stunde erneut (bei Rate-Limit erst, wenn es endet).
- Datenmodell: Spalten an der Einzeilen-Tabelle `settings` (`update_check_enabled`,
  `update_source_url`, `update_channel`, `update_check` als jsonb-Cache, `update_notified_version`,
  `update_audit_cursor`); kein neuer Tabellentyp. Der Cache-Schreibzugriff ändert `updated_at`
  nicht.
- Ereignis `update.available`: einmal je neuer Version (Anspruch per `update_notified_version` in
  derselben Transaktion). Es geht als installationsweite Benachrichtigung (ohne Mandant) in die
  Glocke der Provider-Admins und in die Ausgangs-Warteschlange (`report_deliveries`) jeder
  aktivierten Ereignisregel, die es aufführt. Solche Regeln dürfen nur Provider-Admins anlegen
  (Katalogeintrag Gruppe "system"); Mandanten-Admins sehen das Ereignis nicht.
- Integrations-API: `VersionInfo` wurde nur um Felder erweitert (`channel`, `latestTag`,
  `publishedAt`, `checkError`, `maintenance`); `running`, `latest`, `updateAvailable`,
  `releaseUrl`, `updateCheck`, `checkedAt` sind unverändert.

### Der Updater (opt-in)

Ein eigener Prozess im selben Image (`ROLE=updater`, Compose-Profil `updater`, nicht Teil des
Standard-Stacks). Der Code liegt im Paket `apps/api` (`src/updater`), damit das Image nur
ein `case` in der Entrypoint-Rollenauswahl braucht. Warum ein eigener Container: Er bekommt
den Docker-Socket. Der Socket ist root auf dem Host; deshalb gilt:

- Opt-in, ohne ihn zeigt der Reiter die manuellen Schritte (`docs/UPDATING.md`) und keinen
  "Installieren"-Knopf. Die Doku sagt es offen.
- Kein Zugriff auf Anwendungs-Zugangsdaten: kein `env_file`, keine Datenbank-Rechte, kein
  Master-Key. Ein Grenztest verbietet Importe von `db`, `config`, `secrets`, `auth` im Verzeichnis.
- Nur im internen Docker-Netz erreichbar (kein `ports:`). Authentifizierung der API gegenüber dem
  Updater mit einem beim ersten Start erzeugten gemeinsamen Secret in einem Volume
  (`restow-updater-shared`, in der API nur lesend), nie im Repo, nie im Log. Die API gibt die
  Laufzeitversion über `/readyz` nur an den Aufrufer mit diesem Secret heraus.
- Nach außen führt der Edge nur den schreibgeschützten Status durch (`/_maintenance/status`
  auf `/public/status`; Phase, Schritt, Fortschritt, Zeiten, Meldungs-Code, Fehlercode). Keine
  Versionen (weder laufende noch Zielversion, auch nicht in Meldungsparametern); die sehen nur
  angemeldete Nutzer über `/api/v1/maintenance`.
- Eigenes, per Digest festgehaltenes Image: Der Updater ist das Anwendungs-Image mit
  `ROLE=updater` (kein eigenes Updater-Image) und läuft mit `RESTOW_UPDATER_IMAGE`, nie mit dem
  `RESTOW_IMAGE`, das jedes Update umschreibt. Ist `RESTOW_UPDATER_IMAGE` leer, startet der
  Release-Stack ihn aus `RESTOW_IMAGE` (`${RESTOW_UPDATER_IMAGE:-${RESTOW_IMAGE}}`), und beim
  ersten Start schreibt er das laufende Image per Digest in `RESTOW_UPDATER_IMAGE`
  (`self-update.ts`, `pinOwnImage`); das ändert nichts an dem, was läuft. Gelingt das nicht,
  blockiert er, solange die Compose-Datei sein Image aus `RESTOW_IMAGE`/`RESTOW_WEB_IMAGE`
  nimmt (Probe mit Platzhalterwerten, Blocker `updater_image_unpinned`).
- Selbstaktualisierung, signaturgesteuert: Nach einem erfolgreichen Update im Modus `image`,
  dessen Images die cosign-Prüfung der Release-Identität dieses Tags bestanden haben, setzt der
  Updater `RESTOW_UPDATER_IMAGE` auf das geprüfte App-Image per Digest (nie per Tag) und lässt
  einen kurzlebigen Hilfscontainer `docker compose --profile updater up -d --no-deps updater`
  ausführen (ein Container kann sich nicht selbst neu erzeugen); der neue Updater bestätigt
  beim Start (Status `selfUpdate` in `status.json`). Nie im Modus `source`, nie ohne
  Signaturprüfung, abschaltbar mit `RESTOW_UPDATER_SELF_UPDATE=false`. Ein Fehlschlag macht das
  App-Update nicht rückgängig; der Reiter zeigt den Befehl zum Nachholen. Über das Image des
  Containers mit dem Socket entscheidet damit die Signatur des Release-Workflows, nicht mehr
  ein Mensch. Der Mounter folgt unter genau denselben Regeln (`mounterUpdateDecision`): Ist er
  in Gebrauch (Container vorhanden oder `RESTOW_MOUNTER_IMAGE` gesetzt), setzt der Updater vor
  dem eigenen Wechsel `RESTOW_MOUNTER_IMAGE` auf dasselbe geprüfte Image und lässt einen
  Hilfscontainer `docker compose --profile mounts up -d --no-deps mounter` ausführen. Solange
  der Mounter eine Freigabe ändert (`busy` in seinem `/healthz`), wartet er bis zu zehn
  Minuten; das Ergebnis steht in `selfUpdate.mounter`, ein Fehlschlag lässt das App-Update nie scheitern.
- Docker-Befehle: Der Updater führt `docker` und `docker compose` aus. Das Image enthält
  kein Docker-CLI; der Updater startet dafür kurzlebige Hilfscontainer aus `docker:27-cli`,
  per Digest gepinnt, über den Socket (oder nutzt ein vorhandenes `docker`-Binary). Das Projektverzeichnis ist unter
  `/project` eingehängt; den Host-Pfad liest der Updater aus diesem Mount und bindet ihn in den
  Hilfscontainern unter demselben Pfad wie auf dem Host ein, damit relative Pfade der
  Compose-Datei stimmen. Mit `RESTOW_PROJECT_DIR` wird es direkt unter dem Host-Pfad
  eingehängt.

Modi, automatisch aus der Quelle gewählt und im Reiter angezeigt:

- `image` (öffentliche Projekt-Releases): Der Digest des App-Images muss in den Release Notes
  stehen (Zeile `restow: sha256:...`), sonst wird nicht installiert; das Web-Image wechselt nur
  mit eigenem Digest. Vor dem Ziehen prüft cosign (v3.1.3, Image per Digest gepinnt, in einem
  abgeschotteten Container) je Image die keyless-Signatur per Digest: Zertifikatsidentität exakt
  `https://github.com/restow-backup/restow/.github/workflows/release.yml@refs/tags/v<version>`,
  Aussteller `https://token.actions.githubusercontent.com`. Danach den Tag ziehen, Digest
  vergleichen, `RESTOW_IMAGE`/`RESTOW_WEB_IMAGE` in `.env` setzen, Dienste neu erzeugen.
  `RESTOW_UPDATER_VERIFY_SIGNATURES=false` (nur per Compose-Override) lässt für Testinstallationen
  die Signatur weg, nie den Digest.
- `source` (eigenes Repository, z. B. privates Forgejo): standardmäßig aus. Nur wenn der Betreiber
  das Repository (oder den Host) in `RESTOW_UPDATER_SOURCE_HOSTS` einträgt; der Updater prüft das
  selbst, nicht die API. Tag-Archiv mit dem gespeicherten Token laden (HTTP-Header, nie in URL,
  Argumenten oder Log; das Token holt der Updater erst im Moment des Abrufs von der API und behält
  es nur im Speicher), lokal mit `docker build` bauen, dann derselbe Neustart. Nichts davon ist
  signiert; das Vertrauen liegt allein in der Freigabe durch den Betreiber.

Quelle, Token und das Ankündigen eines Updates verlangen neben der Owner-Rolle eine Anmeldung aus
den letzten zehn Minuten (Passkey, Passwort mit TOTP oder OIDC; `lib/recent-sign-in.ts`, Problem
`recent-sign-in-required`, im Web ein "Bestätigen Sie, dass Sie es sind"-Dialog). Die
Update-Prüfung verbindet sich nur mit öffentlichen Adressen (Adressrichtlinie aus `@restow/core`
im DNS-Lookup des Sockets, Body gestreamt mit 8-MiB-Grenze); private Netze nur für den
Umgebungs-Override oder einen in `RESTOW_UPDATER_SOURCE_HOSTS` genannten Host.

Ablauf (Schritte `prepare`, `fetch`, `backup`, `stop`, `start`, `health`, `finish`):
Vorprüfung, Ziehen/Bauen (noch nichts gestoppt), `pg_dump -Fc` in das Updater-Volume (die
letzten drei bleiben), Worker und Scheduler stoppen (pg-boss-Aufträge laufen danach weiter),
API neu erzeugen (Migrationen), `/readyz` samt neuer Version abwarten (siehe Gesundheit), dann Worker und Scheduler,
zuletzt der Edge. Fehlerregeln, ohne zu raten:

- Fehler vor dem Stoppen: `unchanged`, die alte Version lief nie aus.
- Fehler, bevor Migrationen liefen: Der Updater hält die neue API zuerst an und vergleicht die
  Zahl der Einträge in `drizzle.__drizzle_migrations` mit dem Stand vor dem Update. Ist sie gleich:
  Rollback auf die vorherigen Images und `.env` (byte-genau wiederhergestellt), Ergebnis
  `rolled_back`. Stürzt die neue API dauernd ab (Neustartschleife), bricht der Gesundheitstest früh ab.
- Fehler, nachdem Migrationen liefen (oder Zustand unklar): api, worker, scheduler bleiben
  gestoppt, der Dump bleibt, Ergebnis `needs_attention`; der Reiter zeigt den Wiederherstellungsweg.
  Migrationen sind nicht umkehrbar, ein altes Image auf migrierten Daten wäre geraten.

Zustand: `status.json` im Updater-Volume (atomar geschrieben), damit er den Neustart der API
überlebt; er verschwindet nie (eine beschädigte Datei wird beiseitegelegt, nicht verworfen). Ein
Updater-Neustart mitten im Lauf endet als `interrupted` (`unchanged`, wenn noch nichts gestoppt war,
sonst `needs_attention`), und der Updater startet danach nichts von selbst. Der
Updater kann nicht selbst in die Datenbank schreiben; er führt ein Journal (`update.started`,
`update.succeeded`, `update.failed`), das die API (auch nach ihrem eigenen Neustart) genau einmal in
die installationsweite Audit-Kette übernimmt (Cursor `update_audit_cursor`). `update.check`,
`update.scheduled`, `update.cancelled`, `update.acknowledged` und Einstellungsänderungen schreibt
die API selbst. Die Ausgänge landen zusätzlich in der Glocke der Provider-Admins.

### Wartungsansage und Wartungsseite

- Der Administrator (Provider-Team-Rolle Owner) wählt Version und Vorlaufzeit (0, 1, 5, 15, 30,
  60 Minuten) und bestätigt. `GET /api/v1/maintenance` liefert allen angemeldeten Nutzern den
  Zustand (Phase, Countdown, Schritt, Fortschritt); die Oberfläche zeigt ein dauerhaftes Banner mit
  Countdown und einen Toast, zum Start ein Vollbild-Modal mit den Schritten. Abbruch ist bis zum
  Start möglich.
- Ist die API nicht erreichbar, während eine Wartung angekündigt ist oder läuft, gilt das als "Wartung
  läuft", nicht als Fehler: die Oberfläche fragt weiter (API und `/_maintenance/status`) und lädt neu,
  sobald die neue Version antwortet.
- Der Edge (Caddy) liefert bei 502/503/504 für Seitenaufrufe eine statische Wartungsseite (Deutsch
  oder Englisch nach `Accept-Language`, hell/dunkel, Produktname aus dem Branding (Build-Argument), zur
  Bauzeit erzeugt, ohne Inline-Skript wegen der CSP) mit Status 503, für `/api/*` ein `problem+json` 503.
  Seitenaufrufe fragen dafür vorab `GET /healthz` der API (`forward_auth`); ist sie nicht da, erscheint
  die Wartungsseite statt einer Oberfläche, die nicht laden kann. Die Seite lädt sich neu, sobald
  `/readyz` 200 meldet oder, bei 503, die Datenbank-Prüfung besteht: eine API, die nur noch auf
  Worker oder Scheduler wartet, liefert die Oberfläche bereits aus.

### Demo, Rechte

Demo: kein Updater, keine Prüfung, "Installieren" gesperrt; der Reiter zeigt nur die
Versionsinformationen. Rechte: der Reiter ist für Provider-Admins; Lesen für jede Teamrolle, alles, was etwas
ändert (Einstellungen, Prüfung auslösen, Wartung ankündigen, abbrechen, Ergebnis bestätigen), nur
`owner`.

## Netzlaufwerke und Freigaben: der Mounter

Ein weiterer eigener Prozess im selben Image (`ROLE=mounter`, Compose-Profil `mounts`, Code in
`apps/api/src/mounter`), unabhängig vom Updater; Betriebsdoku in `docs/MOUNTS.md`. Er bindet
NFS-Freigaben als Docker-Volumes des `local`-Treibers in `api` und `worker` unter
`/mnt/restow/<name>` ein, damit ein Speicherziel der Art "Verzeichnis" dorthin zeigen kann.

- Quelle der Wahrheit ist die Compose-Override-Datei des Projekts: die Liste `x-restow-mounts`,
  je Freigabe ein Volume `restow-nfs-<name>-<hash8>` (Hash über die Einstellungen, geänderte
  Einstellungen ergeben ein neues Volume) und die `volumes:`-Einträge von `api` und `worker`.
  Bearbeitet über die Document-API des `yaml`-Pakets, sodass Inhalte und Kommentare des
  Betreibers erhalten bleiben (`override.ts`).
- Ablauf einer Änderung (`engine.ts`): prüfen, Freigabe testen (temporäres Volume mit
  `soft,timeo=50,retrans=1`, kurzlebiger Container schreibt und löscht eine Datei), Override
  schreiben und `docker compose config -q`, `up -d --no-deps --no-build --pull never api worker`,
  auf Gesundheit warten, nicht mehr benutzte Volumes entfernen. Jeder Fehler nach dem Schreiben
  stellt die vorige Override-Datei wieder her (und erstellt die Dienste erneut).
- Dieselben Grenzen wie beim Updater: Docker-Socket, daher opt-in, nur internes Netz (Port
  8091), gemeinsames Secret im Volume `restow-mounter-shared` (in der API nur lesend), keine
  Anwendungs-Zugangsdaten, eigenes per Digest festgehaltenes Image (`RESTOW_MOUNTER_IMAGE`).
  Er nutzt die Bausteine des Updaters (Secret, Engine-API-Client, Runner, Redaktion, Logger),
  ein eigener Grenztest lässt nur diese und die eigenen Dateien zu.
- Die API (`features/mounts`) leitet weiter: Lesen für Provider-Admins mit allen Mandanten,
  Hinzufügen, Entfernen und Testen nur `owner`, Hinzufügen und Entfernen mit frischer Anmeldung;
  alles im Installations-Audit-Log. Sie lehnt Änderungen ab, solange Jobs oder Endpoint-Läufe
  laufen, und das Entfernen einer Freigabe, die ein Speicherziel oder der Standardspeicher nutzt.
- Nur NFS. Das Protokollfeld (`protocol`) lässt Platz für ein weiteres Protokoll (SMB) über
  denselben Container.
- Freigaben-Backup (SMB und NFS als Quelle, Design in `docs/FILESHARES.md`): eine zweite
  Operationsfamilie desselben Mounters, der "Runner". Je Lauf ein temporäres Volume (Zugangsdaten
  nur in dessen Optionen) und ein kurzlebiger Container mit `restow-share` (Go, `agent/`), ohne
  Override-Datei und ohne Neustart von `api` oder `worker`; restic schreibt über
  `/internal/file-shares/restic/*` der API (nur internes Netz `runners`) in ein Repository je
  Freigabe unter `file-shares/<id>/`. Speicherziele bleiben NFS-only.
- Einschalten: `install.sh` startet das Profil `mounts` für neue Installationen standardmäßig
  (`--no-mounter`/`--without-mounter` lässt es aus; bei einem erneuten Lauf bleibt die Wahl der
  Installation). Bestehende Installationen: **Netzlaufwerke einschalten** in der Oberfläche
  (Inhaber, frische Anmeldung, `POST /api/v1/mounts/enable`), die API leitet an den Updater
  weiter (`POST /v1/mounter/enable`, `updater/mounter-enable.ts`), der die Compose-Datei prüft,
  `RESTOW_MOUNTER_IMAGE` nur mit seinem eigenen signaturgeprüften Image schreibt und mit seinem
  Hilfscontainer `docker compose --profile mounts up -d --no-deps --no-build --pull missing
  mounter` ausführt; ohne Updater zeigt die Seite den Befehl. Ausschalten bleibt ein Befehl.
- Freigaben in den Übersichten (`features/file-shares/protection.ts`, eine Regel für alle):
  Status, Startseite, Wiederherstellbarkeit (eine Zeile je Freigabe), Warnungen (Zielart
  `share`), Verlauf (dritte Quelle `file_share_runs` in der Keyset-Union), Statistik
  (`stats/share-facts.ts`, `share-timeline.ts`) und Provider-Ansicht.

## Erweiterungsschnittstelle und `ee/`

Entscheidung vom 01.10.2026 (Plan D8): Der Kern steht unter Apache-2.0 und weiß nichts von
Lizenzen. Schlüsselprüfung, Editionen, Capabilities, die Lizenz-API und
die Lizenzoberfläche liegen ausschließlich unter `ee/`; der Kern bietet nur
Erweiterungspunkte an und rendert, was ihm eine Erweiterung gibt. Abhängigkeiten laufen in
eine Richtung: `ee/` importiert den Kern, der Kern importiert `ee/` nur in genau einem
Loader je App (`apps/api/src/ee.ts`, `apps/worker/src/ee.ts`, `apps/web/src/features/ee.ts`;
`scripts/ci/check-ee-boundary.mjs`). Ohne `ee/` (Community-Build, docs/CI.md) ersetzt der
Build diese drei Loader durch leere Module; der Kern läuft dann mit genau seinen eigenen
Funktionen.

API (`apps/api/src/extensions.ts`, `ApiExtension`):

- `sessionRoutes[]`: Routengruppen unter `/api/v1<path>`, jede mit optionalem `guard`
  (Middleware vor der Gruppe). `ee/` setzt dort seinen Lizenzwächter ein
  (`ee/api/src/license/gate.ts`, `capabilityGuard`): ohne Capability antwortet die Gruppe
  404 wie ein unbekannter Pfad.
- `featureGate`: entscheidet die Kernfunktionen, die es nur mit einer Erweiterung gibt
  (`apps/api/src/lib/features.ts`, `GATED_FEATURES`): `tenants.additional` (ein weiterer
  Mandant, wenn schon einer existiert), `apiKeys.provider` (Provider-Keys und die
  mandantenübergreifenden Operationen der Integrations-API), `stats.allTenants`
  (Statistik über alle Mandanten: `GET /api/v1/stats?scope=provider` für Provider-Admins,
  deren Rolle im Provider-Team alle Mandanten umfasst, sonst 403 "Every tenant required"; im
  Web die eigene Seite `/statistics/all` im Abschnitt Installation, während Übersicht ›
  Statistik immer nur den aktiven Mandanten zeigt), `dashboard.allTenants` (Provider-Ansicht des Dashboards),
  `reports.timed` (zeitgesteuerte Berichte), `providerTeam.tenantScope` (Mitglieder des
  Provider-Teams auf ausgewählte Mandanten beschränken; ohne sie hat jedes Mitglied alle
  Mandanten, eine schon gespeicherte Beschränkung bleibt bestehen und wirkt weiter). Ohne
  registrierte Schranke ist jede davon aus;
  der Kern antwortet dann 403 `urn:restow:problem:feature-unavailable`. Eine Schranke kann
  ihr eigenes Problem liefern (`unavailable`): `ee/` antwortet wie bisher 403
  `urn:restow:problem:edition-required` mit `requiredEdition`, `edition`, `capability`.
  Der Kern zählt keine Mandanten; er prüft nur, ob die Installation schon einen hat.
- `sessionFields[]`: Felder, die `GET /api/v1/me` unter `extensions.<key>` ausliefert, ohne
  sie zu lesen (`ee/` liefert `edition`). Daneben nennt `/me` die eingeschalteten
  Kernfunktionen (`features`).
- `providerRouteRules`: Regeln des Provider-Teams (`lib/provider-access.ts`) für die eigenen
  Routen einer Erweiterung; die Kerntabelle kennt nur Kernrouten.
- Weiterhin: `authRouteGuards`, `signInProviders`, `integrationRoutes`, `services`
  (Hintergrunddienste wie der Journal-Empfänger), `hooks` (`reportSummary`,
  `providerDashboard`).

Web (`apps/web/src/lib/extensions.tsx`, `WebExtension`): Seiten (`routes`), Menüeinträge
(`navItems`) mit optionalem `lock` (`apps/web/src/lib/navigation.ts`, `NavLock`:
`isLocked`, Ziel, Hinweistext), Sperren für Menüeinträge des Kerns per ID (`navLocks`) und
Abschnitte der Installationsseite (`installationSections`, `/installation/<abschnitt>`, mit
optionalem `lock` und `legacySettingsSection` für die alte Adresse unter `/settings`) und
Slots (`shell.sidebarFooter`, `tenants.creationLocked`, `team.tenantScopeLocked`,
`archive.sections`, `dashboard.provider`). Die Seitenleiste zeigt einen gesperrten Eintrag
ausgegraut mit Schloss und schickt ihn nach Installation → Lizenz (`/installation/license`,
dorthin führt auch der Eintrag Installation › Lizenz der vollen Images); ein gesperrter
Abschnitt der Installationsseite (Journal-Empfang ab Business, Provider-API im Service
Provider) steht ausgegraut in der Unternavigation und führt ebenfalls dorthin. Ob etwas
gesperrt ist, entscheidet allein die Erweiterung (aus `features` und `extensions` von `/me`).
Der Kern kennt keine Edition: ohne Erweiterung gibt es keine Sperre und keine Lizenzoberfläche.

Installation → Über (Abschnitt `about`, C18) zeigt im Kern nur Produktname, Version, Commit,
die Kernlizenz Apache-2.0 mit Link auf den englischen Lizenztext, einen Link auf den
Quelltext beim Tag der laufenden Version (Entwicklungsbuild: Repository-Wurzel) und die
Drittlizenzen (lokal `/licenses/THIRD_PARTY_NOTICES.txt` aus dem Web-Image und auf GitHub
beim Tag). Im Vollbuild bringt `ee/web` Edition, Lizenznehmer, Schlüssel-ID, den
Link auf die Restow-Lizenzbedingungen (Sprache der Oberfläche) sowie Einspielen und
Entfernen des Schlüssels als eigenen Abschnitt Lizenz mit. Erklärungen von Lizenzrechten stehen nirgends in der
Oberfläche.

Worker (`apps/worker/src/extensions.ts`): `retentionTasks`, `handlers`; jede Aufgabe prüft
selbst, ob sie laufen darf (Archiv-Löschlauf: `ee/licensing`, Capability
`archive.retentionEnforcement`). `features` ist die Schranke der Kernarbeit, die nur mit einer
Erweiterung läuft (`archive.mailboxCapture`: der Archiv-Erfassungsdienst,
`apps/worker/src/archive-capture`; `archive.smtpCapture`); ohne Schranke ist sie aus.

`ee/licensing` ist der gemeinsame Teil von `ee/api` und `ee/worker`: Editionen,
Capability-Tabelle, Offline-Prüfung Ed25519-signierter Schlüssel gegen den eingebetteten
Prüfschlüssel (`RESTOW_LICENSE_PUBLIC_KEY` gilt nur in einem Build ohne eingebetteten
Schlüssel, nie in einem Release-Image), die installierte Lizenz aus
der Tabelle `license`. Signieren kann dieses Repository nicht: das Ausstellungswerkzeug
liegt im privaten Repo restow-license; Tests signieren mit einem Wegwerfschlüssel
(`ee/licensing/testing/test-signer.mjs`, nie Teil eines Builds). Ohne Schlüssel gilt immer
Community; keine Variable und kein Modus schaltet eine Edition frei, auch die öffentliche Demo
läuft mit einem eigenen Schlüssel (deploy/demo/README.md, "Edition"). Die Tabellen `license` und das Enum `edition` bleiben im gemeinsamen
Schema (eine Migrationsreihe für beide Builds, ein Schlüsselwechsel braucht nie eine
Migration); gelesen und geschrieben werden sie nur von `ee/`.

`/api/v1/status` und `/me` nennen neben der Version den Commit des Builds (`version.commit`,
aus `RESTOW_REVISION`); daraus baut die Oberfläche den Info-Kasten der Einstellungen.

## Sicherheit

- Passkey-first für Betreiber, aber nur bei verifiziert sauber verbundener Domain (HTTPS,
  gültiges Zertifikat, passende Origin; `passkey_ready`); sonst Notfall-Passwort mit TOTP.
  Entra-SSO für Endnutzer.
- Secrets (Client-Secrets, IMAP-Passwörter, OAuth-Refresh-Tokens) in Postgres nur mit
  KEK-Verschlüsselung; nie in Logs; Log-Redaktion zentral.
- Journal-SMTP: TLS, Allowlist, Token-Adressen, Limits.
- Rate-Limits auf Login, Restore-Anfragen, API-Keys.
- Request-Bodys begrenzt (`apps/api/src/middleware/body-limit.ts`): 1 MiB je
  Request, Ausnahmen nur mit Begründung in der Regel-Liste (16 MiB für Restore-/Export-
  Auswahl, IMAP-Kontolisten und CSV, Directory-Regeln, Import-Anfrage, Laufbericht des
  Agents; 4 MiB Endpoint-Downloadauswahl; keine Grenze auf dem restic-Datenpfad und beim
  Import-Segment, die selbst begrenzen). Ein deklariertes Content-Length darüber wird ohne
  Lesen abgelehnt, Chunked-Bodys werden beim Lesen gezählt, nie in der Middleware
  gepuffert; Antwort 413 `urn:restow:problem:payload-too-large`. Caddy setzt
  `request_body max_size` als äußere Grenze (1 MiB für Anmeldung, Setup, Set-Password-Links
  und Agent-Enrollment, 33 MiB für den Rest von `/api`, 16 MiB für `/agent/v1`).
  Fehlerhafte Enrollment-Bodys zählen im Enrollment-Limiter wie falsche Tokens.
- Öffentliche schreibende Routen ohne Session (Setup, Set-Password-Links,
  Agent-Enrollment) laufen durch denselben Browser-Schutz wie die Session-Routen
  (Cross-Site 403, Body nicht JSON 415); `apps/api/src/middleware/public-routes.test.ts`
  hält die Liste vollständig. better-auth (`/api/auth/*`) prüft Origin und Fetch Metadata
  selbst, die übrigen Agent-Routen verlangen das Agent-Secret.
- Client-IP (`apps/api/src/lib/forwarded.ts`): der rechteste
  `X-Forwarded-For`-Hop, der kein vertrauenswürdiger Proxy ist
  (`RESTOW_EDGE_TRUSTED_PROXIES`, gleiche Liste und gleicher Default wie im Caddyfile),
  nie der linke, vom Client schreibbare Eintrag. better-auth bekommt dieselbe Liste. Im
  Demo-Modus wird keine IP gespeichert.
- Hinter einem Reverse-Proxy (Installer `--behind-proxy`, ab 0.2.0): Der Proxy hält Namen und
  Zertifikat und leitet standardmäßig verschlüsselt an die Edge weiter (`https://<Host>:443`).
  `RESTOW_EDGE_TLS` im Caddyfile wählt die Herkunft des Zertifikats: nicht gesetzt oder `acme`
  ist das bisherige Verhalten (automatisches HTTPS, Let's Encrypt für öffentliche Namen),
  `internal` lässt die Edge für `RESTOW_APP_DOMAIN` ein Zertifikat von Caddys eigener CA
  ausstellen (`tls internal` im Site-Block, `default_sni` für Proxys ohne SNI, die Auswahl über
  die Snippets `restow_tls_*` und `restow_sni_*`; ein anderer Wert stoppt Caddy beim Start).
  Das Root-Zertifikat liegt im Volume `caddy-data` unter
  `/data/caddy/pki/authorities/local/root.crt`; der Installer kopiert es nach
  `<Verzeichnis>/edge-root-ca.crt`, damit der Proxy die Edge prüfen kann. Die unverschlüsselte
  Ausnahme (`--proxy-hop http`) setzt `RESTOW_APP_DOMAIN=http://<Name>`. Der von der Edge nicht
  gebrauchte Host-Port (80 bzw. 443) wird über `RESTOW_HTTP_PORT` / `RESTOW_HTTPS_PORT=127.0.0.1:`
  nur auf dem Loopback und auf einem von Docker gewählten Port veröffentlicht. HSTS bleibt aus
  (Sache des Proxys).
- Content Security Policy strikt, keine Inline-Scripts, keine externen CDNs (Fonts lokal).
- Dependencies: pnpm audit in CI, Dependabot, Lockfile committed, Lizenzprüfung gegen eine Allowlist (`scripts/ci/license-policy.json`).
- Threat-Model-Dokument vor Phase 4.
