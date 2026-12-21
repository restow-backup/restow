# Failover auf einen zweiten Server (Entwurf)

Stand: Planung, nichts davon ist umgesetzt (Dezember 2026). Ziel-Release offen, frühestens nach
dem Speicherknoten. Dieses Dokument hält fest, wie ein zweiter Server eine Installation übernehmen
würde, wenn der Haupt-Host ausfällt, und was vorher zu klären ist.

## 0. Kurzfassung

- Heute bringen **Worker-Knoten** nur Leistung (docs/SIZING.md, "Several hosts: worker nodes").
  Fällt der Haupt-Host aus, warten sie. Der Weg zurück ist die Wiederherstellung der
  Datenbanksicherung auf einem neuen Host (docs/DATABASE.md), also Stunden statt Minuten und
  ein Datenstand von der letzten Sicherung.
- Vorschlag: ein **Bereitschafts-Server** (Standby) mit einer laufend nachgeführten Kopie der
  Datenbank über die Streaming-Replikation von PostgreSQL. Er führt sonst nichts aus.
- **Übernahme von Hand, geführt**: `restow failover promote` auf dem Standby. Kein
  automatisches Umschalten in der ersten Stufe, weil zwei aktive Server auf demselben Speicher
  das Schlimmste sind, was einer Backup-Software passieren kann (Abschnitt 4).
- **Schutz gegen zwei aktive Server über den Speicher**: Jede Übernahme erhöht eine
  **Generation**, die in jedes Speicherziel geschrieben wird. Ein Prozess, der im Speicher eine
  höhere Generation sieht als in seiner Datenbank, hört auf zu arbeiten. Der alte Haupt-Host
  kann nach seiner Rückkehr also nichts mehr schreiben oder löschen.
- **Was die Replik nicht wusste**, fängt der vorhandene **Wiederherstellungsmodus** ab
  (docs/STORAGE.md, "Restore mode and progress markers"): Liegt der Speicher vor der Datenbank,
  wird nichts gelöscht, und alte Aufträge werden angehalten. Das gibt es schon für den
  Fall "Failover auf eine Replik" (docs/DATABASE.md).
- **Geplanter Wechsel** (Switchover) ohne Datenverlust: Aufträge pausieren, warten bis die Replik
  aufgeholt hat, umschalten. Ersetzt nebenbei den heutigen Umzug auf einen neuen Host per Dump.
- Die **Adresse** der Installation (Agenten, Proxmox-VE-Knoten, Weboberfläche, Journal-Mail)
  muss nach der Übernahme auf den Standby zeigen. Restow schaltet sie in der ersten Stufe nicht
  selbst um (Abschnitt 6).

## 1. Ausgangslage

Was eine Installation heute ausmacht, und wo es liegt:

| Teil | Wo | Auf einem Standby nötig |
|------|----|-------------------------|
| PostgreSQL (Mandanten, Aufträge, Chunk-Index, pg-boss-Warteschlange, Lizenz, Installationskennung) | Volume `pgdata` des Haupt-Hosts | ja, als Replik |
| `.env` (`RESTOW_MASTER_KEY`, `BETTER_AUTH_SECRET`, Datenbank-Anmeldungen, Speicher, `ENTRA_*`) | Haupt-Host | ja, gleich |
| Speicherziele (S3, Verzeichnis) | außerhalb oder im Volume `restow-data` | ja, erreichbar wie von einem Worker-Knoten |
| Zertifikat der Weboberfläche | Volume `caddy-data` | bei `RESTOW_EDGE_TLS=acme` neu ausstellbar, bei `internal` die Zertifizierungsstelle kopieren |
| Dumps des Updaters, Zustand von Mounter und Prüflabor, `IMPORT_DIR` | Volumes des Haupt-Hosts | nein |

Was schon vorhanden ist und trägt:

- Die **Installationskennung** und die **Lizenz** liegen in der Datenbank. Eine Replik hat beide;
  ein zweiter Lizenzschlüssel ist nicht nötig, und die Prüfung bleibt offline.
