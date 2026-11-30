# Datenbanken (Entwurf für 0.6.0)

Stand: Stufen D1 bis D4 umgesetzt, von D5 der Teil SQLite (Abschnitt 16), der Umzug von SQL Server,
D6 und D7 offen. Ziel ist Restow 0.6.0 für den Modus
Sicherung, 0.6.x für Point-in-Time, 0.7.0 für die warme Kopie. Entscheidungen von Lucas Flores
(November 2026):

- **E1** Version 0.6.0, nicht 0.5.x.
- **E2** Eigenes Modul "Datenbanken": standardmäßig aus, im Menü nur, wenn eingeschaltet.
- **E3** Die native SQL-Server-Sicherung (0.5.0, docs/AGENT.md "SQL Server", docs/BAREMETAL-WINDOWS.md
  5.1) zieht in dieses Modul um; die Rechnerseite behält einen Verweis.
- **E4** Zuschnitt: Eine Datenbank wird **ohne** Sicherung des ganzen Servers geschützt. Der
  Administrator gibt eine Adresse und einen Benutzer (Backup-Benutzer oder Admin) ein, fertig.
  Engines: PostgreSQL, MySQL und MariaDB, Microsoft SQL Server, SQLite. Restow erkennt die
  Engine selbst, sichert im Zeitplan (auch stündlich), prüft und zeigt Healthchecks mit Verlauf.
  MongoDB kommt später.
- **E5** Die Prüfung läuft im Prüfdienst von Restow (`db-lab`, Abschnitt 6.1), schon in 0.6.0.
  Der Backup-Benutzer braucht dafür keine weiteren Rechte. Auf der Instanz des Kunden prüft
  Restow nur, wenn der Administrator das je Verbindung wählt oder der Prüfdienst nicht
  eingerichtet ist und der Benutzer die Rechte hat (wie bei SQL Server).
- **E6** Die Verbindung baut wahlweise ein Agent im Kundennetz oder der Restow-Server selbst auf.
  Zugangsdaten liegen dafür verschlüsselt im Geheimnisspeicher des Servers (wie IMAP-Kennwörter),
  **nicht** mehr nur lokal auf dem Rechner. Die Anmeldung über den Socket ohne Kennwort bleibt
  für einen Agenten auf dem Datenbankrechner.
- **E7** PostgreSQL und MySQL auf Windows-Rechnern kommen nach 0.6.0 (SQL Server läuft dort
  schon).
- **E8** Drei Modi je Verbindung: **Sicherung** (0.6.0), **Point-in-Time** (0.6.x), **warme
  Kopie** (0.7.0). Eine laufend replizierte Bereitschaftsinstanz (Streaming-Standby) baut Restow
  nicht; sie ist ein Betriebsfall des Kunden mit eigenem Failover (Abschnitt 7.3).
- **E9** Preis je geschützte Datenbank und Monat (wie Postfächer je Postfach), Abschnitt 9.
- **E10** Alle Modi in allen Editionen, ohne Edition-Sperre.

Markierungen wie in docs/BAREMETAL-WINDOWS.md: **[CI]** = in der CI zu belegen, bevor es
irgendwo behauptet wird; **[HW]** = auf echter Hardware zu belegen; ohne Markierung = Entwurf.

## 1. Grundsatz: Dump für die Datenbank, Snapshot für die Maschine

Restow sichert eine Datenbank auf zwei Wegen, die sich ergänzen und nicht ersetzen:

| | Datenbank-Modul (Dump bzw. Basissicherung mit Log) | Dateisystem-Snapshot (LVM, btrfs, VSS) |
|---|---|---|
| Konsistenz | transaktionskonsistent je Datenbank (Dump) bzw. je Cluster zu jedem Zeitpunkt (Point-in-Time) | absturzkonsistent, nur wenn Daten, WAL bzw. Redo-Log und alle Tablespaces im **selben** atomaren Snapshot liegen |
| Einzelne Datenbank zurück | ja, auch unter neuem Namen | nein, nur der ganze Cluster bzw. die ganze Instanz |
| Andere Hauptversion beim Restore | ja (Dump) | nein |
| Prüfbar | ja: Restore-Probe in eine Wegwerf-Datenbank | nur durch Start der ganzen Instanz |
| Zweck | eine Datenbank wiederherstellen | die ganze Maschine wiederherstellen (Bare Metal) |

Daraus folgt:

- Ist eine Datenbank im Modul geschützt und läuft auf einem Rechner mit Restow-Agent, schließt
  die **Dateisicherung** dieses Rechners ihren Datenordner aus (doppelt und ohne Wert, wie bei
  SQL Server, docs/BAREMETAL-WINDOWS.md 3.8). Das **Bare-Metal-Image** enthält ihn weiter, damit
  die Maschine als Ganzes startet.
- Restow behauptet nirgends, dass ein Snapshot eine Datenbank sichert; die Oberfläche nennt nur
  das Modul eine Datenbanksicherung. Ein LVM-Snapshot gilt je logischem Volume: Liegen Daten und
  WAL auf verschiedenen Volumes, ist die Kopie nicht einmal absturzkonsistent.
- Ein Dump über mehrere Datenbanken ist **kein** gemeinsamer Zeitpunkt: jede Datenbank hat ihren
  eigenen konsistenten Stand. Einen gemeinsamen Zeitpunkt für alle Datenbanken eines Clusters
  gibt es nur im Modus Point-in-Time.

## 2. Das Modul "Datenbanken"

### 2.1 Modul und Menü

- Neue Modul-ID `databases` in `MODULE_IDS` (apps/web `lib/modules.ts` und apps/api
  `lib/modules.ts`, gleiche Liste). Bezeichnung "Datenbanken" (en: "Databases").
- `settings.modules` speichert die **ausgeschalteten** Module (Migration 0094); ein neues Modul
  wäre in jeder bestehenden Installation sofort an. Die Migration schreibt `databases` darum in
  die Liste der ausgeschalteten Module, **außer** irgendein Job der Installation hat die native
  SQL-Server-Sicherung an: Dann bleibt das Modul an, damit nichts verschwindet, was schon genutzt
  wird.
- Der Einrichtungsassistent fragt das Modul mit den anderen ab, Vorgabe aus. Installation ›
  Module schaltet es später.
- Wie jedes Modul blendet es nur aus (Menü, Karten der Übersicht, "Neu anlegen", Befehlspalette);
  die Seiten bleiben über ihre Adresse erreichbar und sagen, dass das Modul ausgeblendet ist.
- Keine Edition-Sperre (E10): Sicherung, Point-in-Time und warme Kopie gibt es in allen
  Editionen.

### 2.2 Begriffe

- **Verbindung:** eine Adresse (Instanz) mit Anmeldung, Ausführer, Modus und Zeitplan. Eine
  Verbindung schützt alle Datenbanken der Instanz oder eine Auswahl.
- **Datenbank:** eine Datenbank bzw. ein Schema einer Verbindung, mit eigener Geschichte
  (Identität 3.3), eigenen Sicherungen, Prüfungen und Bewertung.
- **Ausführer:** wer die Verbindung aufbaut und die Programme startet: ein Agent (Abschnitt 4.1)
  oder der Restow-Server (4.2).

### 2.3 Seiten

- **Datenbanken** (`/databases`, Menüpunkt im Bereich Schutz): Liste aller Datenbanken des
  Mandanten. Spalten: Engine, Datenbank, Verbindung, Modus, Größe, letzte Sicherung, letzte
  Prüfung, Erreichbarkeit (Punkt mit Verlauf der letzten 24 Stunden), Bewertung. Filter nach
  Engine, Verbindung, Modus und Bewertung; die Sortierung beginnt mit Rot, dann Nicht erreichbar,
  Überfällig, Ungeprüft.
- **Datenbank hinzufügen** (Dialog, Abschnitt 3): ein Feld für die Adresse, eines für den
  Benutzer, eines für das Kennwort, dazu der Ausführer. "Verbindung prüfen" zeigt Engine,
  Version, gefundene Datenbanken und **was dieser Benutzer erlaubt** (Rechte-Matrix 3.2), bevor
  gespeichert wird. Danach Modus und Zeitplan (Vorgabe: Sicherung, stündlich, Aufbewahrung wie die
  Vorgabe des Mandanten).
- **Verbindung** (`/databases/connections/:id`): Ausführer, Anmeldung (geht, fehlt, mit
  Anleitung), TLS-Fingerabdruck, Modus, Zeitplan, Auswahl der Datenbanken, Healthcheck-Verlauf der
  Instanz (Abschnitt 8).
- **Datenbank** (`/databases/:id`): Sicherungen (Zeitpunkt, Größe, SHA-256, Snapshot),
  Prüfberichte mit Beleg, Healthcheck-Verlauf (Größe, Wachstum), Aktionen "Wiederherstellen",
  "Jetzt sichern", "Jetzt prüfen", "Herunterladen", "Restore-Anleitung". Im Modus Point-in-Time
  zusätzlich die Zeitleiste des wiederherstellbaren Bereichs (7.2).
- **Rechnerseite:** Der Reiter "SQL" wird zum Reiter "Datenbanken" mit den Verbindungen, die
  dieser Rechner ausführt, und den Datenbanken, die seine Inventur gefunden hat (3.4). Die
  bisherigen Adressen des SQL-Reiters leiten weiter.

### 2.4 Bewertung und Alarme

Je Datenbank: `not_protected`, `unverified`, `green`, `red`, `overdue` (letzte grüne Prüfung
älter als 8 Tage bzw. letzte Sicherung älter als das Dreifache des Zeitplans, mindestens
24 Stunden). Die Erreichbarkeit ist eine eigene Anzeige neben der Bewertung, keine Bewertung: Eine
Datenbank, die gerade nicht erreichbar ist, hat trotzdem gute Sicherungen.

Neue Alarme (Gruppe `jobs`, je einmal je Episode): `database.red`, `database.recovered`,
`database.overdue`, `database.unreachable` (nach drei fehlgeschlagenen Healthchecks in Folge),
`database.reachable`, im Modus Point-in-Time `database.pitr_lag` (Rückstand über der Grenze,
7.2). Die SQL-Server-Alarme `endpoint.sql_*` bleiben unter ihrem Namen, damit bestehende
Benachrichtigungsregeln weiter greifen; die Benachrichtigungsmatrix zeigt beide unter
"Datenbanken".

## 3. Verbindung anlegen

### 3.1 Adresse und Erkennung der Engine

Das Adressfeld nimmt:

- eine URL: `postgres://` bzw. `postgresql://`, `mysql://`, `mariadb://`, `sqlserver://`
  (Benutzer und Kennwort in der URL werden in die Felder übernommen und aus der Adresse
  entfernt, nie gespeichert, wie sie eingegeben wurde);
- `host:port` oder nur `host`: Restow erkennt die Engine am ersten Austausch des Protokolls
  **[CI]**:
  - **MySQL/MariaDB:** Der Server schickt zuerst ein Begrüßungspaket mit Versionstext; MariaDB
    nennt sich darin selbst.
  - **PostgreSQL:** Antwort auf eine `SSLRequest` (ein Byte `S` oder `N`).
  - **SQL Server:** Antwort auf ein TDS-`PRELOGIN`.
  - Ohne Port probiert Restow 5432, 3306 und 1433 in dieser Reihenfolge.
- einen Dateipfad (`/var/lib/app/data.db`, `sqlite:///…`): SQLite. Erkannt am Dateikopf
  `SQLite format 3\0`. Nur mit einem Agenten auf diesem Rechner (4.1).

Eine erkannte Engine steht im Dialog und lässt sich nicht still ändern: Antwortet unter der
Adresse später eine andere Engine, ist der Lauf rot (`db_engine_changed`).

### 3.2 Anmeldung und Rechte-Matrix

"Verbindung prüfen" meldet sich an, liest Version und Datenbanken und prüft die Rechte des
Benutzers. Die Oberfläche zeigt, was mit diesem Benutzer geht:

| Fähigkeit | PostgreSQL | MySQL/MariaDB | SQL Server |
|---|---|---|---|
| Sicherung | `CONNECT` und Lesen aller Objekte (`pg_read_all_data` ab 14) | `SELECT, SHOW VIEW, TRIGGER, EVENT, LOCK TABLES, PROCESS, RELOAD`, MySQL ab 8.0.20 dazu `SHOW_ROUTINE` | `db_backupoperator` |
| Prüfung und Restore auf derselben Instanz | zusätzlich `CREATEDB` | zusätzlich `CREATE, DROP, INSERT, ALTER, INDEX, REFERENCES, CREATE ROUTINE, ALTER ROUTINE, CREATE VIEW, SHOW VIEW, TRIGGER, EVENT` | `dbcreator` |
| Point-in-Time | `REPLICATION` und ein Eintrag `replication` in `pg_hba.conf` | `REPLICATION SLAVE, REPLICATION CLIENT`, Binlog an | `sysadmin` bzw. Log-Sicherung (7.2) |

Fehlt eine Fähigkeit, zeigt der Dialog den SQL-Block, der sie erteilt (Benutzer `restow_backup`
mit genau diesen Rechten), und speichert trotzdem: Die Verbindung kann dann, was der Benutzer
erlaubt. Ein Admin-Benutzer geht immer; der Dialog empfiehlt den Backup-Benutzer.

**Zugangsdaten:** Benutzer und Kennwort liegen versiegelt im Geheimnisspeicher (`secrets`,
packages/core `secret-seal.ts`, mit dem Schlüssel des Mandanten), nie im Klartext in einer
Tabelle, nie in einer API-Antwort, nie in einem Log. Der Ausführer bekommt sie je Lauf (4.3). Die
Programme bekommen das Kennwort nie auf der Kommandozeile: PostgreSQL über eine `PGPASSFILE`
(0600, im Speicher-Dateisystem des Ausführers, nach dem Lauf gelöscht), MySQL/MariaDB über eine
Optionsdatei (`--defaults-extra-file=<datei>` als erstes Argument, 0600 im selben privaten
Verzeichnis im Arbeitsspeicher, nach dem Programm gelöscht; stdin ist beim Restore der Dump),
SQL Server über die Verbindung des Agenten selbst.

**Ohne Kennwort:** Läuft der Agent auf dem Datenbankrechner, meldet er sich wie im ersten
Entwurf über den Socket an (PostgreSQL `peer` als `postgres`, MariaDB `unix_socket` als root,
MySQL `auth_socket`, Container über `docker exec`). Die Verbindung speichert dann kein
Geheimnis; der Dialog bietet das an, sobald die Inventur dieses Rechners die Instanz gefunden
hat (3.4).

**TLS:** Bietet der Server TLS an, nutzt Restow es immer. Beim ersten Verbinden zeigt der Dialog
den Fingerabdruck des Zertifikats (bzw. die ausstellende CA) und speichert ihn; ein anderes
Zertifikat später ist rot (`db_tls_changed`), bis ein Admin es bestätigt. Ohne TLS nur mit
ausdrücklichem Haken "unverschlüsselt verbinden", der in der Verbindung als Hinweis stehen bleibt.
Der Restow-Server als Ausführer verbindet sich mit einer öffentlichen Adresse nie ohne TLS.

### 3.3 Identität

Eine Datenbank, die gelöscht und unter demselben Namen neu angelegt wird, ist eine andere
Datenbank mit eigener Geschichte (wie `family_guid` bei SQL Server):

- **PostgreSQL:** Instanz = `system_identifier` des Clusters (`pg_control_system()`),
  Datenbank = Name plus OID aus `pg_database`.
