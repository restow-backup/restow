# Kriterien für Restow 1.0

Entwurf, Stand 0.6.4 (Dezember 2026). Restow 1.0 ist kein Funktionsumfang, sondern ein
Versprechen: Ein Betreiber darf Restow als einziges Backup einsetzen, `:latest` zeigt auf
eine stabile Version, und Änderungen folgen SemVer. Jedes Kriterium unten ist prüfbar und
nennt seinen Beleg. 1.0 kommt, wenn alle erfüllt sind, über einen Release Candidate.

Was bis dahin nicht in der Praxis belegt ist, verhindert 1.0 nicht, sondern trägt in
Oberfläche, Dokumentation und Changelog den Vermerk **Vorschau** und gehört nicht zum
Versprechen von 1.0.

## A. In der Praxis belegt

Belegt heißt: auf echten Systemen im Betrieb, nicht nur gegen Simulatoren in CI.

| Nr. | Kriterium | Stand | Beleg |
|-----|-----------|-------|-------|
| A1 | Microsoft 365: einzelne Elemente aus Postfächern und OneDrive wiederhergestellt | erfüllt | Täglicher Einsatz seit Oktober 2026, intern und bei Kunden, alle Wiederherstellungen fehlerfrei |
| A2 | Microsoft 365: ein ganzes Postfach wiederhergestellt und gegen das Original verglichen | offen | |
| A3 | SharePoint, Gruppen und Teams: je eine Wiederherstellung in der Praxis, sonst Vorschau | offen | |
| A4 | Agent Linux: Sicherung und Dateiwiederherstellung auf echten Maschinen | teilweise | Sicherungen seit Wochen im Betrieb; die gefundenen Fehler sind in späteren Versionen behoben, seit 0.5 und 0.6 stabil. Eine Wiederherstellung ist noch zu bestätigen |
| A4b | Agent Windows: Sicherung und Dateiwiederherstellung auf echten Maschinen, sonst Vorschau | offen | Windows ist seit 0.5.0 als Vorschau gekennzeichnet |
| A5 | Proxmox VE: Sicherung, Wiederherstellung und Boot-Test auf einem echten Knoten | teilweise | Seit Wochen im Betrieb; die gefundenen Fehler sind in späteren Versionen behoben, seit 0.5 und 0.6 stabil. Wiederherstellung und Boot-Test sind noch zu bestätigen |
| A6 | Bare Metal: eine Wiederherstellung auf echter Hardware, sonst Vorschau | offen | Bisher nur in CI unter QEMU/KVM (Known Issue seit 0.5.0) |
| A7 | IMAP und Dateifreigaben: Wiederherstellung gegen echte Server | Angabe offen | Release-Smoke nur gegen Testserver und Samba |

## B. Bekannte Probleme

| Nr. | Kriterium | Stand |
|-----|-----------|-------|
| B1 | Eine aktuelle Liste statt der Kette „The known issues of 0.x still apply“: jeder Eintrag seit 0.1.0 (rund 100) ist behoben, als dauerhafte Grenze dokumentiert oder als überholt gestrichen | offen |
| B2 | Kein offener Eintrag kann Daten verlieren oder eine Sicherung grün zeigen, die sich nicht wiederherstellen lässt | offen, folgt aus B1 |
| B3 | Was nur gegen Simulatoren getestet ist (Graph-API, S3-Ausfälle, SQL-Server-Prüfung im Modul „Datenbanken“, Postfachzählung der Lizenzgrenzen), ist entweder durch A belegt oder als Grenze benannt | offen |

## C. Release-Pipeline

| Nr. | Kriterium | Stand |
|-----|-----------|-------|
| C1 | Drei Releases in Folge ohne Neustart eines Jobs und ohne Folgerelease wegen der Pipeline | 0 von 3 (0.6.3 gescheitert, 0.6.4 mit einem Neustart) |
| C2 | Defender meldet den signierten Windows-Agenten nicht | Einreichung läuft |
| C3 | Der Upgrade-Pfad von der letzten 0.6.x auf 1.0 läuft im Release-Smoke (Check 1) grün | offen, prüft der Release Candidate |

## D. Versprechen ab 1.0

| Nr. | Kriterium | Stand |
|-----|-----------|-------|
| D1 | Schriftlich festgelegt, was ein Breaking Change ist: Integrations-API (Vertrag), `docker-compose.yml`, Datenbankmigrationen ohne Rückweg, Agent und Server verschiedener Versionen, Lizenzformat | offen |
| D2 | `SECURITY.md` nennt, welche Versionen Sicherheitskorrekturen bekommen (heute: nur die neueste 0.x) | offen |
| D3 | README und `SECURITY.md` tragen nicht mehr „beta“ und „not as your only one“ | mit 1.0.0 |
| D4 | Docker-Tags `:<version>`, `:MAJOR.MINOR`, `:MAJOR`, `:latest` | vorhanden (`scripts/ci/release-lib.mjs`) |

## Ablauf

1. A bis D sind erfüllt oder als Vorschau ausgenommen.
2. `1.0.0-rc.1` wird veröffentlicht. Ein Release Candidate bekommt nur `:<version>`, nicht
   `:latest`, und erreicht nur, wer ihn ausdrücklich wählt.
3. Mindestens vier Wochen im Betrieb ohne Befund, der Daten verlieren kann oder ein falsches
   Grün zeigt. Ein solcher Befund führt zu `rc.2` und beginnt die vier Wochen neu.
4. `1.0.0` aus demselben Stand wie der letzte Release Candidate, nur mit geänderter Version.
