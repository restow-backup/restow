# Prüflabor: Anwendungstests, Gruppen und Scan (Entwurf, Roadmap nach 0.6.0)

Stand: Planung, nichts davon ist umgesetzt. Vorschlag vom Dezember 2026. Entscheidung des
Maintainers (Dezember 2026): A1 und A2 kommen als kleines Paket in einem 0.6.x-Release nach 0.6.0,
A3 und A4 mit 0.7, A5 und A6 später. Weitere offene Punkte in Abschnitt 9.

Dieses Dokument hält fest, wie Restow vom Beweis "die Sicherung startet" zum Beweis "der Dienst
läuft wieder" käme, und was vorher zu klären ist.

## 0. Kurzfassung

- Restow beweist heute zwei Stufen: **Die Daten sind lesbar** (Prüfung und Restore-Test jeder
  Quelle) und **das System startet** (Starttest eines Proxmox-Gasts, docs/PVE.md "Boot test";
  Startprobe eines Linux-Rechners im Labor, docs/BAREMETAL.md 12.3). Was fehlt, ist die dritte
  Stufe: **Die Anwendung im gestarteten System antwortet.**
- Drei Erweiterungen, die aufeinander aufbauen:
  1. **Anwendungstests** im gestarteten Gast: Dienst läuft, Port antwortet, HTTP-Antwort stimmt,
     eigenes Prüfskript (Abschnitt 3).
  2. **Gruppen** mehrerer Gäste mit Startreihenfolge in einem gemeinsamen, abgeschotteten Netz,
     zum Beispiel erst der Verzeichnisdienst, dann die Datenbank, dann die Anwendung
     (Abschnitt 4).
  3. **Scan** eines Wiederherstellungspunkts auf bekannte Schadsoftware, offline über seine
     Dateien, ergänzend zur Ransomware-Erkennung (Abschnitt 5).
- Jeder Lauf hinterlässt einen **Nachweis** mit gemessener Dauer bis "Dienst antwortet": eine
  belegte Wiederherstellungszeit statt einer geschätzten (Abschnitt 6).
- Grundsatz bleibt "grün heißt Beweis": Grün nur, wenn jeder eingestellte Test bestanden hat.
  Ein Test, der nicht laufen konnte, ist gelb mit Grund, nie grün.

## 1. Ausgangslage

| Weg | Was heute bewiesen ist | Grenze (aus der jeweiligen Doku) |
|---|---|---|
| Proxmox VE, Starttest | Kopie des Gasts startet abgeschottet; grün, sobald der QEMU-Gast-Agent antwortet bzw. `systemctl is-system-running` `running` meldet | "Not part of the test: a check of ports or applications inside the isolated network" (docs/PVE.md) |
| Linux-Rechner, Startprobe im Labor | Wiederherstellung über den echten Weg des ISO auf andere Hardware, das System startet bis zum Ziel | ohne Netz nach der Freigabe, kein Blick in Anwendungen |
| Windows-Rechner, Startprobe (W6) | geplant (docs/BAREMETAL-WINDOWS.md 4.4.2) | noch nicht ausgeliefert |
| Postfächer, Dateien, Datenbanken | Restore-Test und Prüfung lesen zurück | kein "Start" im Sinne eines Systems |

Wiederverwendet wird, was es gibt: die Abschottung des Starttests (Netzwerkkarten getrennt oder
eine Bridge nur mit Gast-Ports, Passthrough entfernt), die Ein-Test-je-Knoten-Sperre, die
Wiederholungen bei vorübergehenden Gründen, die Ereignisse `boot_test.*` und die Seite
Wiederherstellbarkeit.

## 2. Ziele und Nicht-Ziele

Ziele:

- Ein Admin legt je Gast (oder je Gruppe) fest, was "läuft wieder" für ihn heißt, und Restow
  prüft genau das regelmäßig an einer abgeschotteten Kopie.
- Mehrere Gäste, die nur zusammen funktionieren, werden zusammen und in der richtigen
  Reihenfolge geprüft.
- Der Nachweis ist für Audits brauchbar: was, wann, womit, Ergebnis, Dauer.

Nicht-Ziele:

- Kein Start einer Kopie im Produktionsnetz, auch nicht "nur kurz". Jede Kopie bleibt
  abgeschottet; ein Test, der Produktionsdienste bräuchte, ist nicht möglich (gelb mit Grund).
