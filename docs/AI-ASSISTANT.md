# KI-Assistent (Entwurf)

Stand: Planung, nichts davon ist umgesetzt (Dezember 2026). Ziel-Releases: K1 bis K3 in 0.8,
K4 und K5 in 0.9, K6 danach. Wünsche des
Maintainers (Dezember 2026):

- Ein **Chat** in der Oberfläche, der Verlauf wird **lokal auf dem Server** gespeichert, die
  Antworten kommen per **SSE** gestreamt.
- Die KI darf **zeigen** und **Buttons, Links und Masken liefern**, aber **nie etwas ändern**.
- Anbieter: **Claude** (Anthropic), **OpenAI** und **OpenAI-kompatible Dienste**. In den
  Einstellungen: Anbieter aus einer Liste wählen, Endpunkt und Schlüssel eingeben, speichern,
  prüfen, Modell auswählen.
- Der Assistent kommt **in allen Stufen (K1 bis K5) ab der Business-Edition**.
- **Zunächst nur das Provider-Team** chattet. Mandanten-Rollen bekommen den Chat in einer späteren
  Stufe (K6).
- **Neue Mandanten starten mit eingeschalteter KI**, abschaltbar je Mandant.
- **Ein Mandant darf einen eigenen Schlüssel mitbringen** (eigener Vertrag des Kunden mit einem
  Anbieter), Abschnitt 7.4.
- **Namen und Adressen gehen unverändert** an den Anbieter, ohne Platzhalter (Abschnitt 8).
- **Endpunkte im eigenen Netz dürfen `http` nutzen**, mit Warnung (Abschnitt 2.3).

## 0. Kurzfassung

- **Nur lesen, technisch erzwungen**: Die KI bekommt ausschließlich lesende Werkzeuge. Jedes läuft
  in einer **Datenbank-Transaktion `READ ONLY`** und mit den Rechten des angemeldeten Benutzers
  (Row Level Security wie jede andere Anfrage). Ein schreibendes Werkzeug gibt es nicht, auch
  nicht versteckt.
- **Aktionen sind Vorschläge**: Die KI kann Links zu Seiten und vorausgefüllte Masken anbieten.
  Gespeichert wird erst, wenn der Benutzer in der vorhandenen Maske selbst bestätigt, über die
  vorhandene API mit ihren Prüfungen und ihrem Audit-Eintrag.
- **Die KI sieht nur, was der Benutzer sieht.** Ein Mandanten-Benutzer bekommt keine Daten
  anderer Mandanten, auch nicht über die KI. Jede Unterhaltung hat einen festen **Bereich**:
  ein Mandant oder, nur für das Provider-Team, alle freigegebenen Mandanten (Abschnitt 7).
- **Inhalte von Sicherungen verlassen die Installation nie**: keine Mailtexte, keine Dateien,
  keine Anhänge. Was an den Anbieter geht, sind Metadaten (Aufträge, Fehler, Namen von Objekten,
  Zustände), und auch das nur nach ausdrücklichem Einschalten (Abschnitt 8).
- **Verlauf in PostgreSQL**, je Benutzer, mit Aufbewahrungsfrist. Nur der Benutzer selbst sieht
  seine Unterhaltungen.
- **Drei Anbietertypen** hinter einer gemeinsamen Schnittstelle: Claude über das offizielle
  Anthropic-SDK, OpenAI und OpenAI-kompatible Dienste über das OpenAI-SDK mit eigenem Endpunkt.

## 1. Ausgangslage

Was es schon gibt und trägt:

- **Verschlüsselter Geheimnisspeicher** (`packages/core/src/secret-seal.ts`, Tabelle `secrets`):
  AES-256-GCM, Schlüssel für Installationsgeheimnisse aus dem Hauptschlüssel abgeleitet. Dort
  liegt auch der API-Schlüssel des KI-Anbieters.
- **Rollen** (`apps/api/src/middleware/rbac.ts`): `provider_admin`, `tenant_admin`,
  `tenant_restore`, `tenant_user`, dazu Row Level Security je Mandant.
- **SSE** gibt es schon für die Ereignisse eines Auftrags (`routes/v1/jobs.ts`), Caddy reicht den
  Strom ungepuffert durch.
