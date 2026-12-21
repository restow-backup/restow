# Globale Suche (Entwurf)

Stand: Planung, nichts davon ist umgesetzt (Dezember 2026). Ziel-Releases: S1 und S2 in 0.7,
S3 in 0.8, S4 in 0.9, S5 danach (nach der Messung). Wunsch des
Maintainers (Dezember 2026): eine Suche mit **Strg+K** über **alle Mandanten** hinweg, nach
**Dateinamen und Inhalten** aller Sicherungen. Anlass: Wer nicht weiß, wo eine Datei lag, kann
sie auch schlecht wiederherstellen; eine Suche ist dann wertvoller als ein Verzeichnisbaum.

Entscheidungen des Maintainers (Dezember 2026):

- **Palette und Namenssuche (S1 bis S3) in allen Editionen**, die **Inhaltssuche (S4, S5) ab
  Business**.
- **Mandanten-Rollen bekommen die Suche gleich mit**, im eigenen Mandanten und im Rahmen ihrer
  Rolle (Abschnitt 6).
- **Die Inhaltssuche ist ab Werk aus** und wird je Mandant eingeschaltet (Abschnitt 5.3).
- **Erst messen**: Die Inhaltssuche beginnt mit dem Volltext von PostgreSQL; ein eigener
  Suchdienst kommt nur, wenn die Messung in Abschnitt 5.4 es verlangt.
- **Grenzen beim Auslesen**: Dateien bis 50 MB, höchstens 1 MB Text je Datei (Abschnitt 5.1).

## 0. Kurzfassung

- **Ein Suchfeld für alles**, geöffnet mit Strg+K (macOS: Cmd+K) auf jeder Seite: Mandanten,
  geschützte Objekte, Aufträge, Seiten und Einstellungen, und vor allem **Dateien und Elemente
  in den Sicherungen**.
- **Treffer führen zur Wiederherstellung**: Ein Treffer zeigt, in welchen Sicherungsständen das
  Element liegt, und öffnet die vorhandene Wiederherstellung mit diesem Element und Stand.
- **Nur im Rahmen der Rechte**: über alle Mandanten nur für das Provider-Team, und dort nur für
  die Mandanten, die ein Mitglied betreut. Jede Suche steht im Audit-Protokoll.
- **Namen zuerst, Inhalte danach**: Die Suche nach Namen und Pfaden baut auf Daten, die Restow
  für die meisten Quellen schon in der Datenbank hat. Für Rechner und Proxmox-VMs fehlt ein
  Katalog; den baut der Worker nach jeder Sicherung. Die Suche in **Inhalten** braucht einen
  eigenen Index aus ausgelesenem Text. Der kostet Platz und Rechenzeit und liegt unverschlüsselt
  vor; deshalb nur nach Einschalten je Mandant.

## 1. Ausgangslage

| Quelle | Namen und Pfade in der Datenbank | Inhalte durchsuchbar |
|--------|----------------------------------|----------------------|
| Microsoft 365 (Postfach, OneDrive, SharePoint, Gruppen), IMAP | ja, `manifest_versions` (Name, Pfad, Metadaten wie Betreff und Absender, Versionen über Sicherungsstände, gelöschte Elemente) | nein |
| Archiv (Journal, IMAP-Archiv) | ja | ja, Volltext über Betreff, Text und Umschlag (`archive.ts`, `archive.searched` im Audit) |
| Dateifreigaben | ja, `file_share_catalog` mit Trigramm-Index auf dem Namen | nein |
| Rechner (Agent, Linux und Windows) | nein, nur in den restic-Snapshots; der Explorer liest live | nein |
| Proxmox VE, Container | nein, wie Rechner (restic) | nein |
| Proxmox VE, VMs | nein; der Explorer liest die Platten live aus dem Chunk-Speicher (`packages/core/src/pve/guestfs`, ext, XFS, NTFS, FAT) | nein |
| Datenbanken | Datenbank- und Sicherungsnamen | nein, und nicht vorgesehen |

Die **Befehlspalette** (Strg+K) gibt es seit 0.2: Seiten, Mandantenwechsel, Darstellung, Sprache,
Konto und, ab zwei Zeichen, die geschützten Objekte des aktiven Mandanten
(`apps/web/src/components/command-palette`). S1 baut sie aus, statt eine neue zu bauen.