- **MySQL/MariaDB:** Instanz = `@@server_uuid` (MySQL) bzw. `@@server_id` plus `@@datadir`
  (MariaDB) **[CI]**. Ein Schema hat keine stabile Kennung; die Oberfläche sagt das
  ("Schemas werden über den Namen erkannt").
- **SQL Server:** wie bisher (`family_guid`).
- **SQLite:** Pfad plus Inode und Erstellzeit der Datei; eine ersetzte Datei ist eine neue
  Datenbank.
- Antwortet unter der Adresse eine **andere Instanz** (anderer `system_identifier` bzw.
  `server_uuid`), etwa nach einem Umzug oder Failover, sichert Restow nicht still weiter: Die
  Verbindung wird rot (`db_instance_changed`), bis ein Admin bestätigt, dass die neue Instanz
  dieselbe Aufgabe hat. Die Geschichte bleibt getrennt.

### 3.4 Vorschläge aus der Inventur (optional)

Der Linux-Agent findet wie im ersten Entwurf Instanzen auf seinem Rechner (systemd-Units,
`pg_lsclusters`, Docker-Container mit `postgres`, `mysql`, `mariadb`), höchstens alle 6 Stunden,
und meldet sie als `databaseInventory` im Heartbeat (höchstens 64 KiB). Die Seite Datenbanken
zeigt sie als Vorschläge "Auf <Rechner> gefunden, nicht geschützt" mit einem Knopf, der den
Dialog mit Adresse und Socket-Anmeldung vorbelegt. Die Inventur legt nie selbst eine Verbindung
an.

## 4. Ausführer

### 4.1 Agent

- Jeder Agent des Mandanten mit der Fähigkeit `db_runner_v1` kann Verbindungen ausführen, auch
  einer, der nicht auf dem Datenbankrechner läuft: Er ist dann die Brücke ins Kundennetz.
- **Pflicht** für SQLite (Datei) und SQL Server (die `.bak`-Datei schreibt SQL Server selbst auf
  seinen Rechner) sowie für die Anmeldung über den Socket.
- Die Programme (`pg_dump`, `pg_basebackup`, `pg_receivewal`, `mysqldump`/`mariadb-dump`,
  `mysqlbinlog`) nimmt der Agent bevorzugt aus der Instanz selbst (Paket bzw. Container). Auf
  einem Brücken-Rechner ohne Instanz bringt das Restow-Paket `restow-agent-dbtools` die Clients
  für die unterstützten Hauptversionen mit (Abschnitt 11); fehlt eines: `db_tool_missing` mit
  der Anleitung.
- SQLite liest der Agent mit einer eingebauten SQLite-Bibliothek in reinem Go
  (`modernc.org/sqlite`, BSD-3-Clause, `check-go-deps` und `check-licenses` vorher) über die
  Online-Backup-API: konsistent auch während Schreibzugriffen, auch im WAL-Modus **[CI]**.

### 4.2 Restow-Server

- Der Worker baut die Verbindung selbst auf und braucht keinen Agenten. Er bringt die Clients im
  Image mit (Abschnitt 11).
- **Netzschutz wie bei IMAP** (apps/api `features/sources/imap-host.ts`, packages/core
  `net/address-policy.ts`): Ein Mandanten-Admin darf nur öffentliche Adressen eintragen. Eine
  Adresse in einem privaten Netz oder ein Container-Name gibt nur ein Provider-Admin frei (je
  Verbindung, auditiert) oder die Installation mit `RESTOW_DB_ALLOW_PRIVATE_NETWORKS=true`.
  Link-local und reservierte Adressen (Cloud-Metadaten) sind für alle gesperrt. Geprüft wird beim
  Speichern **und** bei jeder Verbindung (eine Adresse, die später anders aufgelöst wird, gewinnt
  nichts).
- **Nie die eigene Datenbank:** Antwortet unter der Adresse die Datenbank dieser
  Restow-Installation (gleicher `system_identifier`), verweigert Restow die Verbindung
  (`db_target_is_restow`). Die eigene Datenbank sichert der Restow-Server über
  docs/BACKUP-RESTORE.md, nicht über dieses Modul.
- Der Restow-Server ist nur für Engines mit Netzprotokoll möglich (PostgreSQL, MySQL/MariaDB).
- Last: Läufe des Servers zählen gegen `WORKER_CONCURRENCY` in einer eigenen Queue `db`
  (Vorgabe 2 gleichzeitig je Worker-Prozess, `DB_CONCURRENCY`).
- Je Mandant höchstens 20 Verbindungen mit dem Server als Ausführer
  (`RESTOW_DB_SERVER_CONNECTIONS_PER_TENANT`), weitere über einen Agenten; die Healthchecks des
  Servers verteilen sich reihum auf die Mandanten, und Prüfungen zu öffentlichen Zielen zählen
  gegen ein ausgehendes Budget je Mandant (Abschnitt 16, D2).

### 4.3 Lauf

- Der Server plant den Lauf und gibt ihn dem Ausführer: Agent über die Aufgabe `db_backup`,
  Server über die Queue `db`. Der Lauf trägt Verbindung, Datenbanken, Modus und ein
  **einmaliges** Zugangsdatenpaket (Anmeldung und restic-Zugang des Repositorys), das der
  Agent wie heute die restic-Zugangsdaten eines Laufs abruft und nur im Speicher hält.
- Zwei Läufe einer Verbindung überschneiden sich nie: Ein fälliger Lauf, während der vorige noch
  läuft, entfällt mit Hinweis `db_run_overlap` (sichtbar, damit ein zu kurzer Zeitplan auffällt).
- Fällt ein Agent als Ausführer aus (kein Heartbeat seit 15 Minuten), zeigt die Verbindung das,
  und ein Admin kann einen anderen Agenten oder den Server wählen. Kein automatischer Wechsel:
  Die Zugangsdaten gehen nur an den Ausführer, den ein Admin gewählt hat.

### 4.4 Repository

Jede Verbindung hat ein eigenes restic-Repository (Präfix `db/<verbindung>`) auf dem Speicherziel
des Mandanten, mit eigenem Kennwort vom Server, wie die Repositories der Rechner. Kopie-Ziele,
Aufbewahrung und Prüfungen des Repositorys gelten wie dort (docs/STORAGE.md).

## 5. Modus Sicherung (0.6.0)

### 5.1 Ablauf ohne Zwischenablage

Ein Dump läuft ohne Zwischendatei direkt in restic:

```
restic backup --stdin-from-command --stdin-filename <instanz>/<datenbank>.<endung> \
  --tag restow-db --tag restow-db-engine=<engine> --tag restow-db-connection=<id> \
  --tag restow-db-name=<name> -- <ausführer> db-stream --spec <datei>
```

- `--stdin-from-command` (restic ab 0.17, Restow nutzt 0.19.1): restic legt **keinen** Snapshot
  an, wenn der Befehl mit einem Fehler endet **[CI]**. Ein halber Dump wird so nie zu einer
  scheinbar gültigen Sicherung.
- `db-stream` (im Agenten bzw. im Worker-Image) startet das Dump-Programm mit fester
  Argumentliste (nie über eine Shell), reicht die Daten durch, berechnet SHA-256 und Größe, zählt
  die Objekte im Datenstrom (5.5) und endet mit einem Fehler, wenn das Dump-Programm scheitert.
- Ein Snapshot je Datenbank und Lauf; die Aufbewahrung gilt je Datenbank (Gruppe
  `db:<verbindung>:<datenbank>`, `--group-by host,tags`).
- **Inkrementell im Repository:** Jeder Lauf ist ein vollständiger Dump, aber unkomprimiert;
  restic speichert nur die Blöcke, die es noch nicht kennt. Ein stündlicher Lauf einer Datenbank,
  die sich wenig ändert, wächst im Repository um ungefähr die Änderungen. Gelesen wird die
  Datenbank jedes Mal ganz: Die Oberfläche zeigt die Dauer je Lauf und warnt, wenn sie ein
  Viertel des Zeitplans übersteigt (`db_run_slow`).
- Zeitplan: Vorgabe stündlich, mindestens alle 15 Minuten.

### 5.2 PostgreSQL

- Je Datenbank: `pg_dump --format=custom --compress=0 --no-password <db>`. Ohne Kompression, damit
  restic dedupliziert.
- Je Instanz einmal: `pg_dumpall --globals-only --no-role-passwords`, wenn der Benutzer
  `pg_authid` nicht lesen darf, sonst mit Kennwort-Hashes (liegen nur verschlüsselt im
  Repository).
- `pg_dump` muss mindestens die Hauptversion des Servers haben **[CI]**.
- Ausgelassen: `template0`, `template1`, `postgres` sofern leer (Hinweis statt Fehler).

### 5.3 MySQL und MariaDB

- Je Schema: `mysqldump` bzw. `mariadb-dump` mit `--single-transaction --quick --routines
  --events --triggers --hex-blob --default-character-set=utf8mb4 --no-tablespaces
  --skip-add-locks` (MySQL zusätzlich `--set-gtid-purged=OFF --column-statistics=0`), **ohne**
  `--databases`, damit der Dump unter einem anderen Namen eingespielt werden kann **[CI]**. Kein
  globales Lesesperren (`FLUSH TABLES WITH READ LOCK`) vor P2.
- `--single-transaction` ist nur für InnoDB konsistent; andere Engines meldet der Lauf als
  Hinweis `db_nontransactional_tables` mit den Namen.
- Benutzer und Rechte einmal je Instanz, wenn der Benutzer sie lesen darf (MariaDB
  `--system=users`, MySQL `SHOW CREATE USER`/`SHOW GRANTS`).
- Systemschemas (`mysql`, `sys`, `performance_schema`, `information_schema`) werden nicht als
  Datenbank gesichert.

### 5.4 SQL Server und SQLite

- **SQL Server:** die bestehende Sicherung aus 0.5.0 (COPY_ONLY-Full, Staging-Ordner, Kette und
  Prüfung mit CHECKDB) unverändert, nur unter dem Modul und mit Verbindung statt Job-Schalter.
  Die bisherigen Jobs werden bei der Migration zu Verbindungen mit dem Agenten des Rechners als
  Ausführer.
- **SQLite:** Online-Backup-API in eine Datei im Zustandsordner des Agenten, dann `restic backup`
  dieser Datei und Löschen. Braucht kurz Platz in Größe der Datenbank; fehlt er:
  `db_no_space`. Vorgabe-Grenze 20 GiB je Datei, darüber Hinweis `db_too_large_for_sqlite_copy`.

### 5.5 Was ein Lauf meldet

`finish` eines Laufs trägt je Datenbank: Engine, Verbindung, Name, Identität (3.3), Ergebnis
`backed_up`, `skipped` oder `failed`, Snapshot-ID, Dateiname, SHA-256, Bytes, Start, Ende,
Version des Dump-Programms und den **Objektzähler** aus dem Datenstrom (PostgreSQL: Einträge des
Inhaltsverzeichnisses nach Art; MySQL/MariaDB: `CREATE TABLE`, `VIEW`, `PROCEDURE`, `FUNCTION`,
`TRIGGER`, `EVENT`; SQLite: Tabellen, Indizes, Trigger, Views aus `sqlite_schema`). Die Prüfung
vergleicht damit.

## 6. Prüfung: grün nur nach einer echten Restore-Probe

Wie bei SQL Server urteilt der Server; der Ausführer meldet nur Fakten.

- **Wann:** Aufgabe `db_verify` je Verbindung am Prüftermin (Vorgabe täglich 03:00 in der Zone
  des Zeitplans) oder mit "Jetzt prüfen". Grenze `maxGiB` je Datenbank (Vorgabe 50 GiB); größere
  bleiben ungeprüft mit Hinweis.
- **Wo (E5):** je Verbindung "Prüfen im Prüfdienst" (Vorgabe, 6.1) oder "Prüfen auf der eigenen
  Instanz" (Rechte 3.2, vorher Prüfung des freien Platzes, `db_verify_no_space`). Ist der
  Prüfdienst nicht eingerichtet, prüft Restow auf der Instanz, wenn der Benutzer die Rechte hat;
  sonst bleibt die Datenbank "gesichert, ungeprüft" (`db_verify_no_place`) mit dem Hinweis, wie
  der Prüfdienst eingerichtet wird. SQLite prüft der Agent in einer Kopie im Zustandsordner
  (`PRAGMA integrity_check`, Zählung), SQL Server wie in 0.5.0 auf der Instanz (CHECKDB).
- **Ablauf:** die neueste Sicherung **aus dem Repository** holen (nie eine lokale Kopie),
  SHA-256 vergleichen, unter `<erste 40 Zeichen>__restow_verify_<UTC-Zeit>` einspielen
  (PostgreSQL: `CREATE DATABASE … TEMPLATE template0`, dann `pg_restore --exit-on-error
  --no-owner`; MySQL/MariaDB: `CREATE DATABASE`, dann der Client mit Abbruch beim ersten Fehler),
  Objekte zählen, die Kopie löschen.
- **Aufräumen:** Vor jedem Einspielen steht der geplante Name in einem Journal (beim Agenten
  lokal, beim Server in der Tabelle der Prüfungen). Gelöscht werden nur Namen, die im Journal
  stehen und dem Muster entsprechen, nie eine Datenbank, die nur so aussieht.
- **Urteil:** grün (geholt, SHA-256 gleich, ohne Fehler eingespielt, jede Objektart mindestens so
  oft wie im Lauf), rot (anderer SHA-256, Fehler beim Einspielen, fehlende Objekte),
  unvollständig (sonst, mit Code).
- Je Datenbank ein Bericht `kind = db_verify` mit Beleg (auch: wo geprüft wurde, mit welcher
  Version).

### 6.1 Prüfdienst `db-lab`

Ein Dienst der Restow-Installation, der Sicherungen von PostgreSQL, MySQL und MariaDB probeweise
einspielt, ohne die Instanz des Kunden zu belasten und ohne weitere Rechte des Backup-Benutzers.

- **Aufbau:** Compose-Profil `db-lab` (wie `recovery-lab`), eingerichtet mit
  `install.sh --with-db-lab`. Drei Container, nur im internen Netz `db-lab-net` zusammen mit dem
  Worker, ohne Internet, ohne `DATABASE_URL` und `RESTOW_MASTER_KEY`:
  - `db-lab-postgres`: PostgreSQL 14 bis 18 aus den Paketen von postgresql.org in einem Image,
    je Hauptversion ein Cluster, der nur während einer Prüfung läuft. Mit den Erweiterungen aus
    `contrib` sowie PostGIS und pgvector **[CI]**;
  - `db-lab-mysql`: MySQL 8.4 LTS;
  - `db-lab-mariadb`: MariaDB 11.8 LTS.
- **Version:** PostgreSQL prüft in **derselben** Hauptversion wie die Quelle. MySQL und MariaDB
  prüfen in der neuesten LTS der jeweiligen Familie; ein Dump einer älteren Version lässt sich
  dort einspielen **[CI]** (MySQL 8.0 nach 8.4, MariaDB 10.6 bis 11.4 nach 11.8). Ein MySQL-Dump
  wird nie in MariaDB geprüft und umgekehrt.
- **Ablauf:** Der Worker holt die Sicherung aus dem Repository, vergleicht SHA-256 und spielt sie
  über das interne Netz ein (`pg_restore` bzw. Client), zählt die Objekte und löscht die
  Datenbank sofort. Eine Prüfung je Container zugleich (Vorgabe, `RESTOW_DB_LAB_CONCURRENCY`).