- Der **Planer** wählt seinen Leiter über ein Advisory Lock; ein zweiter Planer übernimmt schon heute.
- Der **Wiederherstellungsmodus** schaltet sich selbst ein, wenn ein Speicherziel Fortschrittsmarken
  trägt, die neuer sind als die Datenbank.
- Die **Pause vor Auftragsstarts** aus dem Update-Ablauf (Phasen `announced` und `fleet`) hält
  neue Aufträge an; laufende sichern beim Anhalten des Workers binnen 60 Sekunden einen
  Zwischenstand und setzen danach fort (docs/UPDATING.md).
- **TLS und `pg_hba.conf`** für Datenbankzugriffe von anderen Hosts (`install.sh --allow-worker`).
- Die **Knotenprüfung** (`restow node check`) und die Prüfung des Release-Stands auf Knoten
  (`node-guard.ts`).

## 2. Ziele und Nicht-Ziele

Ziele:

- Nach Ausfall des Haupt-Hosts arbeitet die Installation **innerhalb von Minuten** auf dem
  Standby weiter, mit dem Datenstand von **Sekunden vor dem Ausfall**.
- **Nie** schreiben oder löschen zwei Server zugleich in denselben Speicher.
- Nichts, was nach dem letzten replizierten Stand im Speicher liegt, geht verloren.
- Ein geplanter Wechsel verliert nichts und braucht keinen Wiederherstellungsmodus.
- Der Standby ist in Installation › Cluster sichtbar, mit Rückstand und Alarmen.

Nicht-Ziele (erste Stufen):

- **Automatisches Umschalten** ohne Menschen (Abschnitt 9, F4).
- **Aktiv-aktiv**, also zwei Server, die beide Aufträge planen und die Weboberfläche bedienen.
- **Verteilung** einer Installation auf mehrere Datenbanken. Dafür bleibt die zweite Installation
  je Kundengruppe (docs/SIZING.md, "Beyond one installation").
- **Speicher im Docker-Volume** des Haupt-Hosts. Wie beim Worker-Knoten wird ein Standby
  abgelehnt, solange ein Speicherziel dort liegt.
- Umschalten von DNS oder Adressen durch Restow selbst (Abschnitt 6).

## 3. Der Standby

### 3.1 Anbinden

Wie ein Worker-Knoten, mit eigenem Token-Typ:

1. Installation › Cluster stellt ein **Standby-Token** aus (einmal gültig, kurz, an die Adresse
   bindbar, auditiert: `cluster.standby_token.created`). Nur Inhaber mit frischer Anmeldung.
2. Auf dem neuen Host: `sudo bash install.sh --standby https://<installation> --join-token <token>`.
   Gleiche Release-Prüfung und signierte Compose-Datei wie beim Beitritt.
3. Die Antwort enthält **mehr als ein Worker-Knoten bekommt**: den vollständigen Inhalt der
   `.env` einschließlich `BETTER_AUTH_SECRET` und der Owner-Verbindung, eine eigene
   Replikations-Anmeldung und bei `RESTOW_EDGE_TLS=internal` die Zertifizierungsstelle.
   Ein Standby ist also **so vertrauenswürdig wie der Haupt-Host** und muss so geschützt werden.
   Die Oberfläche sagt das beim Ausstellen des Tokens.
4. `install.sh` holt eine Grundsicherung (`pg_basebackup` über TLS), startet PostgreSQL als
   Replik und sonst nichts. `restow standby check` prüft Replikation, Hauptschlüssel und jedes
   Speicherziel (lesend).

### 3.2 Replikation

- **Streaming-Replikation, physisch, asynchron** als Standard. Eine Anmeldung
  `restow_replica` mit dem Recht `REPLICATION`, nur über TLS mit SCRAM und nur von der Adresse
  des Standbys (`pg_hba.conf`, wie `--allow-worker`).
- Ein **Replikations-Slot** hält das WAL, bis der Standby es hat. Damit ein verschwundener Standby
  die Platte des Haupt-Hosts nicht füllt, begrenzt `max_slot_wal_keep_size` das (Vorschlag:
  ein Zehntel der freien Platte, höchstens 50 GB). Ist die Grenze erreicht, verliert der Standby
  den Anschluss und muss neu aufgesetzt werden; vorher warnt ein Alarm (Abschnitt 7).