`manifest_versions` hat heute nur Indizes je geschütztem Objekt (Pfad, übergeordneter Pfad,
Element-Id), keinen Index über Namen quer über Objekte oder Mandanten.

## 2. Ziele und Nicht-Ziele

Ziele:

- Antwort auf "Wo lag die Datei `Angebot_Müller.docx`?" in **unter zwei Sekunden**, über alle
  betreuten Mandanten, auch für gelöschte Dateien und ältere Sicherungsstände.
- Ein Treffer ist **einen Klick** von der Wiederherstellung entfernt.
- Skaliert für große MSPs mit Hunderten Mandanten: Suche zuerst über Indizes, nie über
  Speicherziele.

Nicht-Ziele:

- Suche in verschlüsselten Speicherzielen zur Laufzeit. Gesucht wird nur in Indizes.
- Inhalte von Datenbank-Sicherungen. Dateien in VMs schon, soweit der vorhandene Leser ihr
  Dateisystem kennt (Abschnitt 4.1).
- Ändernde Befehle aus der Suche. Die Palette führt zu Seiten und Masken, sie tut nichts selbst.

## 3. Die Palette (Strg+K)

- Öffnet sich über jeder Seite, schließt mit Esc, bedienbar nur mit der Tastatur.
- **Ohne Eingabe**: zuletzt besuchte Objekte und Suchen.
- **Mit Eingabe**: Treffer gruppiert, die ersten fünf je Gruppe, "alle anzeigen" öffnet die
  Ergebnisseite:
  1. **Navigation**: Seiten und Einstellungen ("Speicherziele", "Lizenz").
  2. **Mandanten**.
  3. **Geschützte Objekte**: Postfächer, Konten, Rechner, Freigaben, VMs, Datenbanken.
  4. **Aufträge und Läufe** (nach Name, Läufe nach Id).
  5. **Dateien und Elemente** in Sicherungen (Abschnitt 4).
  6. **Inhalte**, wenn eingeschaltet (Abschnitt 5).
- **Einschränken mit Präfixen**, wie man es aus Paletten kennt: `t:` Mandant, `f:` Dateien,
  `m:` Mails, `in:` Inhalte, `@<mandant>` grenzt auf einen Mandanten ein; dazu Filter für Zeitraum,
  Quelle, "auch gelöschte".
- Gruppen 1 bis 4 kommen sofort (kleine Tabellen), 5 und 6 werden nachgeladen und erscheinen,
  sobald sie da sind. Eine laufende Suche wird bei jeder neuen Eingabe abgebrochen.

## 4. Suche nach Namen und Pfaden

### 4.1 Index

- **Microsoft 365 und IMAP**: Trigramm-Index auf `lower(name)` von `manifest_versions`, wo
  `pg_trgm` verfügbar ist, wie bei den Freigaben (Migration 0035). Ohne `pg_trgm` nur
  Präfixsuche. Für Mails zusätzlich Betreff und Absender aus den Metadaten in einer eigenen,
  schmalen Spalte (`search_name`), damit der Index nicht das ganze JSON trägt.
- **Freigaben**: vorhandener Katalog.
- **Rechner und Proxmox-Container**: neuer **Katalog** `endpoint_catalog` nach dem Muster von
  `file_share_catalog`: eine Zeile je Version einer Datei, gültig von Sicherungsstand bis
  Sicherungsstand. Der **Worker** baut ihn nach jeder erfolgreichen Sicherung aus `restic ls
  --json` auf dem Server, nicht auf dem Agenten, und trägt nur die Unterschiede zum vorigen Stand
  ein. Aufbewahrung und Löschen der Sicherungsstände räumen den Katalog mit auf.
- **Proxmox-VMs**: derselbe Katalog, gefüllt vom vorhandenen Leser der VM-Platten
  (`packages/core/src/pve/guestfs`) in einem Kindprozess wie beim Durchblättern. Er durchläuft
  nach jeder Sicherung die lesbaren Dateisysteme; das kostet bei großen VMs Lesezeit aus dem
  Chunk-Speicher (Frage 1). Nicht lesbare Dateisysteme (btrfs, ZFS, BitLocker …) fehlen, und die
  Suche sagt das je VM.