- **Erweiterungen und Plugins:** Braucht ein Dump eine Erweiterung, die der Prüfdienst nicht hat
  (etwa TimescaleDB), ist das **kein** Rot: Die Prüfung endet unvollständig mit
  `db_verify_extension_missing` und dem Namen. Hat der Benutzer die Rechte, bietet die Oberfläche
  an, diese Verbindung auf der eigenen Instanz zu prüfen.
- **Daten:** Die Datenbank liegt für die Dauer der Prüfung unverschlüsselt im Prüfdienst:
  bis 4 GiB im tmpfs (RAM), darüber im Volume `db-lab` auf der Platte des Restow-Hosts, danach
  gelöscht (`DROP DATABASE`, beim Start des Dienstes zusätzlich das ganze Datenverzeichnis). Das
  steht so in SECURITY.md. Grenze `RESTOW_DB_LAB_MAX_GIB` (Vorgabe 50); größere Datenbanken
  bleiben ungeprüft (`db_too_large_to_verify`).
- **Platz und RAM** (docs/SIZING.md): je Container etwa 300 MiB RAM im Leerlauf plus der tmpfs,
  Platte in Höhe der größten zu prüfenden Datenbank mal zwei (Daten und Indizes).
- **Aufräumen:** wie oben über das Journal; zusätzlich ist der Prüfdienst selbst Wegwerfware.

## 7. Weitere Modi

### 7.1 Wiederherstellung (alle Modi)

- **Unter neuem Namen auf derselben Instanz** (Vorgabe, auditiert, Rechte 3.2): eine
  vorhandene Datenbank wird nie ersetzt.
- **Auf eine andere Verbindung** desselben Mandanten (andere Instanz, gleiche Engine), etwa
  eine Test-Instanz.
- **Herunterladen:** die Dump-Datei über den Restore-Download, dazu eine Restore-Anleitung als
  Text (`pg_restore`- bzw. `mysql`-Befehle, ohne Geheimnis).
- **Über die vorhandene Datenbank** nur mit ausdrücklicher Bestätigung (Name eintippen) und
  einer Sicherung unmittelbar davor; nicht in 0.6.0.

### 7.2 Point-in-Time (0.6.x)

Wiederherstellen auf einen beliebigen Zeitpunkt zwischen der ältesten Basissicherung und "vor
wenigen Minuten". Braucht einen **dauernd laufenden** Ausführer (Agent oder Worker), der das Log
mitschreibt.

- **PostgreSQL:**
  - Basissicherung physisch mit `pg_basebackup --wal-method=none --checkpoint=fast` (ganzer
    Cluster, nicht je Datenbank), Vorgabe täglich, als Datenstrom in restic.
  - WAL laufend mit `pg_receivewal --slot=restow_<verbindung> --synchronous` über die
    Replikationsverbindung. Der Ausführer sammelt die Segmente lokal und legt alle 5 Minuten
    (Vorgabe, mindestens 1) einen restic-Snapshot an. Der mögliche Datenverlust (RPO) ist damit
    höchstens dieser Abstand plus der Rückstand der Übertragung; die Oberfläche nennt ihn so.
  - **Risiko des Slots:** Solange Restow nicht abholt, hält der Slot WAL auf dem Kundenserver
    zurück, bis die Platte voll ist. Restow verlangt darum `max_slot_wal_keep_size` (PostgreSQL
    13+) und prüft es beim Anlegen (`db_pitr_slot_unbounded`, ohne Grenze kein Point-in-Time).
    Der Healthcheck zeigt das zurückgehaltene WAL; Alarm `database.pitr_lag` ab 15 Minuten
    Rückstand oder 50 % der Grenze. Ein ungültig gewordener Slot (Grenze überschritten) ist eine
    Lücke: Die Zeitleiste zeigt sie, und eine neue Basissicherung startet sofort.
  - Wiederherstellung: ganzer Cluster in eine neue Instanz derselben Hauptversion auf einem
    Rechner mit Agent (eigener Datenordner und Port, `recovery_target_time`), danach daraus
    einzelne Datenbanken per `pg_dump` unter neuem Namen in die Quelle, wenn gewünscht.
    **[CI]** für den ganzen Weg.
- **MySQL/MariaDB:**
  - Basissicherung als Dump mit Binlog-Position (`--source-data=2` ab MySQL 8.0.26 bzw.
    `--master-data=2` bei MariaDB), Vorgabe täglich.
  - Binlogs laufend mit `mysqlbinlog --read-from-remote-server --raw --stop-never`, gesammelt
    und alle 5 Minuten in restic wie oben.
  - Voraussetzungen, beim Anlegen geprüft: `log_bin` an (bei MariaDB standardmäßig aus),
    `binlog_format=ROW`, Aufbewahrung der Binlogs länger als ein Ausfall des Ausführers dauern
    darf (Vorgabe-Warnung unter 24 Stunden).
  - Wiederherstellung je Schema unter neuem Namen: Dump einspielen, dann `mysqlbinlog
    --start-position … --stop-datetime … --rewrite-db=<alt>-><neu>` in den Client **[CI]**.
- **SQL Server:** Wiederherstellungsmodell FULL und Log-Sicherungen alle 15 Minuten (Vorgabe)
  über den Agenten auf dem SQL-Server-Rechner. Damit übernimmt Restow die Log-Kette: Eine
  andere Sicherungssoftware, die ebenfalls Logs sichert, hätte danach Lücken. Nur mit
  ausdrücklicher Bestätigung "Restow führt die Log-Kette" und dem Befund aus `msdb`, welche
  andere Software zuletzt gesichert hat (docs/BAREMETAL-WINDOWS.md, W2b).
- **SQLite:** kein Point-in-Time.

### 7.3 Warme Kopie (0.7.0) statt Standby

- Restow spielt im Zeitplan (Vorgabe stündlich, nach jeder Sicherung bzw. im Modus Point-in-Time
  auf "jetzt") die neueste Sicherung auf eine **Zielverbindung** des Mandanten ein.
- Auf dem Ziel gehören Restow nur Datenbanken, die es selbst angelegt hat: Kennzeichen im
  Kommentar der Datenbank (`restow-warm-copy:<verbindung>:<datenbank>`) und in der Tabelle der
  Kopien. Eine Datenbank ohne dieses Kennzeichen wird nie überschrieben, auch nicht bei gleichem
  Namen (`db_warm_copy_name_taken`).
- Eingespielt wird erst unter einem neuen Namen, dann umbenannt (PostgreSQL `ALTER DATABASE …
  RENAME`, MySQL über `RENAME TABLE` in ein neues Schema): Die alte Kopie bleibt nutzbar, bis die
  neue vollständig ist.
- Der Abstand zum Original ist der Zeitplan; die Oberfläche nennt ihn als "Stand der Kopie".
- Jede gelungene Kopie ist zugleich eine Restore-Probe und zählt als Prüfung (6).
- **Kein Streaming-Standby:** Eine laufend replizierte Instanz mit Failover betreibt Restow
  nicht. Sie verlangt Überwachung, Failover-Entscheidungen und Rückführung, also einen
  Betriebsdienst. Wird er nachgefragt, kommt er frühestens nach 0.7.0 und nur für PostgreSQL.

## 8. Healthchecks und Verlauf

Unabhängig von den Läufen prüft der Ausführer jede Verbindung leicht und regelmäßig:

- **Intervall:** Vorgabe 5 Minuten, einstellbar 1 bis 60 Minuten je Verbindung.
- **Je Prüfung** (mit dem Backup-Benutzer, nur lesend, Zeitlimit 10 Sekunden):
  - erreichbar ja/nein mit Fehlercode, Antwortzeit (Verbindungsaufbau und `SELECT 1`);
  - Version, Startzeit der Instanz (ein Neustart wird als Ereignis sichtbar);
  - Verbindungen in Benutzung im Verhältnis zu `max_connections`;
  - Größe je Datenbank (höchstens einmal je Stunde, weil teurer);
  - im Modus Point-in-Time: Rückstand der Übertragung, vom Slot zurückgehaltenes WAL bzw. älteste
    vorhandene Binlog-Datei;
  - TLS-Fingerabdruck.
- **Speicherung:** Tabelle `database_health_samples` (Zeit, Verbindung, Werte, Fehlercode).
  Rohwerte 14 Tage, danach Stundenmittel und -extreme 400 Tage. Ein Mandant mit 100 Verbindungen
  bei 5 Minuten erzeugt rund 29.000 Zeilen am Tag; die Rohwerte werden täglich verdichtet.
- **Anzeige:**
  - Liste: Punkt (erreichbar, langsam, nicht erreichbar) mit Verlauf der letzten 24 Stunden als
    Band;
  - Verbindungsseite: Verfügbarkeit in Prozent (24 Stunden, 7 Tage, 30 Tage), Antwortzeit,
    Verbindungen, im Modus Point-in-Time Rückstand, Ereignisliste (nicht erreichbar seit/bis,
    Neustart, Versionswechsel, TLS geändert);
  - Datenbankseite: Größe und Wachstum je Tag.
- **Alarme:** `database.unreachable` nach drei fehlgeschlagenen Prüfungen in Folge,
  `database.reachable` beim ersten Erfolg danach (2.4); gegen Flattern höchstens ein solches Paar
  je Verbindung in 30 Minuten (Abschnitt 16, D2).
- Der Healthcheck ist **kein** Monitoring-Ersatz: Er misst aus Sicht des Ausführers und nur das,
  was die Sicherung braucht. Die Oberfläche sagt das in einem Satz.

## 9. Server: Datenmodell und API

- **Neue Tabellen:** `database_connections` (Mandant, Engine, Adresse, Ausführer, Verweis auf
  das Geheimnis, TLS-Fingerabdruck, Freigabe für private Netze, Modus, Zeitpläne, Auswahl,
  Identität der Instanz), `databases` (Verbindung, Name, Identität, Größe, `dropped_at`),
  `database_backups` (Snapshot, Datei, SHA-256, Bytes, Zeiten, Objektzähler, Status
  `active`/`pruned`), `database_health_samples` (8), im Modus Point-in-Time `database_pitr_ranges`
  (wiederherstellbare Bereiche und Lücken), in 0.7.0 `database_warm_copies`. SQL Server behält
  seine Tabellen (`endpoint_sql_*`); die Modulseite liest beide über eine gemeinsame Abfrage.
  Migrationsnummer: die nächste freie bei der Umsetzung.
- **Agent-API:** Fähigkeit `db_runner_v1` in Enroll und Heartbeat; `databaseInventory` im
  Heartbeat; Aufgaben `db_backup`, `db_verify`, `db_restore`, `db_health` (gebündelt je Agent,
  einmal je Intervall); Abruf des Zugangsdatenpakets je Lauf. Vertrag mit Testdaten, die Agent
  und Server teilen (`agent/internal/api/testdata/contract/`).
- **Session-API:** `GET/POST /api/v1/databases/connections`, `POST …/connections/test`
  (Verbindung prüfen, ohne zu speichern), `GET/PATCH/DELETE …/connections/:id`,
  `GET /api/v1/databases`, `GET /api/v1/databases/:id`, `GET …/:id/health?from&to`,
  `POST …/:id/backup`, `POST …/:id/verify`, `POST …/:id/restore`, `GET …/:id/restore-guide`.
  Anlegen, Ändern und Wiederherstellen nur für Admins; Lesen auch für Restore-Bediener.
  Zugangsdaten werden nur geschrieben, nie gelesen (die Antwort sagt nur `credential: "set"`).
- **Aufbewahrung:** Regeln je Gruppe `db:<verbindung>:<datenbank>`; eine Sicherung, deren
  Snapshot vergessen wurde, wird `pruned`.
- **Abrechnung (E9):** neue Position `databases` je geschützte Datenbank und Monat im
  Preisrechner (Installationspreis und Preis je Mandant, wie die übrigen Stückpreise) und in
  `GET /api/v1/provider/billing` (Typ `databases`, Einheit `unit`). Gezählt wird wie bei den
  Postfächern der Stand zum Zeitpunkt der Schätzung: jede Datenbank einer Verbindung, die nicht
  gelöscht (`dropped_at`) und nicht von der Auswahl ausgenommen ist, unabhängig vom Modus und der
  Engine, einschließlich der Datenbanken der nativen SQL-Server-Sicherung.
- **Fehlercodes** (Präfix `db_`): `db_unreachable`, `db_login_failed`, `db_permission_missing`,
  `db_engine_changed`, `db_instance_changed`, `db_target_is_restow`, `db_private_network`,
  `db_tls_changed`, `db_tls_missing`, `db_dump_failed`, `db_snapshot_failed`, `db_tool_missing`,
  `db_tool_too_old`, `db_no_space`, `db_restore_name_taken`, `db_restore_failed`,
  `db_backup_mismatch`, `db_restore_unchecked`, `db_verify_no_space`, `db_verify_timeout`, `db_runner_offline`,
  `db_pitr_slot_unbounded`, `db_pitr_gap`, `db_warm_copy_name_taken`. Hinweise:
  `db_nontransactional_tables`, `db_version_untested`, `db_too_large_to_verify`, `db_run_overlap`,
  `db_run_slow`.

## 10. Sicherheit

- Die Zugangsdaten einer Datenbank sind die wertvollsten Geheimnisse, die Restow hält. Darum:
  versiegelt mit dem Schlüssel des Mandanten; je Lauf nur an den gewählten Ausführer; im Agenten
  nur im Speicher und in einer 0600-Datei im Speicher-Dateisystem für die Dauer des Programms;
  nie auf einer Kommandozeile (sichtbar in `ps`), nie im Log, nie im Fehlertext (Fehlertexte
  der Clients werden vor dem Speichern um URL, Benutzer und Kennwort bereinigt).
- Der Backup-Benutzer ist die Empfehlung; der Dialog zeigt, welche Rechte ein Admin-Benutzer
  zusätzlich gäbe, die Restow nicht braucht.
- Netzschutz und "nie die eigene Datenbank" (4.2).
- Audit: Anlegen, Ändern der Zugangsdaten, Freigabe privater Netze, Bestätigen eines neuen
  TLS-Zertifikats oder einer neuen Instanz, jede Wiederherstellung und jede warme Kopie.
- Wiederherstellungsmodus der Installation (nach dem Zurückspielen eines DB-Dumps): keine Läufe,
  keine Healthchecks mit Zugangsdaten, bis er aufgehoben ist.

## 11. Versionen und Programme

Unterstützt werden die Hauptversionen, die das jeweilige Projekt beim Erscheinen von 0.6.0 noch
pflegt. Stand dieses Entwurfs: PostgreSQL 14 bis 18, MySQL 8.0 und 8.4 LTS, MariaDB 10.6, 10.11,
11.4 und 11.8, SQL Server wie 0.5.0, SQLite 3 **[CI]**. Ältere laufen mit dem Hinweis
`db_version_untested`.

- **Worker-Image** (ab D3, PostgreSQL aus dem Paketarchiv von postgresql.org mit festgelegtem
  Schlüssel) und Paket `restow-agent-dbtools` (erst mit D7; bis dahin nimmt der Agent nur die
  Programme, die auf dem Rechner schon liegen, Abschnitt 16 "D3"): `pg_dump`, `pg_dumpall`, `pg_restore`,
  `pg_basebackup`, `pg_receivewal` der neuesten Hauptversion (sie können ältere Server
  sichern), `mariadb-dump` und `mysqldump` (MySQL 8.4, für MySQL-Server), `mysqlbinlog` bzw.
  `mariadb-binlog`. Größe des Images vorher messen; Lizenzen in die Drittanbieter-Hinweise.