- **Lese-Audit** für API-Schlüssel (`features/apikeys/read-audit.ts`): dasselbe Muster für das,
  was die KI liest.
- Lesende Dienste für fast alles, was ein Chat beantworten soll: Aufträge, Läufe, Fehler,
  Warnungen, Speicher, Kapazität, Wiederherstellungspunkte, Lizenz und Nutzung.

## 2. Anbieter und Einstellungen

### 2.1 Die Maske

Installation › KI-Assistent, nur `provider_admin`, Änderungen am Schlüssel mit frischer Anmeldung:

1. **Anbieter** (Auswahlliste): Anthropic (Claude), OpenAI, OpenAI-kompatibel.
2. **Endpunkt**: bei Anthropic und OpenAI vorbelegt und ausgegraut, bei "OpenAI-kompatibel"
   Pflicht (z. B. `https://inference.example.com/v1`).
3. **API-Schlüssel**: wird versiegelt gespeichert und nie wieder ausgegeben. Danach zeigt die
   Maske nur "gespeichert, endet auf …4f2a" und "Ersetzen".
4. **Speichern und prüfen**: Restow ruft die Modellliste des Anbieters ab. Gelingt das, ist der
   Zugang geprüft; sonst zeigt die Maske den Grund (Schlüssel abgelehnt, Endpunkt nicht
   erreichbar, Zertifikat ungültig, keine Modellliste).
5. **Modell**: Auswahl aus der abgerufenen Liste. Bei Claude ist `claude-opus-5-5` vorgewählt, wenn
   der Schlüssel es anbietet. Liefert ein kompatibler Dienst keine Liste, ist der Modellname frei
   eingebbar.
6. **Testnachricht**: eine kurze Frage an das gewählte Modell, mit Antwortzeit. Erst danach lässt
   sich der Assistent einschalten.

Audit: `ai.settings.updated`, `ai.key.replaced`, `ai.enabled`, `ai.disabled`.

### 2.2 Eine Schnittstelle, drei Adapter

```text
interface ChatProvider {
  listModels(): Promise<ModelInfo[]>
  stream(request: ChatRequest, signal: AbortSignal): AsyncIterable<ChatEvent>
}
ChatEvent = text.delta | tool.call | message.end (usage, stop reason) | error
```

- **Anthropic**: offizielles SDK `@anthropic-ai/sdk`, nicht dessen OpenAI-kompatible Schnittstelle.
  Modellliste über `client.models.list()`, Antworten über `client.messages.stream()`.
  - Denken adaptiv, wie es die aktuellen Modelle ohnehin tun; Gründlichkeit über
    `output_config.effort` (Einstellung, Vorschlag `medium`).
  - Werkzeugwahl nur `auto` (erzwungene Werkzeugwahl lehnen die aktuellen Modelle ab).
  - Gleichbleibender Systemtext und feste Werkzeugliste vorn, mit Prompt-Caching, damit lange
    Unterhaltungen nicht jedes Mal voll bezahlt werden.
  - `stop_reason: "refusal"` wird als eigene Meldung angezeigt; wo das Modell es unterstützt, mit
    der serverseitigen Ausweichmöglichkeit des Anbieters (`fallbacks`).
  - Inhaltsblöcke einer Antwort (auch Denkblöcke) werden unverändert gespeichert und beim nächsten
    Zug unverändert zurückgegeben.
- **OpenAI**: offizielles SDK `openai`, Modellliste über `/v1/models`.
- **OpenAI-kompatibel**: dasselbe SDK mit eigenem `baseURL`. Was ein Dienst nicht kann (Werkzeuge,
  Streaming, Modellliste), erkennt die Prüfung in 2.1 und sagt es; ohne Werkzeuge kann der
  Assistent nur allgemein antworten, nicht aus der Installation.

### 2.3 Netz