- **Synchron** als Wahl (Frage 3): kein Datenverlust, aber jeder Commit wartet auf den Standby,
  und fällt der Standby aus, steht der Haupt-Host. Ein Rückfall auf asynchron bei Ausfall des
  Standbys hebt die Zusage wieder auf; deshalb ohne Rückfall oder gar nicht.
- Migrationen erreichen den Standby über das WAL von selbst. Seine Images müssen trotzdem zum
  Release passen (Abschnitt 8).

### 3.3 Was auf dem Standby läuft

Nur PostgreSQL als Replik und ein kleiner Dienst `standby`, der den Rückstand meldet
(`pg_stat_wal_receiver`), die Speicherziele lesend prüft und auf den Befehl zur Übernahme wartet.
Kein api, kein Worker, kein Planer, kein Caddy. Ein Standby, der aus Versehen Aufträge
ausführt, wäre genau der Fall, den Abschnitt 4 verhindern soll.

## 4. Zwei aktive Server verhindern (Generation)

Das größte Risiko ist nicht der Ausfall, sondern seine Rückkehr: Der alte Haupt-Host startet
nach einem Stromausfall wieder, sein Planer plant, seine Aufbewahrung löscht nach einer Datenbank,
die nicht mehr die gültige ist. Zwei Restow-Server in einem Speicher können Daten löschen, die der
andere gerade braucht.

Der Speicher ist das einzige, was beide sicher sehen. Deshalb dort der Schutz:

- Die Datenbank trägt eine **Generation** (Zahl, beginnt bei 1). Jede Übernahme erhöht sie.
- Jedes Speicherziel trägt eine **Generationsmarke** (ein Objekt neben den Fortschrittsmarken,
  mit Generation, Installationskennung, Zeit und Host). Bei unveränderbarem Speicher wird eine neue
  Marke geschrieben, nie eine alte überschrieben; es zählt die höchste.
- `restow failover promote` schreibt die neue Generation **zuerst in jedes erreichbare
  Speicherziel**, dann startet es den Stack.
- **Jeder Prozess** (api, Worker, Planer, auch auf Worker-Knoten) liest die Generationsmarke beim
  Start und danach regelmäßig (Vorschlag: jede Minute und vor jedem Löschdurchgang). Sieht er eine
  höhere Generation als seine Datenbank, hört er auf: keine Aufträge, keine Löschungen, kein
  Heartbeat-Auftrag an Agenten. Die Weboberfläche des alten Hosts zeigt nur noch "Dieser Server
  wurde am … durch … ersetzt" und den Befehl, ihn als neuen Standby anzubinden.
- Die **Speicher-Backends** verweigern zusätzlich jedes Löschen, solange die Generationsmarke höher
  ist als die eigene, wie sie es im Wiederherstellungsmodus schon tun. Ein Durchgang, der die
  Prüfung vergisst, kann also auch nicht löschen.
- `promote` verweigert die Übernahme, solange der Haupt-Host noch antwortet (PostgreSQL-Port und
  HTTPS), außer mit `--force` und einer Rückfrage. Nicht erreichbare Speicherziele werden genannt;
  ohne `--force` keine Übernahme, solange eines fehlt.

Grenze: Zwischen dem letzten Blick eines Prozesses auf die Marke und seiner nächsten Prüfung kann
er noch schreiben (höchstens eine Minute). Schreiben ist harmlos, das landet im Speicher und wird
nach der Übernahme vom Wiederherstellungsmodus erfasst. Löschen prüft die Marke unmittelbar vorher.

## 5. Abläufe

### 5.1 Übernahme nach Ausfall

1. Der Haupt-Host ist weg. Der Standby meldet das per Mail (Abschnitt 7).
2. Admin auf dem Standby: `sudo restow failover promote`. Der Befehl zeigt den letzten replizierten
   Stand ("Datenbank bis 14:02:11, Haupt-Host zuletzt gesehen 14:02:13") und fragt nach.
3. `pg_promote`, Generation erhöhen, Generationsmarken schreiben, dann den vollständigen Stack
   starten (api, Worker, Planer, Caddy, Updater, Mounter).