- **Erster Aufbau** für bestehende Sicherungen als Hintergrundaufgabe je Objekt, mit niedriger
  Priorität und sichtbarem Fortschritt; bis dahin sagt die Suche "Katalog für 12 Rechner im Aufbau".

### 4.2 Abfrage

- Erst die **Mandanten** des Benutzers, dann je Quelle die Indizes, zusammengeführt nach Relevanz
  (genauer Name vor Teilwort, jüngerer Stand vor älterem).
- Höchstens 200 Treffer je Quelle und Seite, Zeitgrenze 5 Sekunden je Teilabfrage; was länger
  dauert, erscheint als "nicht vollständig, bitte eingrenzen".
- Ein Treffer zeigt: Name, Pfad, Mandant, Objekt, Größe, Zeitraum der Sicherungsstände, in denen
  er liegt, und "gelöscht seit …", falls die Quelle ihn entfernt hat.

### 4.3 Platz

Ein Trigramm-Index braucht grob das Ein- bis Zweifache der indizierten Namen (Schätzung, vor dem
Bau zu messen). `docs/SIZING.md` bekommt eine Zeile dazu; Installation › Datenbank zeigt die
Größe der Suchindizes.

## 5. Suche in Inhalten

### 5.1 Was durchsucht wird

- **Mails** (Microsoft 365 und IMAP): Betreff, Text, Absender und Empfänger, wie im Archiv.
- **Dokumente** in OneDrive, SharePoint, Freigaben und auf Rechnern: Text aus PDF, Office-Formaten
  und reinen Textdateien, bis 50 MB je Datei und mit höchstens 1 MB Text je Datei (Entscheidung
  Dezember 2026). Größere Dateien bleiben über Namen und Pfad auffindbar; ein Treffer zeigt, wenn
  nur der Anfang einer Datei im Index steht.
- Keine Bilder (keine Texterkennung), keine Archive, keine verschlüsselten Dateien.

### 5.2 Index

- Text wird **beim Sichern** ausgelesen, solange die Daten ohnehin entschlüsselt vorliegen, nicht
  später aus dem Speicher.
- **Kleiner Umfang**: PostgreSQL-Volltext (`tsvector`) wie im Archiv.
- **Großer Umfang**: ein eigener Suchdienst im Stack, der nur den Index hält, nur wenn die
  Messung in 5.4 es verlangt (Entscheidung Dezember 2026: erst messen).

### 5.3 Abwägung

- Der Index enthält **lesbaren Text** aus den Sicherungen. Die Sicherungen selbst sind je Mandant
  verschlüsselt; der Index liegt in der Datenbank wie heute schon der Text des Archivs. Wer die
  Datenbank hat, kann den Text lesen.
- Deshalb **aus bei Auslieferung** und **je Mandant einzuschalten** (Entscheidung Dezember 2026),
  mit genau diesem Hinweis. Einschalten darf das Provider-Team; der `tenant_admin` sieht, ob sie an
  ist, und kann sie für seinen Mandanten ausschalten. Ein- und Ausschalten stehen im
  Audit-Protokoll. Der Index wird beim Ausschalten gelöscht.
- Nach dem Einschalten erfasst der Index, was ab dann gesichert wird. Ältere Sicherungsstände
  kommen nur auf ausdrücklichen Wunsch hinzu (Nachindizieren aus dem Speicher, mit Fortschritt und
  niedriger Priorität), weil dafür alle Daten noch einmal gelesen und entschlüsselt werden.
- Der Platzbedarf liegt erfahrungsgemäß bei einem kleinen Teil der Originaldaten, kann bei vielen
  Textdokumenten aber deutlich wachsen; die Einstellung zeigt die Größe je Mandant.

### 5.4 Messung vor S5

Vor dem Bau der Dokumentensuche (S5) misst eine Testreihe den PostgreSQL-Volltext mit erzeugten
Daten in drei Größen: 10, 100 und 1.000 Mandanten mit je 50.000 Mails und 20.000 Dokumenten
(Text aus öffentlichen Quellen, gemischte Sprachen). Gemessen werden:

| Größe | Grenze für "PostgreSQL reicht" |
|-------|--------------------------------|
| Antwortzeit einer Suche über alle betreuten Mandanten (p95) | unter 2 Sekunden |
| Antwortzeit innerhalb eines Mandanten (p95) | unter 1 Sekunde |
| Zusätzliche Zeit je Sicherung durch das Indizieren | unter 10 % |
| Größe des Index gegenüber dem ausgelesenen Text | unter dem Dreifachen |
| Dauer von `VACUUM` und Aufbewahrung auf den Indextabellen | ohne Rückstau über eine Nacht |