- **`https`** für jeden Endpunkt im Internet.
- **`http` nur im eigenen Netz** (Entscheidung Dezember 2026), für selbst betriebene Modelle: nur
  wenn der Name auf eine private Adresse auflöst (IPv4 10/8, 172.16/12, 192.168/16, IPv6 fc00::/7),
  geprüft bei jeder Verbindung, nicht nur beim Speichern. Die Maske warnt deutlich, dass Fragen,
  Antworten, gelesene Daten und der Schlüssel dann unverschlüsselt durch das Netz gehen, und
  verlangt eine Bestätigung. Installation › KI-Assistent zeigt den Endpunkt danach dauerhaft als
  "unverschlüsselt"; der Audit-Eintrag nennt es.
- Der Endpunkt wird nur von `provider_admin` gesetzt (ein eigener Schlüssel je Mandant auch vom
  Provider-Team). Trotzdem lehnt Restow Adressen ab, die auf den Host selbst (Loopback),
  Link-Local- oder Metadaten-Adressen zeigen, damit das Feld kein Weg in interne Dienste von
  Restow wird.
- Zeitgrenzen: Aufbau 10 Sekunden, Antwort ohne neues Ereignis 120 Sekunden.

## 3. Chat und Verlauf

### 3.1 Speicherung

- `ai_conversations`: id, Benutzer, Titel, Anbieter und Modell beim Anlegen, erstellt, zuletzt
  geändert.
- `ai_messages`: Unterhaltung, Rolle, Inhalt (JSON: die Blöcke des Anbieters unverändert und ein
  einheitlicher Text daneben), Werkzeugaufrufe und ihre Ergebnisse, Verbrauch in Tokens,
  Stop-Grund, Zeit.
- **Nur der Benutzer selbst** liest seine Unterhaltungen, auch kein `provider_admin`
  (Row Level Security auf dem Benutzer). Löschen kann er jede einzeln oder alle.
- **Aufbewahrung**: Einstellung, Vorschlag 90 Tage nach der letzten Nachricht, dann gelöscht.
- Die Unterhaltungen liegen in der Datenbank und damit auch in deren Sicherungen und Dumps.
- Wechselt der Anbieter oder das Modell, läuft eine alte Unterhaltung aus dem einheitlichen Text
  weiter; anbieterspezifische Blöcke werden dann nicht mitgeschickt.

### 3.2 Lange Unterhaltungen

Ab einer Grenze (Vorschlag: 80 % des Kontextfensters des Modells) bietet der Chat "Neue
Unterhaltung mit Zusammenfassung" an. Alte Werkzeugergebnisse werden vorher gekürzt, weil sie den
meisten Platz brauchen und sich jederzeit neu lesen lassen.

## 4. Streaming (SSE)

- `POST /api/v1/ai/conversations/:id/messages` nimmt die Frage an und antwortet mit
  `text/event-stream`.