4. Der Worker sieht Fortschrittsmarken neuer als die Datenbank und schaltet den
   **Wiederherstellungsmodus** ein. Es wird nichts gelöscht, alte Aufträge werden angehalten,
   neue Sicherungen laufen.
5. Admin schaltet die Adresse um (Abschnitt 6) und beendet den Wiederherstellungsmodus nach der
   Prüfung unter Installation › Restore mode.
6. **Worker-Knoten** erreichen die Datenbank über `RESTOW_CLUSTER_DB_ADDRESS`. Ist das ein Name oder
   eine wandernde Adresse, verbinden sie sich von selbst neu; sonst `install.sh --update-worker
   --database-address <neu>` auf jedem Knoten.

### 5.2 Geplanter Wechsel (Switchover)

`restow failover switchover` auf dem Haupt-Host, auch aus Installation › Cluster:

1. Pause vor Auftragsstarts wie beim Update; laufende Aufträge sichern ihren Zwischenstand und
   setzen auf dem neuen Haupt-Host fort.
2. Stack des Haupt-Hosts anhalten, warten, bis der Standby den letzten WAL-Stand hat.
3. Übernahme wie 5.1, aber ohne Wiederherstellungsmodus, weil nichts fehlt.
4. Der alte Haupt-Host wird auf Wunsch gleich zum neuen Standby (5.3).

Das ersetzt den heutigen Umzug auf einen neuen Host per Dump (docs/DATABASE.md, "A host move").

### 5.3 Rückkehr des alten Haupt-Hosts

Er sieht die höhere Generation und bleibt stehen (Abschnitt 4). `sudo bash install.sh
--rejoin-standby` setzt ihn als Standby des neuen Haupt-Hosts neu auf: Datenbank beiseite
(`restow_before_rejoin_<Zeit>`), Grundsicherung, Replik. Ein schnelleres Zurückspulen der alten
Datenbank kommt später, wenn überhaupt.

## 6. Adresse

Agenten, Proxmox-VE-Knoten, Browser und die Journal-Mail erreichen die Installation über ihre
Adresse (`RESTOW_APP_DOMAIN`). Nach der Übernahme muss sie auf den Standby zeigen. Wege:

- **Wandernde IP-Adresse** des Hosting-Anbieters oder im eigenen Netz per VRRP. Am schnellsten, kein
  Warten auf DNS.
- **DNS mit kurzer Gültigkeit** (Vorschlag: 60 Sekunden für den Namen der Installation).
- **Eigener Befehl**: `restow failover promote` ruft auf Wunsch ein Skript des Admins auf
  (`/etc/restow/failover.d/`), das die Adresse umschaltet. Restow liefert Beispiele, keine
  eingebauten Anbieter.

Zertifikat: Bei `acme` stellt Caddy auf dem Standby ein neues aus, sobald die Adresse dort ankommt
(oder er bekommt bei der Anbindung eine Kopie von `caddy-data`). Bei `internal` hat der Standby die
Zertifizierungsstelle aus der Anbindung; Agenten, die ihr vertrauen, merken keinen Unterschied.

Journal-Mail: Absendende Mailserver wiederholen Zustellungen in der Regel für Stunden bis Tage;
während der Übernahme geht nichts verloren, solange der MX-Eintrag oder die Adresse mitumzieht.

## 7. Anzeige und Alarme

Installation › Cluster zeigt den Standby mit:

- Rückstand in Sekunden und Bytes, letzter Kontakt, WAL im Slot gegen die Grenze.
- Speicherziele: erreichbar vom Standby ja oder nein.
- Release-Stand gegen den Haupt-Host.

Alarme (Vorschlag, Schwellen in Frage 6):

- `standby.lagging`: Rückstand über 5 Minuten.
- `standby.unreachable`: kein Kontakt seit 10 Minuten.
- `standby.wal_limit`: Slot bei 80 % der Grenze.
- `standby.storage_unreachable`: ein Speicherziel vom Standby aus nicht erreichbar. Eine Übernahme
  wäre dann ohne `--force` nicht möglich.
- Auf dem Standby selbst, per eigener Mail: `primary.unreachable` (Haupt-Host antwortet seit
  5 Minuten nicht), mit dem Befehl zur Übernahme.