- Kein Ersatz für einen vollständigen Notfalltest mit Menschen; die geführten Übungen aus
  docs/STORAGE-NODE.md (Abschnitt 13) bleiben eigenständig.
- Kein eigener Virenscanner und keine Signaturpflege durch Restow (Abschnitt 5).

## 3. Anwendungstests im Gast

### 3.1 Testarten

| Art | Prüft | Ausgeführt |
|---|---|---|
| `service` | Ein Dienst läuft (systemd-Unit `active`, Windows-Dienst `Running`) | im Gast über den Gast-Agenten |
| `port` | Ein TCP-Port nimmt Verbindungen an | vom Prüfnetz aus (3.2) |
| `http` | Eine URL antwortet mit erwartetem Status, optional einem Text im Inhalt | vom Prüfnetz aus |
| `command` | Ein Befehl im Gast endet mit Exit-Code 0 (Beispiel: `pg_isready`, `mysqladmin ping`) | im Gast über den Gast-Agenten |
| `script` | Ein hinterlegtes Skript des Admins endet mit 0 | im Gast über den Gast-Agenten |

- Jeder Test hat eine Wartezeit ab "System gestartet" und wird bis dahin wiederholt; bestanden
  ist er beim ersten Erfolg. Der Admin legt sie je Test fest (1 bis 120 Minuten, Standard 10
  Minuten), weil große Maschinen und Anwendungen mit langem Start (Datenbanken nach einem
  Absturz-Recovery, Verzeichnisdienste) mehr Zeit brauchen. Dazu kommt eine Obergrenze für alle
  Tests eines Gasts zusammen (Standard 60 Minuten), damit ein Test den Knoten nicht unbegrenzt
  belegt. Die Wartezeit des Starttests selbst (heute je Sicherungsauftrag einstellbar, Standard
  5 Minuten) bleibt getrennt davon.
- Vorlagen für häufige Fälle (Webserver, PostgreSQL, MySQL/MariaDB, SQL Server, Verzeichnisdienst
  mit DNS und LDAP), damit niemand Ports auswendig wissen muss. Restow kennt aus dem Inventar oft
  schon, was auf einem Gast läuft (Datenbanken-Modul, SQL-Inventar); die Vorlage wird dann
  vorgeschlagen, nie stillschweigend aktiviert.
- Ausgabe eines Tests (stdout und stderr) höchstens 16 KiB, gekürzt mit Hinweis; sie steht im
  Ergebnis.

### 3.2 Prüfnetz (Proxmox VE)

- Heute hängt die Kopie entweder ohne Link (`link_down=1`) oder an der isolierten Bridge des
  Knotens (`--boot-test-bridge`, nur Gast-Ports). Für `port` und `http` braucht es eine
  Gegenstelle **in** diesem Netz.
- Vorschlag: `restow-pve` legt je Test einen eigenen Netzwerk-Namespace mit einem `veth`-Paar an
  der isolierten Bridge an (ein `veth`-Port ist dort schon erlaubt), vergibt eine Adresse aus
  einem festen, kleinen Prüfnetz und führt die Netz-Tests von dort aus. Der Namespace hat keine
  Route nach außen und wird mit dem Test entfernt.
- Die Kopie behält ihre IP-Konfiguration. Liegt sie in einem anderen Netz als das Prüfnetz,
  bekommt der Namespace zusätzlich deren Adresse plus eins (aus der Konfiguration des Gasts bzw.
  den Angaben des Gast-Agenten). Kollisionen mit Produktion gibt es nicht, weil die Bridge keinen
  Port nach außen hat; die Regel `bridge_not_isolated` bleibt die Voraussetzung.
- Ohne isolierte Bridge laufen nur `service`, `command` und `script`; `port` und `http` sind gelb
  ("kein Prüfnetz auf diesem Knoten").

### 3.3 Ausführung im Gast

- Proxmox-VM: `qm guest exec` über den QEMU-Gast-Agenten; Container: `pct exec`. Ohne
  antwortenden Gast-Agenten sind die Tests im Gast gelb ("Gast-Agent antwortet nicht"), der
  Starttest selbst bleibt, wie er ist.