- Für die Wiederherstellung einer physischen PostgreSQL-Basissicherung braucht es genau die
  Hauptversion der Quelle; sie kommt aus dem Zielrechner (7.2).

## 12. Aussagen (docs/CLAIMS.md)

Neue Einträge, jeweils mit Test-Tag:

- Eine Datenbank lässt sich mit Adresse und Benutzer schützen, ohne den ganzen Server zu sichern.
- Restow erkennt PostgreSQL, MySQL, MariaDB und SQL Server an der Adresse allein.
- Ein abgebrochener Dump wird nie zu einer Sicherung.
- Grün heißt: aus dem Repository geholt, Prüfsumme gleich, vollständig eingespielt, alle Objekte
  da.
- Zugangsdaten liegen nur verschlüsselt auf dem Server und erscheinen in keiner API-Antwort,
  keinem Log und keiner Kommandozeile.
- Der Restow-Server verbindet sich nur mit Adressen in privaten Netzen, die ein Provider-Admin
  freigegeben hat.
- Eine Sicherung lässt sich prüfen, ohne dem Backup-Benutzer weitere Rechte zu geben und ohne
  die Instanz des Kunden zu belasten (Prüfdienst).
- (0.6.x) Point-in-Time: Wiederherstellung auf einen Zeitpunkt mit höchstens dem angezeigten
  Datenverlust.
- (0.7.0) Eine warme Kopie überschreibt nie eine Datenbank, die Restow nicht selbst angelegt hat.

## 13. Umsetzung in Stufen

| Stufe | Version | Inhalt |
|---|---|---|
| D1 | 0.6.0 | Modul `databases` mit Migration; Verbindungen: Dialog, Erkennung der Engine, Verbindung prüfen mit Rechte-Matrix, Zugangsdaten im Geheimnisspeicher, TLS-Fingerabdruck, Ausführer Agent und Server mit Netzschutz; Inventur als Vorschlag |
| D2 | 0.6.0 | Healthchecks mit Verlauf und Alarmen (alle Engines) |
| D3 | 0.6.0 | PostgreSQL: Sicherung, Restore unter neuem Namen und auf eine andere Verbindung, Download mit Anleitung |
| D4 | 0.6.0 | MySQL und MariaDB: dasselbe |
| D5 | 0.6.0 | SQLite über den Agenten; SQL Server zieht ins Modul um |
| D6 | 0.6.0 | Prüfung `db_verify` im Prüfdienst `db-lab` und auf der Instanz, Bewertung, Alarme, Abrechnungsposition |
| D7 | 0.6.0 | Härtung: Versionsmatrix in der CI, große Datenbanken, Abbruch während des Dumps, Ausführer fällt aus, Instanz gewechselt, Aufnahmen auf echter Hardware **[HW]** |
| P1 | 0.6.x | Point-in-Time PostgreSQL |
| P2 | 0.6.x | Point-in-Time MySQL und MariaDB |
| P3 | 0.6.x | Point-in-Time SQL Server (Log-Kette, W2b) |
| W1 | 0.7.0 | Warme Kopie |

Später: MongoDB, Podman, PostgreSQL und MySQL unter Windows (E7), Restore über die vorhandene
Datenbank, Streaming-Standby nur auf Nachfrage (7.3).

## 14. Tests

- **Einheit (Go und TypeScript):** Erkennung der Engine aus aufgezeichneten Begrüßungen,
  Argumentlisten der Programme (keine Shell), Zähler im Datenstrom, Journal der Prüfkopien,
  Bereinigung der Fehlertexte von Zugangsdaten, Netzschutz (privat, link-local, eigene
  Datenbank).
- **Vertrag:** gemeinsame Testdaten für Lauf, Prüfung, Restore, Healthcheck.
- **Server (pg-Tests):** Identität (neu angelegte Datenbank = neue Zeile, andere Instanz = rot),
  Bewertung, Aufbewahrung, Verdichtung der Healthchecks, Modul-Migration (mit und ohne SQL
  Server in Benutzung), Zugangsdaten nie in einer Antwort.
- **Ende zu Ende (CI):** jede Version aus 11 als Container, je einmal mit Agent als Brücke und
  mit dem Server als Ausführer: Daten anlegen, sichern, ändern, unter neuem Namen zurück,
  vergleichen; Dump mitten im Lauf abbrechen und belegen, dass kein Snapshot entsteht; Prüfung
  grün und mit beschädigter Datei rot; Instanz ausgetauscht; Healthcheck bei gestopptem
  Container rot und danach wieder grün. SQLite unter Schreiblast im WAL-Modus. Prüfdienst:
  jede PostgreSQL-Hauptversion in ihrem eigenen Cluster, ein MySQL-8.0-Dump in 8.4, ein
  MariaDB-10.6-Dump in 11.8, eine fehlende Erweiterung wird unvollständig und nicht rot, das
  Datenverzeichnis ist nach der Prüfung leer.

## 15. Offene Fragen

Keine. F1 bis F3 dieses Entwurfs sind als E5 (Prüfdienst in 0.6.0), E9 (Preis je Datenbank) und
E10 (alle Editionen) entschieden.

## 16. Stand der Umsetzung

### D1 (umgesetzt)

- **Modul:** `databases` in `MODULE_IDS` (apps/api und apps/web `lib/modules.ts`), Migration
  `0107_databases` (Tabellen `database_connections`, `databases`, `database_probes`, Aufgabe
  `db_probe`, Modul aus außer bei SQL-Server-Sicherung in einem Job oder Mitglied; für die eine
  Anweisung wird FORCE ROW LEVEL SECURITY auf `backup_jobs` und `backup_job_members` aufgehoben).
  Der Einrichtungsassistent lässt das Modul ohne Auswahl aus. Menüpunkt unter "Server & Clients"
  nach den Freigaben (einen Bereich "Schutz" gibt es im Menü nicht).
- **Prüfung:** packages/core `databases/` (Adresse, Fakten als Vertrag, Rechte-Matrix,
  Identität, Bereinigung, Netzschutz, Bewertung) und `databases/probe/` (Prüfung des
  Restow-Servers); agent/internal/dbprobe (Prüfung des Agenten, nur Standardbibliothek).
  Vertragsdaten in agent/internal/api/testdata/contract/db-*.json.
- **Ablauf:** Eine Prüfung des Servers läuft in der API sofort, wie der Verbindungstest von IMAP;
  eine Prüfung des Agenten ist eine Zeile `database_probes` mit Aufgabe `db_probe`, die der
  Agent beim nächsten Heartbeat abholt (bis zu 5 Minuten, Ablauf nach 15 Minuten). Gespeichert
  wird nur aus einer abgeschlossenen Prüfung desselben Mandanten.
- **Grenzen einer Prüfung:** eine Frist für die ganze Prüfung (jeder Schritt, jedes Lesen; am
  Ende werden alle ihre Sockets geschlossen), höchstens 1 MiB je Nachricht, 2 MiB
  ungelesene Daten je Verbindung und 8 MiB gelesene Daten über alle Verbindungen der Prüfung,
  eine feste Zahl von Nachrichten, Zeilen und Spalten; lange Werte werden beim Lesen auf
  4096 Bytes gekürzt. Daten vor dem TLS-Handshake werden abgelehnt, und eine zweite
  PostgreSQL-Verbindung muss dasselbe Zertifikat zeigen wie die erste. SCRAM
  rechnet höchstens 100000 Runden (im Server auf dem Threadpool), in der Reihenfolge des
  Austauschs; die Anmeldung zählt erst nach dem Nachweis des Servers. Der bestätigte
  Fingerabdruck einer gespeicherten Verbindung reist mit der Prüfung
  (`pinnedFingerprintSha256`): Zeigt der Server ein anderes Zertifikat oder kein TLS, endet sie
  direkt nach dem Handshake, bevor etwas von der Anmeldung gesendet ist.
- **Zugangsdaten und Ausführer:** Eine Prüfung ungespeicherter Angaben versiegelt ihre
  Zugangsdaten; gespeichert werden genau diese, und nur innerhalb von 30 Minuten nach der
  Prüfung. Wechselt eine Verbindung den Ausführer, verlangt die Änderung das Kennwort erneut.
  Wird eine Prüfung gelöscht oder ihre Maschine gesperrt oder entfernt, löscht die Datenbank
  ihre Zugangsdaten selbst (Trigger); abgelaufene und nicht mehr verwendbare Zugangsdaten
  löscht der Scheduler einmal je Minute für alle Mandanten (apps/scheduler
  `database-probes.ts`).
- **Netzschutz des Servers:** Die Freigabe eines Provider-Admins hält die Adresse, an der die
  geprüfte Anmeldung gelang (`connectedAddress` der Prüfung, keine eigene Namensauflösung);
  eine andere private Adresse unter dem Namen erreicht der Server nicht. Die gute Prüfung eines
  Provider-Admins erneuert sie für die dann erreichte Adresse (auditiert); wechselt eine
  Verbindung mit privatem Namen auf den Server, bindet erst diese Prüfung die Freigabe an eine
  Adresse.
- **Eigene Datenbank:** Vor der Anmeldung vergleicht die Prüfung Adresse und Port der
  Verbindung mit `DATABASE_URL` und `DATABASE_PROVIDER_URL` (gelesen wie von libpq: mehrere
  Hosts, Parameter `host` und `port`, ein Unix-Socket gilt als Loopback, jede Loopback-Adresse
  als dieselbe). Das ist die erste Linie: Dieselbe Datenbank unter einer anderen Adresse des
  Rechners (etwa seiner privaten statt Loopback) erkennt sie nicht. Die Rückfallebene ist der
  Vergleich des `system_identifier` nach der Anmeldung. Kann Restow den Ort seiner Datenbank
  nicht bestimmen, prüft der Server keine Verbindung (503), statt den Vergleich auszulassen.
- **Grenze der Prüfungen:** Die Grenze von 30
  Prüfungen je Mandant in zehn Minuten zählt die gespeicherten Prüfungen (auch abgelehnte
  Adressen); der Server führt je Mandant zwei, insgesamt 16 gleichzeitig aus.
- **Socket des Agenten:** gesucht wird nur in den Verzeichnissen der Pakete
  (`/run/postgresql`, `/var/run/postgresql`, `/run/mysqld`, `/var/run/mysqld`,
  `/var/lib/mysql`), nie in einem Verzeichnis, in das jeder schreiben darf. Eine SQLite-Datei
  muss eine reguläre Datei sein (keine Verknüpfung, kein Gerät, keine Pipe); unter Linux wird
  sie mit `openat2` und `RESOLVE_NO_SYMLINKS` geöffnet, so dass auch eine Verknüpfung in einem
  übergeordneten Verzeichnis abgelehnt wird (ohne `openat2`: der aufgelöste Pfad muss dem
  angegebenen entsprechen). macOS und Windows prüfen nur das letzte Element.
- **API:** wie Abschnitt 9, dazu `GET …/connections/test/:probeId` (Stand einer Prüfung),
  `POST …/connections/:id/test` (gespeicherte Verbindung prüfen), `GET /api/v1/databases/suggestions`
  und `GET /api/v1/databases/runners`. `PATCH …/connections/:id` mit `confirm` bestätigt ein neues
  Zertifikat oder eine neue Instanz. Agent: `GET /agent/v1/databases/probes/:id` (einmal, mit
  Zugangsdaten), `POST /agent/v1/databases/probes/:id/result`.

### Abweichungen und Grenzen von D1

- **SQL Server:** erkannt am PRELOGIN mit Version und Verschlüsselung; angemeldet wird nicht. Die
  Rechte-Matrix sagt "nicht prüfbar", bis die native Sicherung mit D5 umzieht (Anmeldung mit
  SQL-Login über den Agenten auf Windows).
- **Socket-Anmeldung:** MariaDB und MySQL als root über den Socket, PostgreSQL per `peer` als
  `postgres` (der Agent startet sich dafür selbst als dieser Benutzer, `db-probe-peer`). Container
  ohne veröffentlichten Port (`docker exec`) bietet D1 nicht an; der Vorschlag sagt das.
- **SQLite unter Linux:** Identität aus Pfad, Gerät und Inode; eine Erstellzeit liefert `stat`
  unter Linux nicht (macOS und Windows: ja).
- **Benutzername:** gilt als Teil der Zugangsdaten. Die gespeicherten Fakten einer Prüfung tragen
  ihn nicht (`currentUser` leer, `SHOW GRANTS` ohne Benutzer).
- **Bewertung:** Ohne Sicherungen ist jede Datenbank "Noch nicht gesichert" (`not_protected`);
  die Regel aus 2.4 steht in packages/core `databases/rating.ts` bereit. Erreichbarkeit stammt bis
  zu den Healthchecks (D2) aus der letzten Prüfung der Verbindung.
- **SCRAM im Agenten:** ohne SASLprep (Kennwörter außerhalb von ASCII mit Sonderformen können
  abweichen); der Server normalisiert mit NFKC.

### D2 (umgesetzt)

- **Prüfung:** Die Prüfung aus D1 kennt den Zweck `health` (packages/core `databases/probe`,
  agent `internal/dbprobe`): nach der Anmeldung `SELECT 1` (die Antwortzeit zählt vom
  Verbindungsaufbau bis dahin, mit TLS und Anmeldung), dann Startzeit der Instanz
  (`pg_postmaster_start_time()`, bei MySQL/MariaDB aus `Uptime`), Verbindungen in Benutzung
  (`pg_stat_activity` der Client-Backends, `Threads_connected`) gegen `max_connections`, die
  Identität der Instanz und höchstens stündlich die Größe je Datenbank. SQLite: der Dateikopf wie
  beim Test; SQL Server: die Antwort auf PRELOGIN (angemeldet wird ab D5). Jede Prüfung bekommt
  das bestätigte Zertifikat mit (`pinnedFingerprintSha256`); zeigt der Server ein anderes oder kein
  TLS, endet sie nach dem TLS-Handshake und **vor** der Anmeldung (`db_tls_changed`,
  `db_tls_missing`), es geht kein Zugangsdatum hinaus. Sie läuft im Rahmen der Prüfung aus D1
  (`checkDatabaseHealthFromServer`, `dbprobe.Health` rufen nur diese auf): eine Frist von
  10 Sekunden, nach der jede ihrer Verbindungen geschlossen ist, ein Lesebudget für alle
  Verbindungen, jeder Wert beim Lesen gekürzt, auch bei den Größen; eine SQLite-Datei wird ohne
  Warten und ohne Link geöffnet. Ein Healthcheck erneuert keine Freigabe und übernimmt kein
  Zertifikat.
- **Bewertung:** Der Server bewertet jede Prüfung wie einen Test (`judgeDbHealth`): gut nur mit
  Anmeldung und `SELECT 1`; eine andere Engine, Instanz oder ein anderes Zertifikat ist ein
  Fehlschlag mit dem Code des Tests und macht die Verbindung rot, bis ein Admin nach einem Test
  bestätigt; Restows eigene Datenbank wird abgelehnt (`db_target_is_restow`). Meldungen werden vor
  dem Speichern erneut um die Zugangsdaten bereinigt.