## 8. Updates

- Der Updater aktualisiert den Haupt-Host. Migrationen kommen über das WAL zum Standby.
- Die **Images** des Standbys folgen über den Dienst `standby`: Er sieht den neuen Release-Stand in
  der Datenbank und holt dieselben signierten Images, bevor er wieder als übernahmebereit gilt.
  Bis dahin zeigt Installation › Cluster "Standby nicht bereit".
- Ein **Wechsel der Hauptversion von PostgreSQL** (16 auf 17) unterbricht die Streaming-Replikation.
  Der Standby muss danach neu aufgesetzt werden; das Update sagt das vorher.

## 9. Meilensteine (Vorschlag)

| | Inhalt |
|---|---|
| F1 | Standby mit Streaming-Replikation: Anbinden mit Token, Grundsicherung, Slot mit Grenze, Anzeige unter Cluster, Alarme. Noch keine Übernahme, aber schon eine Kopie der Datenbank mit Sekunden statt Stunden Rückstand |
| F2 | Generation in Datenbank und Speicher, Prüfung in allen Prozessen und Backends, `failover promote`, Wiederherstellungsmodus nach Übernahme, Worker-Knoten verbinden neu |
| F3 | Switchover, Rückkehr als Standby (`--rejoin-standby`), Updates des Standbys, Skripte für die Adresse |
| F4 | Später, wenn überhaupt: automatisches Umschalten mit einer dritten Stimme (Zeuge), damit nie zwei Seiten gleichzeitig glauben, allein zu sein |

## 10. Tests

- **Zwei Hosts in der CI** (zwei Compose-Projekte in getrennten Netzen auf einem Runner):
  Sicherungen laufen, Haupt-Host hart beenden, `promote`, prüfen, dass jede bestätigte Sicherung
  wiederherstellbar ist und Sicherungen nach dem letzten replizierten Stand im
  Wiederherstellungsmodus erhalten bleiben.
- **Rückkehr**: alten Haupt-Host wieder starten; er darf keinen Auftrag starten, nichts löschen und
  keinem Agenten einen Auftrag geben.
- **Löschen mit alter Generation**: jeder Löschdurchgang einzeln gegen ein Ziel mit höherer
  Generationsmarke; erwartet wird die Weigerung im Backend.
- **Switchover** ohne Wiederherstellungsmodus und ohne verlorenen Auftrag.
- **Slot-Grenze**: Standby weg, WAL wächst bis zur Grenze, Alarm vorher, Haupt-Host bleibt stabil.
- **Update** mit Standby: Migration kommt an, Images folgen, Bereitschaft erst danach.
- **Unveränderbarer Speicher**: Generationsmarke auf einem Ziel mit Object Lock.
- Aussagen ins Register (docs/CLAIMS.md), sobald gebaut.

## 11. Offene Fragen an den Maintainer

1. **Edition**: Nur Service Provider, ab Business, oder für alle? Vorschlag: ab Business, weil es
   die Installation absichert und nicht mehr Mandanten bringt.
2. **Ziel-Release**: nach dem Speicherknoten, also 0.8, oder vorgezogen? F1 allein ist klein und
   schon nützlich.
3. **Synchron** als Wahl anbieten oder nur asynchron? Vorschlag: nur asynchron, weil der
   Wiederherstellungsmodus den Rückstand sicher abfängt und ein synchroner Standby den Haupt-Host
   bei jedem Ausfall des Standbys anhält.
4. **Automatisches Umschalten** (F4) überhaupt planen? Es braucht eine dritte Stimme, und ein
   Fehler dort kostet mehr als ein paar Minuten Handarbeit.
5. **Adresse**: Reichen Beispiel-Skripte, oder soll Restow einzelne Anbieter selbst umschalten?
6. **Schwellen** der Alarme wie in Abschnitt 7?
7. **Wiederherstellen während des Ausfalls**: Soll der Standby schon vor der Übernahme Dateien zum
   Herunterladen anbieten (nur lesend, aus der Replik und dem Speicher)? Das wäre der häufigste
   Wunsch im Ernstfall, braucht aber eine eigene, lesende Oberfläche.