- Ereignisse: `message.start`, `text.delta`, `tool.start` (mit lesbarer Zeile, z. B. "Lese die
  fehlgeschlagenen Läufe von gestern"), `tool.end`, `action` (Abschnitt 6), `message.end`
  (Verbrauch), `error`. Jedes mit fortlaufender `id`.
- Kommentarzeile alle 15 Sekunden, damit keine Zwischenstation die Verbindung schließt.
- **Der Zug läuft auf dem Server weiter**, wenn der Browser die Verbindung verliert, und wird
  vollständig gespeichert. `GET /api/v1/ai/conversations/:id/stream` mit `Last-Event-ID` setzt an
  der letzten empfangenen Stelle fort.
- `POST /api/v1/ai/conversations/:id/cancel` bricht die Anfrage beim Anbieter ab; gespeichert
  wird, was bis dahin kam, mit dem Vermerk "abgebrochen".
- Höchstens ein laufender Zug je Unterhaltung.

## 5. Werkzeuge (nur lesend)

Vorschlag für den Anfang:

| Werkzeug | Liest |
|----------|-------|
| `find_objects` | geschützte Objekte nach Name, Mandant, Art |
| `list_runs` | Läufe mit Zustand, Zeitraum, Fehlercode |
| `get_run` | einen Lauf mit Fehlern und gekürztem Protokoll |
| `list_failures` | offene Fehler und Warnungen, gruppiert |
| `get_storage` | Speicherziele, Belegung, Prüfergebnisse, Wiederherstellungsmodus |
| `get_capacity` | Auslastung, Warteschlange, Prognose |
| `list_restore_points` | Wiederherstellungspunkte eines Objekts |
| `get_license_usage` | Edition, Grenzen, Nutzung (nur `provider_admin`) |
| `search_docs` | die mitgelieferte Dokumentation, lokal durchsucht |

Regeln:

- Jedes Werkzeug ruft einen vorhandenen lesenden Dienst auf, mit dem Mandanten- und Rollen-Kontext
  des Benutzers, in einer Transaktion `READ ONLY`. Ein Programmierfehler, der doch schreiben
  wollte, scheitert an PostgreSQL.
- Ergebnisse werden **gekürzt** (Vorschlag: höchstens 50 Zeilen, 20 KB) und **bereinigt**: keine
  Geheimnisse, keine Schlüssel, keine Token, keine Inhalte von Sicherungen.
- Jeder Werkzeugaufruf landet im **Lese-Audit** (wer, welches Werkzeug, welcher Mandant, wie viele
  Zeilen), wie die Lesezugriffe von API-Schlüsseln.
- Werkzeugergebnisse enthalten fremden Text (Betreffzeilen, Dateinamen, Fehlermeldungen fremder
  Systeme). Ein solcher Text kann versuchen, die KI umzulenken. Weil es kein schreibendes Werkzeug
  gibt und Aktionen nur Vorschläge sind, kann daraus keine Änderung werden; Links werden zusätzlich
  geprüft (Abschnitt 6).

## 6. Aktionen: Links und Masken

Die KI liefert Aktionen über ein eigenes Werkzeug `suggest_action` mit festem Schema. Die
Oberfläche zeigt sie als Buttons unter der Antwort.

- **Link**: `{ "type": "link", "route": "<id>", "params": { ... } }`. `route` stammt aus einer
  festen Liste der Seiten von Restow (Lauf, Objekt, Speicherziel, Mandant, Einstellungen …). Freie
  URLs gibt es nicht; ein unbekannter Eintrag wird verworfen.
- **Maske**: `{ "type": "form", "form": "<id>", "prefill": { ... } }`. Öffnet eine vorhandene Maske
  (z. B. "Wiederherstellung eines Postfachs", "Auftrag anlegen") mit Vorschlagswerten. Restow prüft
  die Werte gegen das Schema der Maske und die Rechte des Benutzers, bevor der Button erscheint.
  **Gespeichert wird nichts**, bis der Benutzer in der Maske selbst bestätigt.
- Die Maske kennzeichnet vorausgefüllte Felder ("vom Assistenten vorgeschlagen"); der Audit-Eintrag
  der späteren Änderung trägt den Vermerk, dass sie aus einem Vorschlag kam.

## 7. Mehrmandantenfähigkeit

### 7.1 Bereich einer Unterhaltung

Jede Unterhaltung bekommt beim Anlegen einen **Bereich**, der sich danach nicht mehr ändert und
über dem Chat steht:

- **Ein Mandant**: Die Werkzeuge lesen nur diesen Mandanten, auch wenn der Benutzer mehr sehen
  dürfte. Das ist der Normalfall, wenn ein Techniker am Fall eines Kunden arbeitet, und hält
  Daten verschiedener Kunden aus derselben Unterhaltung heraus.
- **Provider** (nur Mitglieder des Provider-Teams): Die Werkzeuge lesen alle Mandanten, die das
  Mitglied sehen darf, für Fragen wie "Welche Kunden hatten heute Nacht Fehler?". Ein Mitglied,
  das nur ausgewählte Mandanten betreut (`provider_member_tenants`), sieht auch hier nur diese.

Wechselt der Benutzer in der Oberfläche den Mandanten, bleibt die offene Unterhaltung bei ihrem
Bereich; der Chat bietet eine neue Unterhaltung für den neuen Mandanten an.

### 7.2 Wer was sieht

| Rolle | Bereiche | Sieht im Verlauf |
|-------|----------|------------------|
| `provider_admin` und Provider-Team | Provider, jeder betreute Mandant | nur eigene Unterhaltungen |
| `tenant_admin` | nur der eigene Mandant | nur eigene Unterhaltungen |
| `tenant_restore`, `tenant_user` | nur der eigene Mandant, im Rahmen der Rolle | nur eigene Unterhaltungen |

Zunächst bekommt nur das Provider-Team den Chat (Entscheidung Dezember 2026); die Zeilen der
Mandanten-Rollen gelten erst ab K6. Die Werkzeuge prüfen den Bereich
**und** die Rechte bei jedem Aufruf; ein Bereich gibt nie mehr Rechte, als die Rolle hat.

### 7.3 Freigabe je Mandant

- Ein Mandant, dessen KI-Freigabe aus ist, wird **aus jedem Bereich ausgenommen**, auch aus dem
  Provider-Bereich. Werkzeuge über mehrere Mandanten sagen dann "3 Mandanten ausgenommen", damit
  eine Antwort wie "keine Fehler" nicht täuscht.
- Für einen ausgenommenen Mandanten lässt sich keine Unterhaltung anlegen; ab K6 sehen seine
  Benutzer den Chat nicht.
- Wird die Freigabe später entzogen, bleiben bestehende Unterhaltungen lesbar, neue Fragen darin
  werden abgelehnt.

### 7.4 Schlüssel und Verbrauch

- **Ein Schlüssel für die Installation**, den der MSP einrichtet und bezahlt.
- Der Verbrauch wird **je Bereich** gezählt: je Mandant und für den Provider-Bereich. Damit kann
  der MSP die KI-Nutzung seinen Kunden weiterberechnen; die Zahlen erscheinen neben der übrigen
  Nutzung des Mandanten.
- **Eigener Schlüssel je Mandant** (Entscheidung Dezember 2026): Ein Kunde kann seinen eigenen
  Vertrag mitbringen. Unter Mandant › KI-Assistent stehen dann eigener Anbieter, Endpunkt,
  Schlüssel und Modell, mit derselben Prüfung wie in 2.1. Eingetragen wird er vom Provider-Team
  (ab K6 auch vom `tenant_admin`), versiegelt mit dem Schlüssel des Mandanten.
  - Unterhaltungen **im Bereich dieses Mandanten** laufen ausschließlich über seinen Schlüssel. Ist
    er ungültig oder abgelaufen, sagt der Chat das; es gibt **keinen stillen Rückfall** auf den
    Schlüssel der Installation, weil der Kunde gerade das ausschließen will.
  - Im **Provider-Bereich** würden seine Daten über den Schlüssel des MSP laufen. Deshalb ist ein
    Mandant mit eigenem Schlüssel dort **ausgenommen** und wird als ausgenommen gezählt, außer der
    Mandant erlaubt es ausdrücklich ("auch über den Schlüssel des Dienstleisters").
  - Der Verbrauch wird wie sonst gezählt und als "eigener Schlüssel" gekennzeichnet, damit er nicht
    in eine Weiterberechnung des MSP fällt.

### 7.5 Erscheinungsbild

Ab K6 sehen Mandanten-Benutzer den Assistenten im Branding des MSP (vorhandenes Branding), ohne Namen
des KI-Anbieters, wenn der MSP das so einstellt. Der Hinweis, dass Daten an einen externen Dienst
gehen, bleibt immer sichtbar.

## 8. Datenschutz und Freigabe

- **Aus bei Auslieferung.** Einschalten nur durch `provider_admin`, mit einem Hinweis, welche Daten
  an den Anbieter gehen (Metadaten, Namen, Adressen, Fehlermeldungen) und welche nie (Inhalte).
- **Namen und Adressen** von Personen, Postfächern und Websites gehen unverändert an den Anbieter
  (Entscheidung Dezember 2026), damit Antworten sie nennen und Links auf das richtige Objekt zeigen
  können. Wer das für einen Kunden nicht will, nimmt den Mandanten aus (7.3) oder lässt ihn seinen
  eigenen Schlüssel verwenden (7.4).
- **Je Mandant abschaltbar** (Abschnitt 7.3): Ein Kunde des MSP kann verlangen, dass seine Daten
  nicht an einen KI-Anbieter gehen. Neue Mandanten starten mit eingeschalteter Freigabe
  (Entscheidung Dezember 2026). Bestehende Mandanten bekommen sie beim ersten Einschalten des
  Assistenten ebenfalls; die Maske zum Einschalten nennt ihre Zahl und verlinkt die Liste, damit
  Kunden mit Vorbehalten vorher ausgenommen werden können.
- Wer den Chat benutzen darf: zunächst nur das Provider-Team (Abschnitt 7.2).
- Der Anbieter verarbeitet die Daten nach seinen Bedingungen. Restow nennt in der Maske, dass dafür
  ein Vertrag zur Auftragsverarbeitung mit dem Anbieter nötig sein kann.

## 9. Kosten und Grenzen

- Verbrauch (Tokens ein und aus) wird je Nachricht gespeichert und unter Installation ›
  KI-Assistent je Monat und Benutzer angezeigt.
- Tagesgrenze je Benutzer (Einstellung, Vorschlag: aus). Ist sie erreicht, sagt der Chat das.
- Höchstens 10 Werkzeugaufrufe je Zug, damit eine Schleife nicht teuer wird.

## 10. Tests

- **Adapter**: aufgezeichnete Ströme je Anbieter (Text, Werkzeugaufruf, Ablehnung, Abbruch,
  Fehler 401, 429, 5xx) gegen die einheitlichen Ereignisse.
- **Nur lesen**: jedes Werkzeug in einer Transaktion `READ ONLY`; ein Test-Werkzeug, das schreiben
  will, muss scheitern. Ein Wächter in der CI schlägt fehl, wenn ein Werkzeug ohne Lese-Kennzeichen
  registriert wird.
- **Rechte und Bereiche**: Benutzer A liest keine Unterhaltung von B; eine Unterhaltung im Bereich
  von Mandant A liefert nichts von Mandant B, auch für `provider_admin`; ein Mandant mit eigenem
  Schlüssel läuft nur über diesen, ohne Rückfall, und fehlt im Provider-Bereich ohne seine
  Erlaubnis; ein Teammitglied mit
  ausgewählten Mandanten sieht im Provider-Bereich nur diese; ein abgeschalteter Mandant fehlt in
  jedem Bereich und wird als ausgenommen gezählt; der Verbrauch landet beim richtigen Bereich.
- **Aktionen**: unbekannte Route, fremde URL, Maske ohne Recht, ungültige Vorschlagswerte werden
  verworfen.
- **Umlenkungsversuch**: ein Werkzeugergebnis mit Anweisungen an die KI führt zu keiner Änderung
  und keinem Link außerhalb der Liste.
- **Schlüssel**: erscheint in keiner Antwort der API, keinem Protokoll, keinem Audit-Eintrag.
- **Netz**: `http` auf eine öffentliche Adresse wird abgelehnt, auch wenn der Name erst nach dem
  Speichern umzieht; Loopback, Link-Local und Metadaten-Adressen werden abgelehnt.
- **SSE**: Fortsetzen mit `Last-Event-ID`, Zug läuft nach Verbindungsabbruch zu Ende, Abbruch.
- Aussagen ins Register (docs/CLAIMS.md), sobald gebaut, vor allem "die KI ändert nichts".

## 11. Meilensteine (Vorschlag)

| | Inhalt |
|---|---|
| K1 (0.8) | Einstellungen: Anbieter, Endpunkt, Schlüssel im Geheimnisspeicher, Prüfung, Modellliste, Testnachricht; drei Adapter; eigener Schlüssel je Mandant |
| K2 (0.8) | Chat mit Verlauf und SSE, noch ohne Werkzeuge; Aufbewahrung, Löschen, Verbrauch |
| K3 (0.8) | Lesende Werkzeuge mit `READ ONLY`, Rechten, Kürzung, Lese-Audit; Freigabe je Mandant; `search_backups` über die globale Suche (docs/GLOBAL-SEARCH.md) |
| K4 (0.9) | Aktionen: Links |
| K5 (0.9) | Aktionen: vorausgefüllte Masken |
| K6 (danach) | Chat für Mandanten-Rollen im eigenen Mandanten, im Branding des MSP |

## 12. Offene Fragen an den Maintainer

1. **Masken (K5)** gleich mitbauen oder erst Links?
2. **Aufbewahrung** der Unterhaltungen: 90 Tage wie vorgeschlagen?
3. **Sprache**: antwortet der Assistent in der Sprache der Oberfläche (Vorschlag) oder in der
   Sprache der Frage?