- **Restow-Server als Ausführer:** ein Durchlauf je Minute in einem Worker der Installation
  (`apps/worker databases/health.ts`, Advisory Lock): jede eingeschaltete Verbindung, deren
  Intervall um ist, höchstens 200 je Durchlauf, 4 zugleich. Gerecht verteilt: Die Mandanten
  kommen reihum dran (von jedem die am längsten fällige, dann von jedem die zweite, …), nach
  40 Sekunden beginnt in einem Durchlauf keine Prüfung mehr (der Rest ist im nächsten zuerst
  dran), und die Bewertung samt Alarmen läuft am Anfang jedes Durchlaufs, unabhängig von
  langsamen Prüfungen (sie nimmt die Prüfungen des vorigen Durchlaufs und die Meldungen der
  Agenten auf). Ein Mandant hat höchstens 20 Verbindungen mit dem Server als Ausführer
  (`RESTOW_DB_SERVER_CONNECTIONS_PER_TENANT`); eine weitere wird beim Speichern und beim Wechsel
  auf den Server mit 422 abgelehnt (`urn:restow:problem:database-server-connection-limit`) und
  läuft über einen Agenten. **Ausgehendes Budget:** Prüfungen des Servers zu öffentlichen Zielen
  (Verbindungen ohne Freigabe einer privaten Adresse; mit dem Schalter der Installation auch
  private Ziele ohne Freigabe) zählen je Mandant gegen ein Budget von höchstens 600 je Stunde
  (`RESTOW_DB_HEALTH_PUBLIC_CHECKS_PER_TENANT_HOUR`, gezählt aus den Prüfungen der letzten Stunde);
  ist es aufgebraucht, warten die fälligen Prüfungen dieses Mandanten, die Erreichbarkeit wird
  nach drei Intervallen "unbekannt", ein Alarm kommt daraus nicht. Netzschutz wie beim Test
  (Adresse vor dem Verbinden, geprüfte Namensauflösung): private Adressen nur mit dem Schalter der Installation
  oder genau die Adressen der Freigabe (eine Freigabe ohne Adressen erreicht keine; der Worker ist
  nie ein Provider-Admin), nie der Ort von Restows eigener Datenbank, aus den Datenbank-URLs des
  Workers gelesen (@restow/core `databaseUrlTargets`). Ist dieser Ort nicht zu ermitteln, warten
  die Prüfungen des Servers (keine Probe, die Erreichbarkeit wird "unbekannt"), statt
  ungeschützt zu laufen.
- **Agent als Ausführer:** Der Heartbeat gibt höchstens alle 4 Minuten eine gebündelte Aufgabe
  `db_health` für alle eingeschalteten Verbindungen des Agenten. Der Agent holt deren Prüfungen
  genau einmal mit den Zugangsdaten (`GET /agent/v1/databases/health/:taskId`), prüft jede
  Verbindung zu ihrem Termin und dann in ihrem Intervall, bis das Fenster der Aufgabe endet
  (6 Minuten, etwas länger als der Heartbeat) oder die nächste Aufgabe sie ablöst, und schickt
  jede Prüfung sofort (`POST …/:taskId/samples`). Der Server nimmt nur Verbindungen der Aufgabe in
  ihrem Fenster an, je Verbindung höchstens so viele Prüfungen, wie das Fenster im Intervall
  erlaubt (aufgerundet Fenster/Intervall plus eine, beim Abholen in der Aufgabe festgehalten und
  über alle Meldungen der Aufgabe gezählt), keine näher als ein halbes Intervall an einer anderen
  Prüfung der Verbindung (auch einer des Servers) und je Zeitpunkt eine. Was darüber hinausgeht,
  wird verworfen, nicht gespeichert: Ein Agent kann den Verlauf nicht fluten und keinen Alarm
  erzwingen. Die Zugangsdaten einer Verbindung werden je Meldung einmal geöffnet (zum Bereinigen
  der Meldungen). So hält der Agent Zugangsdaten höchstens 6 Minuten im Speicher.
- **Größe der Meldungen:** Das Ergebnis eines Tests (`POST …/probes/:id/result`) und die
  Prüfungen eines Healthchecks (`POST …/health/:taskId/samples`) dürfen je Anfrage höchstens
  4 MiB groß sein, sonst antwortet die API mit 413 (apps/api `middleware/body-limit.ts`,
  `DATABASE_FACTS_BODY_LIMIT`; Caddy erlaubt dem Agenten-API 16 MiB). Darin passen bis zu 1000
  Datenbanken und die Rechte eines MySQL-Benutzers: `SHOW GRANTS` höchstens 200 Zeilen zu je
  64 KiB und 1 MiB insgesamt (Server und Agent kürzen gleich und melden `grantsTruncated`). Der
  Agent kürzt vor dem Senden, was nicht passt (`api.FitDBProbeResult`): zuerst Rechte-Zeilen von
  hinten (`grantsTruncated`), dann die Größen einer Prüfung; passt es dann noch nicht, meldet er
  einen Fehler ohne Fakten (`db_probe_failed`).
- **Verlauf:** Tabelle `database_health_samples` (Migration `0110_database_health`): eine Zeile je
  Prüfung, nach 14 Tagen eine je Stunde (Summen, Mittel und Extreme, letzte Version, Startzeit,
  Zertifikat, Größen), 400 Tage. Je Verbindung, Zeitpunkt und Auflösung gibt es eine Zeile
  (eindeutiger Index); eine zweimal geschickte Prüfung zählt einmal. Das Zusammenfassen läuft in
  begrenzten Schüben (je Anweisung höchstens 500 Verbindungsstunden bzw. 5000 Stundenzeilen,
  höchstens 10 Schübe je Durchlauf, der Rest im nächsten Durchlauf); eine verspätete Prüfung für
  eine schon zusammengefasste Stunde geht in deren Zeile auf. Die Größen stehen je Datenbankzeile
  und führen `databases.size_bytes` nach.
- **Alarme:** `database.unreachable` (Warnung) nach drei fehlgeschlagenen Prüfungen in Folge,
  einmal je Episode, `database.reachable` (Info) beim ersten Erfolg danach; Gruppe `jobs`, für
  Prüfungen des Servers und des Agenten gleich (`advanceDbHealthState` im Worker, Zustand in
  `database_connections.health`). Eine ausgeschaltete Verbindung wird nicht gemeldet. Gegen
  Flattern und Fluten: Eine Bewertung ändert den Zustand einer Verbindung höchstens einmal (die
  Prüfungen danach bleiben für die nächste, eine Minute später, `evaluatedUntil`); eine Prüfung
  näher als ein halbes Intervall an der zuletzt gezählten wird angesehen, aber nicht gezählt; und
  `database.unreachable` wartet, solange der letzte Alarm dieser Art jünger als 30 Minuten ist.
  Dauert die Störung danach noch an, kommt der Alarm dann (mit dem Beginn der Episode);
  `database.reachable` folgt nur einer gemeldeten Episode. Eine flatternde Datenbank löst so
  höchstens ein Paar je 30 Minuten aus. Je Durchlauf werden höchstens 500 Verbindungen bewertet,
  die Mandanten reihum und je Mandant die mit der ältesten offenen Prüfung zuerst; eine
  zurückgestellte kommt so im nächsten Durchlauf dran, auch wenn mehr Verbindungen jede Minute
  melden.
- **Anzeige:** Liste mit Erreichbarkeit (erreichbar, langsam ab 2 Sekunden, nicht erreichbar,
  unbekannt ohne Prüfung seit drei Intervallen) und dem Band der letzten 24 Stunden;
  Verbindungsseite mit Stand, Band, Verfügbarkeit 24 Stunden/7 Tage/30 Tage, Antwortzeit,
  Verbindungen, Ereignissen und dem Intervall in den Einstellungen; Datenbankseite mit Größe und
  Wachstum je Tag. Die Ereignisse liest der Server aus den neuesten 20.000 Prüfungen des
  Zeitraums (die ältesten fallen weg, nie die neuesten); bei mehr als 14 Tagen stundenweise (eine
  Stunde ohne gute Prüfung ist ausgefallen), höchstens 400 Tage. Nichts davon ist grün. Session-API `GET …/connections/:id/health?from&to` und
  `GET …/:id/health?from&to`, `PATCH …/connections/:id` mit `healthIntervalMinutes`.

### Abweichungen und Grenzen von D2

- **Erreichbar heißt angemeldet:** Eine abgelehnte Anmeldung zählt als fehlgeschlagene Prüfung und
  nach dreien als `database.unreachable` (mit dem Code im Alarm): Für die Sicherung ist die
  Datenbank dann nicht erreichbar.
- **Kein Backoff:** Der Entwurf nennt keinen; eine Verbindung wird auch während einer Störung im
  Intervall geprüft, damit `database.reachable` pünktlich kommt. Gegen Flattern wirken die Regel
  "drei in Folge", die Ruhezeit von 30 Minuten für `database.unreachable` (siehe Alarme) und die
  Drosselung der Benachrichtigungsregeln. Die Ruhezeit verschiebt einen Alarm, sie verschluckt
  keinen, solange die Störung anhält; eine Störung, die innerhalb der Ruhezeit beginnt und endet,
  wird nicht gemeldet.
- **Agent:** Prüfungen laufen höchstens so lange, wie die letzte Aufgabe gilt; ein Agent, der den
  Server nicht erreicht, prüft nach 6 Minuten nicht weiter (die Verbindung wird "unbekannt",
  nicht "nicht erreichbar", und es kommt kein Alarm: Das meldet `db_runner_offline`). Prüfungen,
  die eine neue Aufgabe abbricht, werden nicht gemeldet.
- **Matrix:** Die Benachrichtigungsmatrix zeigt `database.*` direkt nach `endpoint.sql_*` in der
  Gruppe "Läufe", ohne eigene Überschrift "Datenbanken" (die Gruppen sind fest); die Alarme der
  Bewertung (`database.red`, `database.recovered`, `database.overdue`) kommen mit D6.
- **Point-in-Time:** Rückstand und zurückgehaltenes WAL misst der Healthcheck mit P1/P2.
- **Datenbanken:** Der Healthcheck legt keine Datenbankzeilen an und markiert keine als gelöscht;
  das bleibt beim Test und ab D3 bei den Läufen.

### D3 (Entscheidungen, November 2026)

Lucas Flores hat für D3 entschieden (PostgreSQL: Sicherung, Restore, Download):

- **O1 Netzschutz der Programme: Relais im Ausführer.** `pg_dump`, `pg_dumpall` und `pg_restore`
  (libpq) lösen Namen selbst auf und können keinen Fingerabdruck festhalten. Darum baut der
  Ausführer (Worker in TypeScript, Agent in Go) die Verbindung mit dem gehärteten Client aus D1
  auf: alle Prüfungen der Adresse (privat nur mit Freigabe, nie Restows eigene Datenbank,
  geprüfte Namensauflösung), TLS-Aushandlung und Vergleich des bestätigten Fingerabdrucks, bevor
  etwas von der Anmeldung gesendet ist. Danach reicht er die Bytes an das Programm über einen
  eigenen Unix-Socket in einem Verzeichnis mit 0700 durch; das Programm verbindet sich dort mit
  `sslmode=disable` (der lokale Weg verlässt den Ausführer nicht). Das Kennwort bekommt es über
  eine `PGPASSFILE` mit 0600 in einem Verzeichnis im Arbeitsspeicher. Das Relais ist begrenzt:
  eine Frist, kein unbegrenztes Puffern (Gegendruck), es schließt, sobald eine Seite schließt,
  nimmt genau eine Verbindung an und löscht den Socket danach.
- **O2 Programme.** Das Worker-Image bringt `pg_dump`, `pg_dumpall` und `pg_restore` der
  neuesten Hauptversion aus dem Paketarchiv von postgresql.org mit (festgelegter Schlüssel). Der
  Agent nimmt in D3 nur Programme, die auf dem Rechner liegen (die neueste Hauptversion, die
  mindestens so neu ist wie der Server), sonst `db_tool_missing` bzw. `db_tool_too_old` mit
  Anleitung; das Paket `restow-agent-dbtools` kommt mit D7.
- **O3 Restore immer in eine neue Datenbank:** `CREATE DATABASE <neu> TEMPLATE template0`, dann
  `pg_restore --exit-on-error --no-owner --no-privileges`. Rollen, Besitzer und Rechte stellt der
  Administrator nach der Anleitung des Downloads selbst her. Scheitert das Einspielen mittendrin,
  löscht Restow nur die Datenbank, die dieser Lauf angelegt hat, erkannt an Name und OID, die
  der Lauf festhält (nie über ein Muster). Abgelehnt wird, wenn `CREATEDB` fehlt
  (`db_permission_missing`) oder der Name schon vergeben ist (`db_restore_name_taken`). Der Name
  hat höchstens 63 Bytes, Vorgabe `<name>_restored_<UTC-Zeit>`.
- **Weiter:** eine Migration `0111` mit `database_runs` (Lauf: Sicherung oder Restore, Status,
  Ausführer, Zeiten, Fehler, einmaliges Zugangsdatenpaket) und `database_backups`, Aufgaben
  `db_backup` und `db_restore`; je Verbindung ein Repository `db/<verbindung>` mit eigenem
  restic-Kennwort; der Agent schreibt über eine eigene REST-Route nur anhängend; die Aufbewahrung
  entscheidet der Server (wie bei den Rechnern); im Worker ein Einstieg `db-stream` mit fester
  Argumentliste; der Download liest den Dump aus dem Repository, die Restore-Anleitung ist Text
  ohne Geheimnis. Keine neuen Alarme in D3 (die der Bewertung kommen mit D6); nach der ersten
  Sicherung ist eine Datenbank "ungeprüft".

### D3 (umgesetzt)

- **Relais** (O1): packages/core `databases/relay.ts` (Worker) und agent `internal/dbrun`
  (Agent). Die Verbindung öffnet der gehärtete Client aus D1 (`openPinnedPostgres` bzw.
  `dbprobe.OpenPinned`), dann reicht ein Unix-Socket (Verzeichnis 0700 in `/dev/shm`, Socket
  0600, genau ein Client, danach sofort gelöscht) die Bytes an das Programm durch, mit Gegendruck
  bzw. festen Puffern, Ende mit jeder Seite, nach 10 Minuten Leerlauf, ohne Client nach 60
  Sekunden und spätestens nach 12 Stunden. Während der Anmeldung bietet das Relais dem Programm
  SCRAM ohne Kanalbindung an: libpq lehnt `SCRAM-SHA-256-PLUS` auf einem Socket ohne TLS ab; das
  Zertifikat hält das Relais fest. Das Programm bekommt eine eigene Umgebung (Socket, Benutzer,
  `PGPASSFILE`), keine Variable des Workers oder Agenten. Die erste Verbindung eines Laufs prüft
  die Instanz; jede weitere (Relais, eigene Anweisungen) geht an genau die Adresse, die sie
  erreicht hat, nach denselben Regeln geprüft, nie an das, was der Name inzwischen auflöst
  (`db_instance_changed`). Was ein abgebrochener Lauf in `/dev/shm` liegen ließ
  (`restow-db-*`, `restow-pg-relay-*`, nur eigene, älter als jede Laufzeit), räumen Worker beim
  Start und Agent bei jedem Lauf weg.