- Linux- und Windows-Rechner im Labor (BM 12.3, W6): Die Probe hat nach der Freigabe bewusst kein
  Netz. Vorschlag für später: Der wiederhergestellte Restow-Agent startet im Probemodus (nur mit
  dem Kennzeichen der Probe aus `fw_cfg`), führt die Tests aus und schreibt das Ergebnis auf die
  serielle Konsole, die das Labor schon heute liest. Kein zusätzlicher Netzweg.
- Skripte sind Daten des Mandanten: Sie laufen nur in der abgeschotteten Kopie seines eigenen
  Gasts, mit den Rechten des Gast-Agenten (root bzw. SYSTEM in der Kopie). Restow führt sie nie
  auf dem Knoten oder im Labor selbst aus. Wer ein Skript anlegt oder ändert, braucht wie beim
  Setzen eines Hooks einen Step-up (eine Anmeldung aus den letzten zehn Minuten, docs/AGENT.md).

## 4. Gruppen mit Startreihenfolge

- Eine **Gruppe** ist eine geordnete Liste von Gästen desselben Knotens oder Clusters, jeder mit
  seinen Tests. Beispiel: `dc01` (Tests: DNS, LDAP) → `sql01` (Dienst, Port 1433) → `app01`
  (HTTP 200 auf `/login`).
- Ablauf: alle Kopien wiederherstellen und abschotten (wie heute), dann in Reihenfolge starten;
  der nächste startet erst, wenn die Tests des vorigen bestanden haben oder eine eingestellte
  Wartezeit vorbei ist (dann ist die Gruppe höchstens gelb).
- Alle Kopien einer Gruppe hängen an derselben isolierten Bridge und erreichen einander, sonst
  nichts. Ohne isolierte Bridge gibt es keine Gruppen (sie wären ohne Netz sinnlos).
- **Konsistenz:** Je Gast wird der Wiederherstellungspunkt gewählt, der dem gemeinsamen Zeitpunkt
  am nächsten liegt und nicht nach ihm entstand. Der Abstand steht im Ergebnis; über einer
  Schwelle (Vorschlag 2 Stunden) ist die Gruppe gelb ("Stände zu weit auseinander").
- **Ressourcen:** Speicher und Platz werden für die ganze Gruppe vorab geprüft (Summe der Gäste,
  gleiche Regeln wie beim Starttest). Reicht es nicht, wird nicht teilweise gestartet.
- Eine Gruppe belegt den Knoten wie ein Starttest: nie neben einer Sicherung, eine zur Zeit.
- Aufräumen wie heute in jedem Fall, mit Nachweis, dass jede Kopie die eigene ist.

## 5. Scan auf bekannte Schadsoftware

- Ergänzung zur Ransomware-Erkennung (docs/RANSOMWARE.md), die Veränderungen bewertet, nicht
  bekannte Schadprogramme. Ziel: vor einer Wiederherstellung wissen, ob ein Stand bekannte
  Schadsoftware enthält, und den letzten sauberen Stand finden.
- **Offline, über Dateien:** Der Scan liest einen Wiederherstellungspunkt über den bestehenden
  Lesezugang (Explorer bzw. Leser der Quelle), nie durch Starten des Systems. Damit gilt er für
  Rechner, Gäste, Dateifreigaben und Postfach-Anhänge gleichermaßen.
- **Scanner:** ein Open-Source-Scanner mit seinen öffentlichen Signaturen, als eigener, optionaler
  Container ohne Datenbankzugang und ohne Master-Key (wie das Labor), mit Signatur-Updates aus
  dessen eigener Quelle. Restow pflegt keine Signaturen. Welcher Scanner, ist Frage 4.
- **Ergebnis:** je Wiederherstellungspunkt "sauber nach Signaturstand X", "Fund" (Datei, Name
  der Signatur) oder "nicht geprüft" mit Grund. Ein Fund hält die Aufbewahrung an wie ein Verdacht
  der Ransomware-Erkennung und löst ein Ereignis aus. Beim Wiederherstellen zeigt Restow den
  letzten Stand ohne Fund an.
- **Aufwand:** volle Scans sind teuer. Vorschlag: Vollscan des neuesten Stands wöchentlich, sonst
  nur die seit dem letzten Scan neuen oder geänderten Dateien (die Änderungsliste liefert der
  Vergleich der Stände, den die Ransomware-Erkennung schon berechnet).