Hält PostgreSQL alle Grenzen in der größten Stufe, bleibt es dabei. Reißt es eine Grenze erst ab
einer Größe, nennt `docs/SIZING.md` diese Größe als Schwelle, ab der der Suchdienst empfohlen wird,
und er wird als eigener Meilenstein geplant. Die Ergebnisse kommen als Bericht in den Entwurf.

## 6. Rechte und Mandanten

- **Provider-Team**: über alle Mandanten, die es betreut (`provider_member_tenants`). Ein
  Mitglied mit ausgewählten Mandanten findet nur dort etwas.
- **Mandanten-Rollen** (ab S1, Entscheidung Dezember 2026): nur im eigenen Mandanten. Gefunden
  wird nur, was die Rolle heute schon sehen und wiederherstellen darf: `tenant_admin` und
  `tenant_restore` alles des Mandanten, `tenant_user` nur seine eigenen Objekte. Navigation und
  Objekte in der Palette folgen denselben Grenzen; Seiten, die die Rolle nicht öffnen darf,
  erscheinen nicht. Die Palette trägt das Branding des MSP.
- Die Abfragen laufen unter Row Level Security wie jede andere; mandantenübergreifend nur über die
  Rolle des Provider-Teams, nie über eine Sonderrolle der Suche.
- **Audit**: jede Suche über Sicherungen als `search.performed` (Suchbegriff, Bereich, Zahl der
  Treffer), Inhaltssuchen als `search.content_performed`. Das Öffnen eines Treffers zur
  Wiederherstellung ist ohnehin auditiert.
- **Archiv-Inhalte**: wer das Archiv nicht sehen darf, bekommt auch keine Archivtreffer.

## 7. Verbindung zum KI-Assistenten

Der KI-Assistent (docs/AI-ASSISTANT.md) bekommt ein lesendes Werkzeug `search_backups`, das genau
diese Suche mit den Rechten des Benutzers aufruft. Inhaltstreffer gehen dabei nur als Name und
Fundstelle an den Anbieter, nie als Text der Datei.

## 8. Tests

- Rechte: Teammitglied mit ausgewählten Mandanten; `tenant_admin`, `tenant_restore` und
  `tenant_user` sehen genau, was sie heute in der Wiederherstellung sehen; Archiv ohne Recht;
  Seiten ohne Recht fehlen in der Palette.
- Katalog der Rechner: Unterschiede zwischen Sicherungsständen, gelöschte Dateien, Aufbewahrung
  räumt auf, Wiederaufbau nach Abbruch.
- Leistung: Messung mit erzeugten Daten in Größen von `docs/SIZING.md` (100, 1.000 Mandanten),
  Ziel unter zwei Sekunden für Namen.
- Inhalte: Auslesen je Format, Größengrenzen, Löschen des Index beim Ausschalten.
- Wiederherstellung aus einem Treffer öffnet das richtige Element im richtigen Stand.

## 9. Meilensteine (Vorschlag)

| | Inhalt |
|---|---|
| S1 (0.7) | Vorhandene Palette: für das Provider-Team Objekte und Rechner aller betreuten Mandanten, Treffer wechseln den Mandanten (umgesetzt, `features/search`); Aufträge und Läufe folgen mit S2 |
| S2 (0.7) | Namen und Pfade in Microsoft 365, IMAP und Freigaben, mit Sprung in die Wiederherstellung (umgesetzt in der Palette, `features/search/backups.ts`; eine eigene Ergebnisseite und Aufträge und Läufe folgen) |
| S3 (0.8) | Katalog für Rechner und Proxmox-Container, Aufbau für bestehende Sicherungen; danach Proxmox-VMs |
| S4 (0.9) | Inhalte von Mails, je Mandant einschaltbar |
| S5 (danach) | Messung (5.4), danach Inhalte von Dokumenten |

## 10. Offene Fragen an den Maintainer

1. **Proxmox-VMs** in den Katalog: nach jeder Sicherung (Vorschlag), seltener (z. B. nur nach der
   ersten Sicherung des Tages), oder nur auf Wunsch je VM?