- **Programme** (O2): Worker-Image mit `postgresql-client-18` aus dem PGDG-Archiv, Schlüssel im
  Repository (`scripts/docker/pgdg-ACCC4CF8.asc`), Fingerabdruck beim Bau geprüft; die Schicht
  ist unkomprimiert etwa 74 MB groß, davon etwa 47 MB Perl (Abhängigkeit von
  `postgresql-client-common`). Der Bau verlangt genau einen Schlüssel ohne Unterschlüssel in der
  Datei. Der Agent sucht die Programme in `/usr/lib/postgresql/*/bin`, `/usr/pgsql-*/bin`,
  Homebrew und `PATH`, startet aber nur solche, deren Datei und jeder Ordner darüber root gehören
  (Windows: nur SYSTEM, Administratoren und TrustedInstaller dürfen sie ändern) und für Gruppe und
  andere nicht beschreibbar sind, auch nicht für `--version`; übersprungene nennt
  `db_tool_missing` mit Grund. Gestartet wird immer der geprüfte, aufgelöste Pfad, nie der Name
  über einen Link, und vor jedem Start wird er erneut geprüft. Einen eigens konfigurierten Pfad
  gibt es in D3 nicht.
- **Agent unter Windows** (E7): Sicherung und Wiederherstellung von PostgreSQL (und später MySQL)
  durch einen Agenten unter Windows kommen später. Ein solcher Agent bleibt als Ausführer für
  Test und Healthchecks wählbar; der Worker plant für ihn keine Sicherung, "Jetzt sichern" und
  ein Restore auf eine solche Verbindung werden mit `database-platform-unsupported` abgelehnt, die
  Verbindung trägt den Hinweis `db_platform_unsupported`, und die Seite bietet die Aktionen nicht
  an. Der Agent selbst lehnt einen Lauf unter Windows mit `db_platform_unsupported` ab, bevor er
  irgendetwas öffnet (Socket-Ordner und Kennwortdatei sind dort nicht über Unix-Rechte geschützt).
- **Sicherung:** Planung im Worker (eine Minute, Zeitplan der Verbindung, mindestens 15 Minuten,
  `db_run_overlap`), Läufe des Servers in der Queue `db` (`DB_CONCURRENCY`, Vorgabe 2), Läufe eines
  Agenten als Aufgabe `db_backup`. Je Lauf: Instanz über die festgehaltene Verbindung prüfen
  (bestätigte Instanz, nie Restows eigene), Datenbankzeilen nachführen, je ausgewählter
  Datenbank `restic backup --stdin-from-command --stdin-filename postgresql/<name>.pgdump` mit
  `db-stream` (Worker: `apps/worker databases/db-stream.ts`, Agent: `restow-agent db-stream`),
  dazu `postgresql/globals.sql` aus `pg_dumpall --globals-only` (ohne Kennwort-Hashes, wenn
  `pg_authid` nicht lesbar ist). `postgres` wird übersprungen, wenn es leer ist
  (`db_database_empty`). Objekte zählt `pg_restore --list` aus demselben Datenstrom.
- **Repository:** `db/<verbindung>/` auf dem primären Speicherziel des Mandanten, Kennwort im
  Geheimnisspeicher (`database_repository`), `restic init` einmal (Worker bzw. API beim Abruf
  eines Agenten-Laufs). Agenten schreiben über `/agent/db/restic/:connectionId` mit dem Token des
  Laufs, nur für eine Sicherung und nur anhängend. Jeder Snapshot trägt `restow-db-run=<lauf>`.
- **Bericht eines Agenten:** Der Server trägt eine gemeldete Sicherung nur ein, wenn er sie im
  Repository der Verbindung findet: volle Snapshot-ID (64 Zeichen, nie ein Präfix, das restic als
  jeden passenden Snapshot läse), Host `restow-db`, Tags dieser Verbindung und dieses Laufs,
  genau die gemeldete Datei, Zeit im Lauf, eine Datenbank der gemeldeten Instanz. Höchstens eine
  Sicherung je Datenbank und eine der globalen Objekte je Lauf. Die Zeiten sind die des Servers
  (die des Snapshots, begrenzt auf Beginn des Laufs und jetzt). Was nicht passt, wird nicht
  eingetragen (`db_snapshot_failed`, Lauf `partial` oder `failed`).
- **Ausführer gewechselt:** Wechselt eine Verbindung den Ausführer, scheitern ihre wartenden und
  laufenden Läufe sofort (`db_run_failed`, Token gelöscht); beim Abruf prüft die API außerdem, dass
  der Agent die Verbindung noch ausführt und sie eingeschaltet ist.
- **Aufbewahrung:** einmal am Tag je Verbindung durch den Worker (`retention_checked_at`, die am
  längsten ungeprüfte zuerst, die Mandanten im Wechsel, höchstens 20 je Durchlauf), je Datenbank
  und für die globalen Objekte getrennt, nach den vom Server eingetragenen Zeiten; vergessen wird
  nur mit voller ID und nur, was das Repository für diese Verbindung führt (`pruned`), danach
  `restic prune`. Beides läuft unter dem Löschdurchgang
  `database_retention` (storage/deletion-guard.ts): im Restore-Modus nichts, auf nur einmal
  beschreibbarem Primärziel und während einer Speicher-Migration ("move") ebenfalls nicht; was
  Object Lock oder die Löschverzögerung zurückhält, wird für die Verlängerung vermerkt.
- **Restore** (O3): `POST /api/v1/databases/:id/restore` (Administratoren, auditiert) mit Sicherung,
  Zielverbindung derselben Engine und Name; der Ausführer des Ziels führt ihn aus. Vor dem
  Anlegen: Rechte (`CREATEDB`), Name frei; der SHA-256 des Datenstroms wird mit der Sicherung
  verglichen (`db_backup_mismatch`). Namen ohne Steuerzeichen; SQL-Literale stehen in der Form
  `E'…'` und bedeuten mit und ohne `standard_conforming_strings` dasselbe. Ein Agent bekommt für
  einen Restore weder Repository noch Snapshot-ID: Er liest die eine Datei über
  `GET /agent/v1/databases/runs/:runId/dump`, die der Server aus dem Repository der Quelle
  streamt. Bei einem Restore auf eine andere Verbindung erhält der Agent des Ziels damit den
  Inhalt dieser einen Sicherung, nie die übrigen Sicherungen der Quelle; der Dialog sagt das.
  Der Abruf zählt gegen die gleichzeitigen Downloads (429, der Agent fragt bis zu zehnmal im
  Abstand von 30 Sekunden erneut, bevor Daten flossen). Restows eigene Sitzungen melden sich mit
  `client_encoding=UTF8` an, damit ein `E'…'`-Literal nie auf eine reine Client-Kodierung mit
  Mehrbytezeichen (SJIS, BIG5, GBK) trifft.
- **Download und Anleitung:** `GET …/:id/backups/:backupId/download` liest den Dump der Datenbank
  aus dem Repository (auditiert, Wiederherstellungsbediener dürfen ihn), ohne Länge (die Größe
  meldete der Ausführer), höchstens zwei Downloads je Mandant und vier insgesamt zugleich (sonst
  429). `…/restore-guide` ist Text mit `createdb`- und `pg_restore`-Befehlen, ohne Geheimnis,
  Dateiname wie beim Download (nur `[A-Za-z0-9._-]`) und jedes Wort in einfachen Anführungszeichen.
  Die Datenbankseite zeigt die Sicherungen mit diesen Aktionen.
- **Globale Objekte** (Entscheidung nach der Prüfung, November 2026): Die Kennwort-Hashes der
  Rollen bleiben in der Sicherung (verschlüsseltes Repository, für die Wiederherstellung nach einem
  Totalausfall nötig). `globals.sql` gibt es nur über
  `GET /api/v1/databases/connections/:id/globals` und `…/globals/:backupId/download`, nur für
  Administratoren des Mandanten bzw. des Anbieterteams, protokolliert als
  `database_connection.globals_downloaded`; die Seite zeigt sie nur ihnen. Der Download einer
  Datenbank liefert nie die globalen Objekte.
- **Bewertung:** Mit einer Sicherung ist eine Datenbank "ungeprüft" (`unverified`), bis D6 prüft.

### Abweichungen und Grenzen von D3

- **Aufbewahrung:** die Vorgabe der Rechner (30 Tage, 12 Wochen, 12 Monate); eine Regel je
  Verbindung (`retention_policy_id`) wird noch nicht gelesen.
- **Speicherziel:** nur das primäre Ziel; Kopie-Ziele und verschobene Repositories behandeln die
  Datenbank-Repositories noch nicht wie die der Freigaben (D7). Haltepunkte aus Verdachtsfällen
  gibt es für Datenbanken noch nicht.
- **Download im Browser:** die Datei wird im Speicher des Browsers gesammelt, bevor sie gespeichert
  wird; sehr große Dumps besser über die Anleitung und einen Restore holen.
- **Agent ohne Programme:** ohne `pg_dump` auf dem Rechner scheitert der Lauf mit
  `db_tool_missing`; das Paket `restow-agent-dbtools` kommt mit D7.
- **Test des Agenten gegen echtes PostgreSQL:** läuft nur mit `RESTOW_TEST_DATABASE_TLS_URL`, die der
  Job agent nicht setzt; dieselben Wege belegen die Suiten von Worker und API gegen den TLS-Server
  der CI.
- **Globale Objekte:** werden gesichert, aber nicht automatisch eingespielt (O3).

### D4 (Entscheidungen, November 2026)

Lucas Flores hat für D4 entschieden (MySQL und MariaDB: Sicherung, Restore unter neuem Namen und
auf eine andere Verbindung, Download mit Anleitung), jeweils wie vorgeschlagen:

- **M1 Relais mit Anmeldefilter (durchreichend).** TLS beginnt bei MySQL im Protokoll: Der Server
  begrüßt, der Client antwortet mit einer SSLRequest, dann TLS, dann das Anmeldepaket. Der
  Ausführer öffnet die Verbindung mit dem gehärteten Client aus D1 (Adressprüfung, Freigabe, erste
  Adresse des Laufs, TLS und bestätigter Fingerabdruck, alles vor der Anmeldung) und reicht dem
  Programm über den Unix-Socket des Relais (0700/0600, ein Client, wie D3) die **ursprüngliche
  Begrüßung** mit gelöschten Schaltern für TLS und Kompression. Bis zum OK oder Fehler der
  Anmeldung setzt das Relais die Paketnummern beider Richtungen neu (es hat die SSLRequest
  selbst gesendet) und im Anmeldepaket des Programms den TLS-Schalter; danach fließen die Bytes
  unverändert. Das Programm meldet sich selbst an, mit jedem Verfahren, das es kennt
  (`mysql_native_password`, `caching_sha2_password`, MariaDB `client_ed25519`). Über einen
  Unix-Socket sendet es für die volle Anmeldung von `caching_sha2_password` das Kennwort im
  Klartext; mit TLS nach oben reicht das Relais es im TLS weiter. **Ohne TLS nach oben** (nur über
  einen Agenten mit "unverschlüsselt verbinden") beendet das Relais genau diesen Schritt mit
  `db_tls_missing` und dem Hinweis, TLS zu verwenden (geändert nach der Prüfung von D4, siehe
  "D4 (umgesetzt)"); jedes andere Verfahren, das dann Klartext verlangen würde
  (`mysql_clear_password`, `sha256_password`, PAM, GSSAPI), beendet das Relais vor der Weitergabe
  mit `db_auth_unsupported`. Begrenzt wie der Filter von PostgreSQL (64 KiB je Nachricht, Frist).
  Die Programme verbinden sich mit `--protocol=SOCKET --socket=<relais>`; Benutzer und Kennwort
  stehen in der Optionsdatei (3.2).
- **M2 Programme aus den Quellen der Hersteller, festgelegt.** Worker-Image: MariaDB-Client aus
  Debian, wenn das Basis-Image 11.8 hat, sonst aus dem apt-Archiv von MariaDB mit festgelegtem
  Schlüssel (genau ein Schlüssel, wie PGDG); MySQL 8.4 aus den "minimal"-Archiven von Oracle für
  amd64 und arm64, festgelegt über SHA-256 und geprüft gegen einen mitgelieferten Schlüssel von
  Oracle, davon nur `mysqldump`, `mysql` und `mysqlbinlog`. Größe messen, Lizenzen in die
  Drittanbieter-Hinweise (eigenständige Programme). **Regel nach Familie:** nie über die Familie
  hinweg (ein MySQL-Dump nie mit dem Client von MariaDB und umgekehrt); MySQL: Client 8.4 oder
  neuer und mindestens die Version des Servers; MariaDB: der neueste vorhandene Client; sonst
  `db_tool_missing` bzw. `db_tool_too_old`. Die Familie erkennt Restow an `--version` des
  aufgelösten Programms (auf MariaDB-Rechnern ist `mysqldump` ein Link auf `mariadb-dump`).
  Agent: nur vertrauenswürdige Programme des Rechners (wie D3), nicht unter Windows (E7), das Paket
  `restow-agent-dbtools` mit D7.
- **M3 Restore.** Immer in ein neues Schema: `CREATE DATABASE` mit Zeichensatz und Sortierung
  des Quellschemas (beim Sichern festgehalten, denn ein Dump ohne `--databases` trägt kein
  `CREATE DATABASE`), dann der Client `mysql` bzw. `mariadb` mit `--database=<neu>`, Abbruch beim
  ersten Fehler (kein `--force`), `--default-character-set=utf8mb4`, großes
  `--max-allowed-packet`. Name: 1 bis 64 Zeichen, keine Steuerzeichen, kein Leerzeichen am Ende,
  nichts außerhalb der BMP; Vorgabe `<name>_restored_<UTC-Zeit>`; bei `lower_case_table_names`
  ungleich 0 gilt ein Name ohne Rücksicht auf Groß- und Kleinschreibung als vergeben.
  Bezeichner stehen in Backticks; Zeichenkettenliterale verwendet Restow nicht (ihre Bedeutung
  hängt an `NO_BACKSLASH_ESCAPES`), Namen vergleicht der Code. **Aufräumen ohne OID:** direkt
  nach `CREATE DATABASE` legt der Lauf die Markierungstabelle `__restow_run_<id>` an; scheitert er,
  löscht er nur ein Schema dieses Namens, das noch seine Markierung trägt, und nach Erfolg die
  Markierung. **DEFINER:** Beim Einspielen (nie im Download) entfernt ein strenger Filter im
  Datenstrom die `DEFINER`-Klauseln aus genau den DDL-Formen, die die Dump-Programme schreiben
  (`/*!50013 DEFINER=… */`, `/*!50017 …*/`, `/*!50117 …*/`, `CREATE DEFINER=…`), nur am Anfang
  einer Anweisung und nie in einer `INSERT`-Zeile; die Objekte gehören dann dem einspielenden
  Benutzer, die Anleitung beschreibt das Einspielen mit den ursprünglichen Besitzern.
  **Ereignisse** des neuen Schemas schaltet der Lauf danach ab (`ALTER EVENT … DISABLE`), damit
  eine Kopie keine Aufträge ausführt; der Lauf zeigt das. **GTID/Binlog:** MySQL mit
  `--set-gtid-purged=OFF`, MariaDB ohne `--gtid`/`--master-data` (das ist P2); kein
  `SQL_LOG_BIN=0`. **Benutzer und Rechte** einmal je Instanz als Gegenstück zu den globalen
  Objekten von D3, nur für Administratoren herunterzuladen und nie automatisch eingespielt:
  MariaDB `mariadb-dump --system=users`, MySQL von Restows eigenem Client erzeugt (`SHOW CREATE
  USER`, `SHOW GRANTS`, mit höheren Grenzen als eine Prüfung).