## 6. Nachweis und Anzeige

- Jeder Lauf (Starttest, Anwendungstests, Gruppe, Scan) ergibt einen Eintrag mit Zeitpunkt,
  Wiederherstellungspunkten, Tests mit Ergebnis und Ausgabe, Dauer bis "System gestartet" und
  bis "alle Tests bestanden".
- Die Seite Wiederherstellbarkeit zeigt je Gast bzw. Gruppe die letzte bestandene Stufe
  (Daten / Start / Anwendung) und die gemessene Zeit. Die Berichte (docs/NOTIFICATIONS.md)
  bekommen einen Abschnitt "Wiederherstellung bewiesen" mit diesen Zahlen, als Nachweis für
  Audits.
- Ereignisse: `app_test.failed` (rot), `app_test.unproven` (gelb), `group_test.*` entsprechend,
  `malware.found`; Gruppe Wiederherstellbarkeit im Benachrichtigungskatalog.

## 7. Tests

- Einheitentests der Bewertung: jede Kombination aus Start und Tests ergibt genau eine Farbe;
  ein nicht ausgeführter Test ist nie grün.
- Proxmox: den Integrationsplan auf echtem PVE (docs/PROXMOX.md 5.2) um einen Gast mit
  Webserver und einen mit PostgreSQL erweitern; Port-, HTTP-, Dienst- und Befehlstest grün, je ein
  absichtlich falscher Test rot; eine Gruppe aus zwei Gästen, deren zweiter den ersten braucht.
- Prüfnetz: Der Namespace erreicht nur die Bridge (Test: keine Route, kein DNS nach außen), und er
  ist nach jedem Lauf weg, auch nach einem Abbruch.
- Scan: ein Stand mit der EICAR-Testdatei ergibt einen Fund, derselbe ohne sie "sauber"; ein
  Scanner ohne Signaturen ergibt "nicht geprüft", nie "sauber".
- Jede neue Aussage kommt ins Aussagen-Register (docs/CLAIMS.md) mit ihrem Test.

## 8. Meilensteine (Vorschlag)

| | Inhalt |
|---|---|
| A1 | Anwendungstests auf Proxmox VE im Gast: `service`, `command`, `script` über `qm guest exec` / `pct exec`, Vorlagen, Bewertung, Anzeige |
| A2 | Prüfnetz auf der isolierten Bridge, `port` und `http` |
| A3 | Gruppen mit Startreihenfolge und gemeinsamer Ressourcenprüfung |
| A4 | Nachweis in Wiederherstellbarkeit und Berichten, gemessene Wiederherstellungszeit |
| A5 | Scan auf bekannte Schadsoftware als optionaler Container |
| A6 | Anwendungstests in der Startprobe der Rechner (Probemodus des Agenten, Ergebnis über die serielle Konsole), nach W6 |

A1 ist klein und nutzt fast nur Vorhandenes; A1 bis A4 betreffen nur `restow-pve`, Worker und
Oberfläche. A5 ist unabhängig von den anderen.

## 9. Offene Fragen an den Maintainer

1. ~~**Einordnung**~~: entschieden (Dezember 2026): A1 und A2 als kleines Paket in 0.6.x, A3 und
   A4 mit 0.7, A5 und A6 später.
2. ~~**Edition**~~: entschieden (Dezember 2026): Anwendungstests ab Business. Gruppen und Scan
   noch offen (mit A3 bzw. A5).
3. ~~**Skripte**~~: entschieden (Dezember 2026): eigene Skripte zulassen, neben den festen
   Testarten mit Vorlagen.
4. **Scanner:** Welcher Open-Source-Scanner, und darf der optionale Container seine Signaturen
   selbst aus dem Netz laden?
5. **Gruppen über Knoten hinweg:** Gäste auf verschiedenen Knoten eines Clusters zusammen prüfen
   (braucht eine isolierte Bridge über Knoten, etwa ein eigenes VLAN ohne Uplink) oder in A3 nur
   je Knoten?
6. **Schwellen:** Wartezeit je Test entschieden (Dezember 2026): vom Admin je Test einstellbar,
   Standard 10 Minuten (3.1). Offen: Abstand der Stände in einer Gruppe 2 Stunden (A3), Takt des
   Vollscans wöchentlich (A5).