- **M4 Konsistenz.** `--single-transaction --quick`, keine globale Sperre. Vor dem Dump liest der
  Lauf die Engines der Tabellen; nicht transaktionale (MyISAM, Aria, MEMORY) meldet er als
  Hinweis `db_nontransactional_tables` mit den Namen (begrenzt). Der Objektzähler zählt nur
  Zeilenanfänge von Anweisungen in den Formen der Dump-Programme (`CREATE TABLE`, `VIEW`,
  `PROCEDURE`, `FUNCTION`, `TRIGGER`, `EVENT`), nie in Daten oder im Körper einer Routine.
- **CI:** echte Server MySQL 8.4 und 8.0, MariaDB 11.8 und 10.6 mit TLS als Container (wie
  `start-postgres-tls.sh`), mit einem Wächter wie für PostgreSQL, damit die Suiten in der CI nicht
  still übersprungen werden.

### D4 (umgesetzt)

- **Relais** (M1): `openMysqlRelay` in packages/core `databases/relay.ts` (Worker) und
  `OpenMysqlRelay` in agent `internal/dbrun` (Agent), auf demselben Kern wie das Relais von D3
  (Socket 0700/0600 in `/dev/shm`, ein Client, Fristen). Die Verbindung zum Server öffnet das
  Relais erst, wenn sich das Programm mit dem Socket verbunden hat (ein Server beendet eine
  Verbindung ohne Anmeldung nach `connect_timeout`, Vorgabe 10 Sekunden), mit
  `openPinnedMysql` bzw. `dbprobe.OpenPinnedMysql` (Adressregeln, erste Adresse des Laufs, Engine
  aus der Begrüßung, `db_engine_changed`, `db_tls_missing`); was den Server ablehnt, beendet das
  Relais mit diesem Grund. Die SSLRequest baut das Relais aus den
  ersten 32 Bytes des Anmeldepakets des Programms: MySQL und MariaDB behalten die Fähigkeiten der
  SSLRequest für die ganze Sitzung, eine eigene SSLRequest mit anderen Schaltern (etwa ohne
  `CLIENT_DEPRECATE_EOF`) brächte das Programm aus dem Tritt. Erst danach beginnt TLS mit dem
  bestätigten Fingerabdruck; ein anderes Zertifikat beendet das Relais mit `db_tls_changed`, bevor
  das Anmeldepaket gesendet ist. Eine SSLRequest des Programms selbst, Kompression und
  `mysql_clear_password` lehnt das Relais ab. Ohne TLS nach oben endet die volle Anmeldung von
  `caching_sha2_password` mit `db_tls_missing`: wie der Client von MySQL ohne
  `--get-server-public-key` holt das Relais den RSA-Schlüssel des Servers nicht über eine
  unverschlüsselte Verbindung (die schnelle Anmeldung mit dem Cache des Servers und
  `mysql_native_password` gehen). In Begrüßung und Anmeldepaket löscht das Relais
  `CLIENT_LOCAL_FILES`.
- **Programme** (M2): MariaDB 11.8 aus dem Archiv von MariaDB (`deb.mariadb.org/11.8`, Schlüssel
  `scripts/docker/mariadb-C74CD1D8.asc`, Fingerabdruck beim Bau geprüft), weil das Basis-Image
  (`node:22-slim`, Debian bookworm) 10.11 bringt; der Bau nimmt Debians Paket, sobald die Basis
  11.8 hat. MySQL 8.4.13 aus Oracles Archiven nach `/opt/mysql` (nur `mysqldump`, `mysql`,
  `mysqlbinlog`, die OpenSSL-Bibliotheken unter `lib/private`, Oracles Lizenzdatei), Archiv über
  SHA-256 festgelegt, Signatur mit `gpgv` gegen `scripts/docker/mysql-A8D3785C.asc` geprüft
  (genau ein Schlüssel, dessen Unterschlüssel nur verschlüsselt; eine Signatur gilt auch nach
  Ablauf des Schlüssels, `EXPKEYSIG`, damit alte Stände baubar bleiben). Gemessen (amd64,
  unkomprimiert): MariaDB-Schicht 87 MB (davon etwa 47 MB Perl, eine Abhängigkeit von
  `mariadb-client`), MySQL 33 MB, zusammen etwa 120 MB je Anwendungs-Image. Die CI prüft im Image
  die Versionen und dass in `/opt/mysql/bin` nur die drei Programme liegen. Die Wahl nach Familie
  und Version (`chooseMysqlTools`, `ChooseMysqlTools`) sucht in `/opt/mysql/bin` und `/usr/bin`
  (Agent zusätzlich Homebrew, `/usr/local/mysql/bin` und `PATH`), nur vertrauenswürdige Dateien
  wie D3.
- **Anmeldung der Programme:** Benutzer, Kennwort, Socket und `protocol=SOCKET` stehen in einer
  Optionsdatei (0600, im privaten Ordner des Laufs), die das Programm als erstes Argument
  bekommt; `HOME` ist derselbe Ordner. Die Gruppe `[mysql]` der Datei setzt `local-infile=0`
  für den Client des Restores (`mysql` und `mariadb` lesen sie); die Dump-Programme haben diese
  Option nicht und verweigern eine Anfrage des Servers nach einer lokalen Datei (geprüft mit
  `mysqldump` 8.4 und `mariadb-dump` 10.11 gegen einen Testserver). Feste Argumentlisten: `mysqlDumpArgs`,
  `mariadbUsersArgs`, `mysqlRestoreArgs` (packages/core `databases/mysql-tools.ts`, gleich im
  Agenten).
- **Sicherung** (M3, M4): je ausgewähltes Schema `<engine>/<name>.sql` mit
  `--single-transaction --quick --routines --events --triggers --hex-blob
  --default-character-set=utf8mb4 --no-tablespaces --skip-add-locks`, bei MySQL zusätzlich
  `--set-gtid-purged=OFF --column-statistics=0`; die Schemas `mysql`, `sys`,
  `information_schema` und `performance_schema` nie. Zeichensatz und Sortierung des Schemas stehen
  an der Sicherung (`database_backups.engine_options`, Migration 0112). Nicht transaktionale
  Tabellen meldet der Lauf als `db_nontransactional_tables` (höchstens 20 Namen und die Zahl der
  übrigen). Benutzer und Rechte einmal je Instanz als `<engine>/users.sql`: MariaDB mit
  `mariadb-dump --system=users`, MySQL aus `SHOW CREATE USER` und `SHOW GRANTS` über Restows
  eigenen Client (Werte bis 1 MiB, bis 100 000 Zeilen); fehlt das Recht dazu, ist das ein Hinweis
  (`db_permission_missing`), kein Fehler der Sicherung. Instanzen: MySQL an `server_uuid`,
  MariaDB an `server_id` und `datadir`; Schemas haben keine OID.
- **Restore** (M3): wie entschieden, mit der Markierungstabelle `__restow_run_<12 Zeichen der
  Lauf-ID>`. Fehler beim Anlegen: 1007 ist `db_restore_name_taken`, 1044 und 1227
  `db_permission_missing`; bricht der Client ab, ist ein Fehler 1044, 1142, 1227, 1370 oder 1419
  (Routine oder Trigger bei eingeschaltetem Binärlog ohne `SUPER` und ohne
  `log_bin_trust_function_creators`) ebenfalls `db_permission_missing`. **Ereignisse** legt der
  Restore nie eingeschaltet an: der Filter setzt im Kopf jedes Ereignisses jedes `ENABLE` vor
  `DO` (außerhalb von Anführungszeichen) auf `DISABLE` und fügt `DISABLE` ein, wo der Kopf keinen
  Zustand nennt; `event_scheduler` ist bei MySQL 8 eingeschaltet, ein eingeschaltetes Ereignis
  liefe sonst schon vor dem Abschalten am Ende mit den Rechten des einspielenden Benutzers. Das
  Abschalten am Ende bleibt als zweite Sicherung. **Lange Kopfzeilen:** eine Zeile über 64 KiB
  beurteilt der Filter an ihren ersten 64 KiB + 1 Byte, wie auch immer die Blöcke fallen; ist sie
  der Kopf einer Routine, eines Triggers, eines Ereignisses oder die DEFINER-Zeile einer Sicht,
  muss die Form darin vollständig sein und wird darin umgeschrieben, sonst bricht der Restore
  mit `db_restore_unchecked` ab (der Client wird beendet, bevor er Gehaltenes ausführt, und das
  Schema des Laufs gelöscht); dasselbe gilt für einen Ereigniskopf, in dem `DO` nicht zu finden
  ist. **Unbekannte Formen:** beginnt eine Anweisung mit `CREATE ` (außer `CREATE TABLE` und
  `CREATE SEQUENCE`), `/*!50003 CREATE*/`, `/*!50106 CREATE*/` oder `/*!50013 ` und passt auf keine
  Form der Dump-Programme, bricht der Restore ebenso mit `db_restore_unchecked` ab. Bekannt sind
  auch die Formen mit doppelten Anführungszeichen, die beide Programme für Objekte schreiben, die
  unter `ANSI_QUOTES` angelegt wurden (`DEFINER="root"@"localhost"`), und MariaDBs Pakete
  (`PACKAGE`, `PACKAGE BODY`, sql_mode `ORACLE`); geprüft an Dumps von mysqldump 8.4 und
  mariadb-dump 11.8 und 10.6. Wörter im Kopf eines Ereignisses liest der Filter wie MySQL
  unquotierte Namen, auch mit einer Ziffer am Anfang (`1DO` ist kein `DO`). Der Lauf meldet
  `definersRemoved`, `eventsDisabled` und `definerRights`: wie viele Objekte
  mit den Rechten ihres Definers laufen (Routinen und Sichten mit `SQL SECURITY DEFINER`,
  Trigger, Ereignisse), nach dem Restore also mit denen des einspielenden Benutzers. Restow
  empfiehlt deshalb für Restores einen eigenen Benutzer mit genau den Rechten der Prüfung und
  des Restores (3.2), keinen Administrator; die Anleitung sagt das ebenso.
- **Rechte-Matrix** (3.2): Sicherung auf MySQL ab 8.0.20 zusätzlich `SHOW_ROUTINE`, das auch ein
  globales `SELECT` oder `CREATE ROUTINE`, `ALTER ROUTINE` oder `EXECUTE` am Ort der Routine
  ersetzt; Prüfung und Restore zusätzlich `CREATE VIEW`, `SHOW VIEW`, `TRIGGER`, `EVENT`.
- **Download, Anleitung, Seite:** wie D3; die Anleitung nennt `CREATE DATABASE` mit Zeichensatz
  und Sortierung, den Client mit `--database --binary-mode` und ohne seine Befehle, die das
  Dateisystem erreichen (MySQL `--skip-system-command` ab Client 8.4.3, MariaDB `--sandbox` ab
  10.6.18, 10.11.8 und 11.4.2), die Definer mit der Empfehlung eines eigenen Restore-Benutzers
  und das Abschalten der Ereignisse. Die
  Seite schlägt den Namen nach den Regeln von M3 vor und bietet `users.sql` wie `globals.sql`
  nur Administratoren an.
- **CI:** `scripts/ci/start-mysql-tls.sh` startet MySQL 8.4 und 8.0, MariaDB 11.8 und 10.6 mit
  einem Wegwerf-Zertifikat, `scripts/ci/install-mysql-tools.sh` legt dasselbe MySQL-Archiv wie
  das Image nach `/opt/mysql` und den MariaDB-Client der Distribution auf den Runner; der Wächter
  `scripts/ci/assert-pg-suites.mjs` verlangt die vier Variablen, sobald eine Suite sie liest.

### Abweichungen und Grenzen von D4

- **`--defaults-file` statt `--defaults-extra-file`:** Restow übergibt die Optionsdatei mit
  `--defaults-file`, damit das Programm keine andere liest (`/etc/my.cnf`, `~/.my.cnf` des
  Dienstkontos könnten `host`, `ssl-*` oder `init-command` setzen). Entschieden war
  `--defaults-extra-file`; Zweck (Kennwort nie in Argumenten oder Umgebung) und Ort (erstes
  Argument, 0600, RAM-Ordner) sind dieselben.
- **TLS erst mit der Anmeldung:** Die Entscheidung beschreibt eine eigene SSLRequest des Relais
  vor der Begrüßung an das Programm. Umgesetzt wird sie aus dem Anmeldepaket des Programms
  gebaut (siehe oben); die Begrüßung an das Programm ist die ursprüngliche, das Zertifikat wird
  vor dem Anmeldepaket geprüft.
- **arm64:** Oracle bietet für MySQL 8.4 kein "minimal"-Archiv für aarch64 an; der Bau für arm64
  lädt das volle Archiv derselben Version (etwa 820 MB, festgelegt und signiert wie amd64) und
  übernimmt dieselben Dateien. Deren Symbole entfernt der Bau (`strip --strip-unneeded`, die
  dynamischen Symbole bleiben): die fünf Dateien von 8.4.13 schrumpfen von 57,5 MB auf 35,1 MB.
  Die Programme von amd64 bleiben unverändert wie im Archiv. Lokal ist nur amd64 gebaut.
- **Quelltext der GPL-Programme:** Die Clients von MySQL und MariaDB stehen unter der GPL 2.0.
  Jedes Release trägt ihren Quelltext als Anhang (`restow-db-clients_<v>_sources.tar` mit
  `restow-db-clients_<v>_sources.txt`: Name, Version, Bezugsquelle), genau in den Versionen der
  Images: `scripts/docker/db-client-sources.sh` liest `/opt/mysql/VERSION` (vom Bau aus dem
  Ordnernamen des Archivs geschrieben) und die Pakete der Quelle `mariadb` aus dem dpkg-Status
  aller vier Anwendungs-Images, ohne sie zu starten. MySQL kommt als Quellarchiv von Oracle mit
  Signatur (geprüft gegen denselben Schlüssel wie die Programme), MariaDB aus Debian als
  Debian-Quellpaket (`apt-get source`, von apt gegen die Signatur des Archivs geprüft), aus
  MariaDBs Archiv als Quellarchiv des Release mit Signatur (deb.mariadb.org führt keine
  Quellpakete). Für die Datenbank-Werkzeuge der Agenten (D7) gilt dasselbe, sobald sie
  ausgeliefert werden.
- **Objekte im Körper:** Sichten, Routinen und Trigger, deren Körper das Quellschema mit Namen
  nennen, zeigen nach einem Restore weiter auf das Quellschema (der Dump schreibt Namen so, wie
  sie definiert wurden).
- **Test des Agenten gegen echte Server:** `mysql_run_pg_test.go` läuft nur mit den vier
  Variablen, die der Job agent nicht setzt (wie D3); lokal bestanden gegen MySQL 8.4 und 8.0,
  MariaDB 11.8, 10.11 und 10.6.
- **Benutzer und Rechte:** werden gesichert, nie eingespielt; für MySQL nur, wenn der Benutzer
  `mysql.user` lesen darf (sonst der Hinweis `db_permission_missing`), mit den Kennwort-Hashes als
  Hex (`print_identified_with_as_hex`, MySQL ab 8.0.17), damit die Datei Text bleibt.

### D5 (Entscheidungen, November 2026)

Lucas Flores hat für D5 entschieden (SQLite über den Agenten; SQL Server zieht ins Modul um),
jeweils wie vorgeschlagen:

- **S1 SQL Server nur über den Agenten auf dem SQL-Rechner.** Sicherung, Prüfung und Restore
  führt nur der Agent auf dem Windows-Rechner der Instanz aus, denn die `.bak`-Datei schreibt
  SQL Server selbst auf seinen eigenen Rechner. Anmeldung wie in 0.5.0 integriert als
  `NT SERVICE\RestowAgent`, oder neu mit einem SQL-Login, dessen Kennwort versiegelt im
  Geheimnisspeicher liegt (3.2) und den der Agent je Lauf bekommt. Eine SQL-Server-Verbindung
  mit einem anderen Ausführer (ein anderer Agent, der Server) bekommt nur Healthchecks:
  PRELOGIN, mit SQL-Login auch Anmeldung, Version und Rechte-Matrix. Die Sicherung sagt dann
  "braucht den Agenten auf dem SQL-Rechner". Eine UNC-Freigabe als Staging-Ordner gibt es
  nicht.
- **S2 Zeitplan.** Die Migration macht aus jedem Job mit eingeschalteter nativer Sicherung je
  Rechner und Instanz eine Verbindung mit dem Agenten des Rechners als Ausführer und dem
  Zeitplan "mit dem Job": Der Lauf `sql` bleibt nach der Dateisicherung im Job, auch mit
  Agenten 0.5.x, und die Auswahl (`instances`, `databases`, `exclude`, `stagingDir`) zieht aus
  dem Job in die Verbindung. Der Schalter im Job-Dialog wird zum Verweis auf das Modul. Neu
  angelegte Verbindungen haben einen eigenen Zeitplan (auch stündlich) über die Aufgabe
  `db_backup`; dafür braucht es einen Agenten ab 0.6.0 (Fähigkeit `db_runner_v1` und
  `sql_native_v1`), sonst sagt der Dialog das vor dem Speichern. Eine übernommene Verbindung kann
  der Administrator auf einen eigenen Zeitplan umstellen, nicht zurück.
- **S3 Preis.** SQL-Server-Datenbanken zählen ab 0.6.0 wie jede andere geschützte Datenbank (E9),
  auch übernommene. Die Upgrade-Hinweise und der Monatsbericht nennen die neue Position; ohne
  einen gesetzten Preis für Datenbanken kostet sie nichts.
- **S4 SQLite: Datei oder Ordner.** Eine Verbindung nennt einen Dateipfad oder einen Ordner mit
  Muster (Vorgabe `*.db`, `*.sqlite`, `*.sqlite3`), nicht rekursiv, höchstens 50 Dateien; mehr
  ergibt den Hinweis `db_sqlite_too_many_files` mit den ersten 50. Neue Dateien im Ordner
  kommen beim nächsten Lauf dazu, als Datei erkannt am Dateikopf `SQLite format 3\0`, nicht an
  der Endung. Linux, macOS und Windows (die Bibliothek ist reines Go, 4.1). Sonst wie 5.4:
  Online-Backup-API in den Zustandsordner, `restic backup`, Löschen; Restore immer in eine neue
  Datei neben der alten oder in einen gewählten Ordner (Vorgabe
  `<name>.restored-<UTC-Zeit><endung>`), nie über eine vorhandene Datei; Download mit Anleitung.

Weiter wie im Entwurf: Die Tabellen `endpoint_sql_*` bleiben (9), die Modulseite liest beide über
eine gemeinsame Abfrage; die Prüfung von SQL Server (`sql_verify`, CHECKDB) bleibt bis D6 wie in
0.5.0; die Routen `/api/v1/endpoints/:id/sql/*` bleiben bestehen, die Rechnerseite bekommt den
Reiter "Datenbanken" mit den Verbindungen, deren Ausführer dieser Agent ist.

### D5 SQLite (umgesetzt)

- **Bibliothek** (4.1): `modernc.org/sqlite` 1.63.0 mit neun Modulen, die es braucht (BSD-3-Clause,
  MIT; SQLite selbst ist gemeinfrei, SPDX `blessing`). Die Lizenztexte liegen in
  `licenses/agent-deps/` (`node scripts/restic-licenses.mjs vendor --agent`), beide Hinweisdateien
  nennen die Module, `scripts/ci/check-go-deps.mjs` lässt genau sie zu und
  `scripts/restic-licenses.mjs check --agent` vergleicht sie in der CI mit den gebauten Agenten.
  Der Agent wird etwa 6 MB größer; `restow-share` und `restow-pve` bleiben bei der
  Standardbibliothek.
- **Verbindung** (S4): `path` ist eine Datei oder ein Ordner; ein Ordner trägt `path_patterns`
  (Migration 0113, 1 bis 10 Muster, Vorgabe `*.db`, `*.sqlite`, `*.sqlite3`, ohne Rücksicht auf
  Groß- und Kleinschreibung). Die Prüfung eines Ordners meldet seine Identität (Pfad, Gerät, Inode,
  Geburtszeit) und seine Dateien (`kind: "folder"`, `files`, `truncated` ab der 51.); eine Datei
  zählt nur mit dem Kopf `SQLite format 3\0`, nie über einen Link (openat2 mit
  `RESOLVE_NO_SYMLINKS` unter Linux). Die Datenbanken eines Ordners sind seine Dateien, ihre
  Identität ist die Inode bzw. der Dateiindex unter Windows.
- **Sicherung** (5.4): je Datei `sqlite3_backup_step(-1)`, also ein Lesevorgang für die ganze
  Kopie, die Quelle nur lesend (`mode=ro`, `busy_timeout` 10 s, sonst `db_sqlite_busy`). Vor und
  nach der Kopie muss unter dem Pfad dieselbe Datei liegen (Gerät und Inode), sonst
  `db_instance_changed`. Die Kopie liegt in `restow-db-sqlite-*` im temporären Ordner des Agenten
  (nicht in `/dev/shm`), Platz vorher geprüft (Größe plus 64 MiB, `db_no_space`), über 20 GiB
  `db_too_large_for_sqlite_copy` (übersprungen, kein Fehler des Laufs). restic liest sie über
  `db-stream` als `sqlite/<name>`, der Objektzähler kommt aus `sqlite_schema` der Kopie. Die
  Version im Bericht ist die der Bibliothek (`SQLite 3.x`).
- **Windows** (E7 gilt nicht): SQLite braucht weder Relais noch Programme; der Worker plant
  SQLite-Läufe auch für einen Agenten unter Windows, und der Agent nimmt sie an.
- **Restore** (S4, 7.1): Name ohne Ordner (neben die alte Datei bzw. in den Ordner der
  Verbindung) oder absoluter Pfad (`/…`, `C:\…`; kein `..`, kein Netzpfad), Vorgabe
  `<name>.restored-<UTC-Zeit><endung>`. Der Agent öffnet den Zielordner ohne Link und legt die
  Datei mit `O_CREAT|O_EXCL|O_NOFOLLOW` relativ zum Ordner an (Windows: `O_EXCL`), vergleicht den
  SHA-256, prüft mit `PRAGMA quick_check` und gibt ihr Besitzer und Rechte der alten Datei (sonst
  den Besitzer des Ordners, 0600; unter Windows erbt sie die Rechte des Ordners). Scheitert
  etwas, löscht er nur die Datei, die er angelegt hat (dieselbe Inode).
- **Anleitung:** `sha256sum`, `sqlite3 … 'PRAGMA integrity_check'`, Kopie unter neuem Namen; das
  Ersetzen der Originaldatei beschreibt sie als Schritt bei gestoppter Anwendung.

### Abweichungen und Grenzen von D5 SQLite

- **Gleiche Inode nach Löschen:** Wird eine Datei gelöscht und neu angelegt, kann das Dateisystem
  dieselbe Inode vergeben; unter Linux ohne Geburtszeit sieht Restow das nicht als andere Datei.
  Ersetzen durch Umbenennen (der übliche Weg) erkennt es.
- **WAL ohne `-shm`:** Eine Datenbank im WAL-Modus, deren Anwendung nicht läuft und deren
  `-shm`-Datei fehlt, kann SQLite nur lesend nicht immer öffnen; der Lauf meldet dann
  `db_dump_failed` mit dem Text von SQLite. Restow legt im Ordner der Anwendung nie eine Datei an.
- **Prüfung:** D6 bringt die Restore-Probe; bis dahin ist eine gesicherte SQLite-Datenbank
  "ungeprüft".
- **Agent unter Windows:** übersetzt und gegen die Abnahme des Servers geprüft, aber nicht auf einem
  Windows-Rechner getestet.

### D5 SQL Server (Umsetzungsplan, November 2026)

Ergänzt S1 bis S3 um das, was die Bestandsaufnahme des Codes aus 0.5.0 ergeben hat:

- **Ablage** (Lucas Flores, 30.11.2026): Auch Läufe mit eigenem Zeitplan schreiben wie die Läufe
  "mit dem Job" ins Repository des Rechners und in `endpoint_sql_databases`/`endpoint_sql_backups`.
  Prüfung (CHECKDB, `sql_verify`), Restore (`sql_restore`), Kette und Aufbewahrung (`sql:<instanz>`)
  bleiben für beide Zeitpläne dieselben; `endpoint_sql_backups` bekommt dafür eine Spalte für den
  Datenbanklauf neben `run_id`.
- **Verbindung je Rechner und Instanz:** Engine `sqlserver`, Ausführer der Agent des Rechners,
  neue Spalte `instance` (`MSSQLSERVER` für die Standardinstanz), Adresse der Hostname des
  Rechners. Anmeldung `integrated` (neu, `NT SERVICE\RestowAgent` wie in 0.5.0) oder `password`
  (SQL-Login im Geheimnisspeicher). Die Einstellungen der nativen Sicherung (Auswahl, Ausnahmen,
  Staging-Ordner, Prüfzeitfenster) ziehen aus `settings.sql` des Jobs in die Verbindung; der
  Staging-Ordner gilt je Rechner für alle seine SQL-Server-Verbindungen.
- **Zeitplan "mit dem Job":** `schedule.kind = "job"` mit der Job-ID. `endpoints.config.sql`, die
  Konfiguration, die der Agent liest, bildet der Server aus diesen Verbindungen des Rechners statt
  aus dem Job; so sichern Agenten 0.5.x unverändert weiter. Ein SQL-Login gilt nur für Läufe mit
  eigenem Zeitplan: Zugangsdaten gehen nie in die Konfiguration, nur in den einmaligen Abruf eines
  Laufs. Eine Verbindung "mit dem Job" meldet sich darum immer integriert an.
- **Migration:** je Job (und Mitglied mit eigener Einstellung) mit eingeschalteter nativer
  Sicherung, je Windows-Rechner und je Instanz aus dessen Inventur (`endpoints.settings.sqlInstances`,
  gefiltert nach der Instanzauswahl des Jobs) eine Verbindung; `settings.sql` verlässt Job und
  Mitglied. Ein Rechner ohne Inventur behält seine `config.sql`; seine Verbindungen entstehen mit
  der ersten Inventur, die eine Instanz meldet.
- **Eigener Zeitplan:** Aufgabe `db_backup`, geplant wie die anderen Engines. Die Fähigkeit
  `sql_native_v1` gibt es seit 0.5.0; ein Agent ab 0.6.0 meldet zusätzlich `db_sqlserver_v1`, und
  nur dann bietet der Dialog den eigenen Zeitplan an. Umstellen von "mit dem Job" auf einen eigenen
  Zeitplan geht, zurück nicht (S2).
- **Healthchecks:** Für eine Verbindung mit SQL-Login prüft der Agent Anmeldung, Version und
  Rechte über dieselbe Verbindung wie die Sicherung (Shared Memory auf dem Rechner); integriert
  angemeldet gilt die Inventur des Agenten als Healthcheck. PRELOGIN über TCP bleibt für
  Verbindungen anderer Ausführer.
- **Oberfläche:** Die Modulseite liest SQL-Server-Datenbanken und -Sicherungen aus
  `endpoint_sql_*`; Restore, Prüfung und Restore-Skript nutzen die bestehenden Routen
  `/api/v1/endpoints/:id/sql/*`. Der Job-Dialog zeigt statt des Schalters die Verbindungen mit
  Verweis ins Modul. Die Rechnerseite bekommt den Reiter "Datenbanken" (alle Verbindungen, deren
  Ausführer dieser Agent ist) an Stelle des Reiters "SQL Server".
- **Preis** (S3): Die Position `databases` kommt mit D6 (Abschnitt 13); SQL-Server-Datenbanken
  zählen dann mit.
- **Reihenfolge:** (1) Datenmodell, Migration, `config.sql` aus den Verbindungen, Verbindungen aus
  der Inventur; (2) Modulseite und DTOs; (3) Job-Dialog und Reiter "Datenbanken"; (4) SQL-Login
  und Healthchecks; (5) eigener Zeitplan mit `db_backup`; (6) Doku, Aussagen, CHANGELOG.
- **Umsetzung des eigenen Zeitplans** (Schritte 4 und 5, 30.11.2026): Ein `db_backup`-Lauf einer
  Verbindung mit Instanz bekommt kein Repository der Verbindung, sondern `connection.instance` und
  `connection.sql` (Staging-Ordner). Der Agent stellt ihn als Auftrag in seine Warteschlange (die
  Laufsperre des Rechners gilt wie für den Job), macht daraus einen sql-Lauf des Rechners wie mit
  dem Job und meldet dem Lauf des Moduls dessen ID (`endpointRunId`); der Server setzt
  `endpoint_sql_backups.database_run_id` für die Sicherungen dieses sql-Laufs. Ein SQL-Login geht
  nur in den einmaligen Abruf, im Agenten über stdin an `sql.ps1` (`SqlCredential`).
- **Healthchecks** (30.11.2026): Integriert angemeldet schreibt jede SQL-Inventur je Verbindung
  eine Probe (gut, wenn der Agent die Instanz lesen konnte). Mit SQL-Login nimmt der
  `db_health`-Auftrag eines Agenten ab 0.6.0 die Verbindung auf (`spec.instance`); der Agent
  meldet sich mit der Skript-Operation `login` über Shared Memory an und liest Version und Rechte,
  höchstens alle 15 Minuten. Der Server beurteilt das ohne Adresse, Zertifikat oder
  Instanz-Identität (`judgeNativeSqlHealth`).

### Nahtstellen für D3 bis D7

- D2 → D3/D6: `rateDatabase` bekommt Sicherungen und Prüfungen; die Erreichbarkeit
  (`DatabaseDto.reachable`, `reachability`) kommt aus den Healthchecks und bleibt neben der
  Bewertung. Läufe können `database_connections.health` lesen, um bei einer roten Verbindung
  (anderes Zertifikat, andere Instanz) nicht zu starten.
- P1/P2: Rückstand der Übertragung als weitere Spalten von `database_health_samples` und
  `database.pitr_lag` über denselben Durchlauf des Workers.
- D3/D4: Sicherungsläufe über die Queue `db` bzw. die Aufgabe `db_backup`, Repository
  `db/<verbindung>`, `database_backups`; Zeitplan und Auswahl stehen in der Verbindung, die
  Aufbewahrung in `retention_policy_id` (leer = Vorgabe des Mandanten).
- D5: SQL Server (Anmeldung und Umzug der `endpoint_sql_*`-Daten), SQLite-Sicherung über die
  Online-Backup-API, Reiter "Datenbanken" auf der Rechnerseite.
- D6: Bewertung aus Prüfungen (`rateDatabase`), `db-lab`, Abrechnungsposition.

