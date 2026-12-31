# Speicherknoten für unveränderbare Sicherungen (Entwurf, Roadmap 0.7.0)

Stand: in Arbeit für 0.7. Umgesetzt sind N1 und N2 (Abschnitt 16):

- der Dienst `restow-store` aus Abschnitt 4 (`agent/internal/store`, `agent/cmd/restow-store`) mit
  Regeln, Ablage mit Sperr-Journal und HTTPS mit gepinnten Client-Zertifikaten;
- der Knoten als Speicherziel `node` in Restow;
- das Anbinden mit Code (Abschnitt 5, `apps/api/src/features/storage/node-pairing.ts`);
- der Notfall-Lesezugang, mit dem `restow-restore` vom Knoten liest (Abschnitt 10).

Aus N3 umgesetzt:
- die eigene Uhr (Abschnitt 6);
- der signierte Zustand und seine Prüfung durch Restow, mit Verlauf, Alarmen und Anzeige unter
  Repositories (Abschnitte 11 und 14, ohne die Platten-, SMART- und Verbund-Metriken der ISO);
- die eigene Mail mit Funkstille;
- die Statusseite (Abschnitt 12);
- das Docker-Image (Abschnitt 8.1).

Aus N4 umgesetzt (ohne ISO-Build):
- Platten und Verbund (Abschnitt 7: btrfs RAID1/RAID10, Scrub, SMART, Snapshots, Plattentausch,
  `agent/internal/appliance/pool`); die Pflege läuft als `restow-store maintain` mit Root in einer
  eigenen Einheit und legt ihren Zustand in `/run/restow-node/pool.json` ab, den der Dienst liest;
- die Konsole ohne Shell (`agent/internal/appliance/console`, `agent/cmd/restow-node-console`);
- die Härtungsdateien (Abschnitt 8: systemd-Einheiten, Masken, sysctl, AppArmor, Firewall) in
  `integrations/storage-node`, geprüft in der CI;
- das Plattenabbild (`integrations/storage-node/build.sh`): Debian 13 aus dem festen Snapshot,
  schreibgeschützte erofs-Wurzel unter dm-verity, eine UKI mit der Wurzel-Prüfsumme in der
  Kommandozeile, Start über shim und systemd-boot, Slot A im Abbild, Slot B und die
  Zustandspartition legt der erste Start an. Die CI baut es und startet es in QEMU: erster
  Start und Verbund an der Konsole, Neustart über die volle Startkette, Neustart mit fehlender
  Platte (`test/boot.sh`).

- das Installer-ISO: startet über shim, GRUB und Kernel, wie Debian sie signiert (also unter
  Secure Boot ohne Restow-Schlüssel), zeigt den Fingerabdruck des Secure-Boot-Zertifikats und
  verlangt seine ersten vier Zeichen, schreibt das Abbild nach ERASE auf die Systemplatte, liest
  es zurück und vergleicht die Prüfsumme, und bereitet den Eintrag des Zertifikats als MOK mit
  einem Einmal-Kennwort vor. Getestet in der CI unter Secure Boot mit den Microsoft-Schlüsseln.

Zum Schlüssel: Secure Boot (shim, MOK) nimmt nur RSA-Zertifikate; der Release-Schlüssel ist
Ed25519. Die UKI wird darum mit einem eigenen RSA-Schlüssel signiert, der neben dem
Release-Schlüssel liegt und im selben Durchlauf von `sign-agent.sh` benutzt wird.

- die Signatur der UKI im Release: `sign-agent.sh --keygen-secureboot` legt den RSA-Schlüssel
  an, `rebuild-iso.sh` baut die UKI auf dem eigenen Server nach, `sign-agent.sh --uki` signiert
  sie mit osslsigncode nur bei gleicher Prüfsumme und lädt die Signatur abgetrennt hoch; der
  Release-Ablauf baut das Installer-ISO damit zweimal, prüft es unter Secure Boot mit dem
  eingecheckten Zertifikat als MOK und führt es in `agent-SHA256SUMS`
  (agent/README.md, "The storage node's Secure Boot key"). Ein Release enthält den
  Speicherknoten, sobald `integrations/storage-node/secureboot.crt` eingecheckt ist.
- das Herunterladen über die Oberfläche (Abschnitt 9.1, erster Teil): Der Kopplungsdialog führt
  zu "Speicherknoten einrichten" (`GET /api/v1/storage-node-installer`). Die Appliance (ab
  Business, Gate `storageNode.appliance`) zeigt Dateiname und SHA-256 aus den signierten
  Prüfsummen, die der Server mit dem Release-Schlüssel des Images prüft, die Links zum
  GitHub-Release und die Prüfbefehle; der Container (alle Editionen) die Compose-Datei aus
  `deploy/storage-node`, festgenagelt auf das Image des Release und seinen Digest aus der Zeile
  `restow-store` der Release-Notes. Beide sagen, dass der Fingerabdruck außerhalb der Instanz zu
  vergleichen ist.
- die Kopie des ISO auf der Instanz (Abschnitt 9.1, zweiter Teil): Anders als das Recovery-ISO
  lädt der Worker es nicht nach Zeitplan, sondern wenn ein Administrator auf der Seite "Kopie hier
  bereithalten" wählt (`POST /api/v1/storage-node-installer/fetch`, Queue
  `endpoint-node-installer`): derselbe Download wie beim Recovery-ISO (fortsetzbar, 1 GiB Reserve,
  Lock), behalten nur mit der SHA-256 der signierten Zeile, ältere Releases werden entfernt. Ablage
  `RESTOW_NODE_ISO_STORE_DIR`, Standard `/data/node-iso`, mit Import-Ordner `import/` für
  Installationen ohne Internet. Die Seite zeigt Fortschritt und Fehler und bietet die geprüfte
  Kopie unter `/api/v1/storage-node-installer/file/<datei>` an; das GitHub-Release bleibt die
  erste Quelle.

Wie das bedient wird, steht in docs/STORAGE.md unter "Storage nodes". Offen sind der
Schlüssel selbst (einmal auf dem Mac anlegen und das Zertifikat einchecken) und die Teile von N5,
die noch fehlen (unten).

Aus N5 umgesetzt: die Updates A/B (Abschnitt 9) in `agent/internal/appliance/nodeupdate`. Der
Knoten fragt täglich die Release-Seite (oder einen an der Konsole eingetragenen Spiegel), prüft
`agent-SHA256SUMS` mit dem eingebauten Release-Schlüssel, schreibt eine neuere Version in den
freien Slot, liest sie zurück und legt ihre UKI mit drei Versuchen ins Startmenü; neu gestartet
wird im Wartungsfenster (Standard 03:30, an der Konsole änderbar oder aus). Nach einem sauberen
Start markiert der Knoten die Version als gut, sonst startet er neu; nach drei Fehlversuchen
startet systemd-boot die vorige Version, die den Rückfall vermerkt und die Version nicht erneut
versucht. Die CI spielt das in QEMU durch (`test/update.sh`). Das Release führt die vier Teile
eines Updates (Root, Verity-Baum, Root-Hash, signierte UKI) neben dem Installer-ISO in
`agent-SHA256SUMS` unter `node/`, nur wenn beide Builds dieselben fünf Dateien gemacht haben;
`rebuild-iso.sh` baut sie ein drittes Mal, und `sign-agent.sh --node-sha256` signiert nur, wenn
der Hash über die fünf `node/`-Zeilen gleich ist. Der Knoten meldet seinen Update-Zustand im
signierten Status (`update`); Restow zeigt ein bereitstehendes Update, einen Fehler der letzten
Suche und einen Rückfall an der Repository-Karte und alarmiert bei einem Rückfall
(`update_fallback`, 14 Tage lang). Der Leitfaden für Betreiber (`STORAGE-NODE-GUIDE.md`)
beschreibt die Appliance, und das Aussagen-Register führt den Bereich NODE (20 Aussagen, eine
davon noch ohne Test: Ports und Schreiben außerhalb des Datenbereichs). Offen in N5: Tests auf
echter Hardware.

Entscheidung des Maintainers (November 2026):

- Der Speicherknoten kommt auf die Roadmap für **0.7.0**.
- Der Knoten bekommt eine **minimalistische Weboberfläche, nur lesend**.
- Der Knoten liefert unter **Repositories** Metriken: Belegung, Fehlerrate, defekte Platten,
  Erfolg und Misserfolg der SMART-Tests und mehr.
- Der Knoten schickt **bei Bedarf selbst eine Mail an den Admin**, ohne Umweg über den
  Restow-Server.
- **Erweiterte Notfall-Übungen** (Disaster-Recovery-Tests) gehören dazu.
- Die Appliance wird **gehärtet** wie in Abschnitt 8 beschrieben (verifizierter Start, Kernel,
  Dienst, Firewall, Konsole, veraltete Abbilder) und das Docker-Image wie in Abschnitt 8.1.
- **Edition**: das Docker-Image ("getrennter Speicher") in allen Editionen, das ISO
  ("unveränderbar") ab Business (Dezember 2026).
- **Mindestsperre 30 Tage, Wartefrist beim Zurücksetzen 7 Tage** als Standard, bei der Einrichtung
  an der Konsole änderbar (Dezember 2026).
- ISO und Image lassen sich **über die Oberfläche herunterladen**, mit Hinweis und
  Fingerabdruck-Abgleich an der Konsole des Knotens (Abschnitt 9.1).

Dieses Dokument hält fest, wie das gebaut würde und was vorher zu klären ist.

## 0. Kurzfassung

- Restow ist heute nur so unveränderbar wie der Speicher, den der Admin mitbringt: ein
  S3-Dienst mit Object Lock oder ein NAS mit WORM-Freigabe. Für ein Verzeichnis gibt es nur die
  Löschverzögerung, und `docs/STORAGE.md` sagt dazu offen: "A truly hardened repository needs a
  separate machine that Restow cannot log in to." Der Speicherknoten ist diese Maschine.
- **Ein Dienst, zwei Auslieferungen**: `restow-store` als eigenes Docker-Image und als eigenes
  ISO (Appliance). Beides entsteht im Haupt-Repository und wird mit dem Server zusammen
  veröffentlicht; ein eigenes Repository gibt es nicht.
- **Was jede Auslieferung verspricht**, steht fest und wird in der Oberfläche so benannt:
  das Image ist **getrennter Speicher** (hält gegen einen übernommenen Restow-Server, ein
  gestohlenes Admin-Konto und eine verkürzte Aufbewahrung), nur das ISO ist **unveränderbar**
  (hält zusätzlich gegen jeden, der sich am Speicher-Host anmelden könnte, weil sich dort
  niemand anmelden kann).
- Der Knoten kennt **drei Regeln**: einmal schreiben, nie überschreiben, löschen erst nach dem
  Sperrdatum. Das Sperrdatum lässt sich verlängern und nie verkürzen. Es gibt keinen Aufruf,
  der den Knoten leert.
- Der Knoten sieht **nur Chiffrat**. Schlüssel, Datenbank und Server-Code liegen nie auf ihm.
- **Anbinden mit einem Code** aus URL und Einmal-Token, wie bei den Agenten.
- Das ISO richtet die Platten selbst ein: **btrfs RAID1 oder RAID10** mit Prüfsummen und
  monatlichem Scrub (stille Fehler werden aus dem Spiegel repariert).
- Der Knoten liefert **Metriken** an die Seite Repositories und **mailt dem Admin selbst**, auch
  wenn der Restow-Server ausgefallen oder übernommen ist (Abschnitt 11).
- Eine **eigene Statusseite, nur lesend**, zeigt dieselben Metriken direkt am Knoten
  (Abschnitt 12).
- **Notfall-Übungen** beweisen regelmäßig, dass sich vom Knoten wiederherstellen lässt, auch
  ohne den Restow-Server (Abschnitt 13).

## 1. Ausgangslage

| Speicher heute | Schutz | Grenze |
|---|---|---|
| S3 mit Object Lock | unveränderbar bis zum Sperrdatum (COMPLIANCE) | der Admin braucht einen solchen Dienst; bisher nur gegen simuliertes S3 getestet |
| NAS mit WORM-Freigabe (write-once) | der Speicher verweigert Löschen und Überschreiben | Restow kann die Sperre nicht steuern und gibt nie Platz frei |
| Verzeichnis (`local`) | Löschverzögerung: Restows eigener Code löscht nicht vor Ablauf | hält nicht gegen Zugriff auf Server oder Freigabe |

Die Mechanik für unveränderbare Ziele existiert bereits und wird wiederverwendet
(`packages/core/src/storage/immutability.ts`): Sperrklassen je Schlüssel (`lockClassOf`),
Sperrdauer N Tage plus 7 Tage Puffer, tägliche Verlängerung für alles, was noch gebraucht wird,
aufgeschobene Löschungen (`immutability_deferred_deletions`) und die Stichprobe, die das
Sperrdatum beim Speicher abfragt. Die Schnittstelle `StorageBackend` hat dafür schon
`retention()` und `setRetention()`.

## 2. Ziele und Nicht-Ziele

Ziele:

- Unveränderbare Sicherungen ohne fremden S3-Dienst und ohne NAS mit WORM-Lizenz, auf eigener
  Hardware oder in einer VM.
- Einrichtung in Minuten: ISO starten, Platten wählen, Code eingeben.
- Der Knoten ist als primäres Ziel und als Kopie-Ziel nutzbar, für die Installation oder je
  Mandant, mit denselben Präfixen wie heute.
- Wiederherstellung auch dann, wenn der Restow-Server verloren ist (Abschnitt 10).

Nicht-Ziele:

- Kein allgemeiner S3-Dienst. Der Knoten spricht nur mit Restow.
- Kein Schutz gegen physischen Zugriff (Platten ausbauen, Hardware zerstören). Dagegen helfen
  eine zweite Kopie an einem anderen Ort und später das Band (`docs/TAPE.md`).
- Kein Cluster aus mehreren Knoten in 0.7.0. Mehrere Knoten sind mehrere Ziele; die Verteilung
  macht Restow wie heute über Kopien.
- Keine Parität (RAID5/6) in 0.7.0, siehe Abschnitt 7.

## 3. Wer nichts löschen können darf

| Angreifer | Image | ISO |
|---|---|---|
| Übernommener Restow-Server (Root, Datenbank, alle Schlüssel) | hält | hält |
| Gestohlenes Admin-Konto, absichtlich verkürzte Aufbewahrung | hält | hält |
| Mitgeschnittenes oder gestohlenes Zugangszertifikat des Servers | hält | hält |
| Root auf dem Host des Knotens | hält nicht (das Volume lässt sich löschen) | es gibt keine Anmeldung |
| Verstellte Uhr (Sperren sollen "ablaufen") | hält (Abschnitt 6) | hält |
| Manipuliertes Update | hält (Abschnitt 9) | hält |
| Physischer Zugriff | hält nicht | hält nicht |

Die Folge für den Zugang des Servers: Er darf schreiben, lesen, auflisten, das Sperrdatum nach
hinten setzen und nach Ablauf löschen. Mehr gibt es in der Schnittstelle nicht.

## 4. Der Dienst `restow-store`

- **Go**, im Modul der Agenten (`agent/`), damit Signaturprüfung, atomares Schreiben und die
  Build-Kette geteilt werden. Ein statisches Binary, keine Datenbank.
- **Schnittstelle**: HTTPS mit gegenseitigen Zertifikaten. Die Aufrufe bilden `StorageBackend`
  ab: `put`, `get` (auch als Bereich), `head`, `list` (mit Größen), `delete`, `retention`,
  `setRetention`, `freeSpace`, `rootState`. Auf der Restow-Seite ist der Knoten damit eine dritte
  Art von Speicherziel (`node`) neben `s3` und `local`; alles darüber (Chunk-Store, restic-Schicht,
  Kopien, Prüfungen) bleibt unverändert.
- **Regeln, die der Knoten selbst durchsetzt**:
  - `put` auf einen Schlüssel mit laufender Sperre wird abgelehnt (kein Überschreiben). Gleicher
    Inhalt ist kein Fehler, damit ein wiederholter Upload nach einem Abbruch durchgeht.
  - `delete` auf einen Schlüssel mit laufender Sperre wird abgelehnt. Restow behandelt das wie
    heute bei S3 als "noch nicht" und führt die Löschung später aus.
  - `setRetention` nimmt nur ein späteres Datum an als das gespeicherte.
  - Schlüssel ohne Sperre (Prüfpunkte, Staging, restic-`locks/` und `index/`) dürfen
    überschrieben und gelöscht werden. Welche Klasse gesperrt wird, entscheidet weiter
    `lockClassOf`; der Knoten erzwingt zusätzlich eine **Mindestsperre**, die bei der Einrichtung
    an der Konsole gesetzt wird: Schlüssel unter den Daten-Präfixen (Packs, Manifeste, Schlüssel,
    restic `data/`, `snapshots/`, `keys/`, `config`) bekommen sie auch dann, wenn der Server
    keine Sperre mitschickt. Ein übernommener Server kann so nicht "ohne Sperre" schreiben und
    dann löschen.
  - Es gibt keine Versionierung. Die Sonderwege von S3 (Löschmarker, alle Versionen löschen)
    entfallen.
- **Ablage**: jeder Schlüssel eine Datei, geschrieben in eine temporäre Datei, mit `fsync`
  abgeschlossen und atomar umbenannt. Das Sperrdatum steht in einem angehängten Journal mit
  Prüfsumme je Eintrag und zusätzlich als erweitertes Attribut an der Datei; beim Start werden
  beide abgeglichen, das spätere Datum gilt.
- **Kein Inhalt im Klartext**: Chunk-Store und restic-Repositories sind verschlüsselt, bevor sie
  den Server verlassen. Der Knoten kann nichts lesen und braucht deshalb keine eigene
  Plattenverschlüsselung.

## 5. Anbinden: Code aus URL und Token

1. In Restow: Repositories › Speicherknoten hinzufügen. Restow zeigt einen **Code**, eine
   Zeichenkette aus der URL der Instanz und einem Einmal-Token (eine Stunde gültig), auch als
   QR-Code.
2. Am Knoten: Der Code wird an der Konsole eingegeben (ISO) oder als Umgebungsvariable oder
   Datei übergeben (Image), dazu die Adresse, unter der Restow den Knoten erreicht.
3. Der Knoten erzeugt sein Schlüsselpaar, meldet sich mit dem Token bei Restow und nennt
   Adresse, Zertifikat, Version, Kapazität und Mindestsperre. Restow stellt dem Knoten sein
   Client-Zertifikat vor; beide Seiten merken sich das Zertifikat der Gegenseite (Pinning).
   Danach verbindet sich nur noch Restow zum Knoten.
4. Der Knoten zeigt einmalig einen **Notfall-Lesezugang** (Abschnitt 10), der mit dem
   Master-Key verwahrt wird.

Umgesetzt (0.7, N2) mit einer Abweichung: Restow erzeugt sein Schlüsselpaar beim Start der
Kopplung und versiegelt den privaten Schlüssel im Secret-Store des Mandanten. Der Knoten holt nur
den öffentlichen Schlüssel ab und prüft ihn gegen den SHA-256 im Code. Dann stellt er das
Client-Zertifikat dafür selbst aus und schickt es zurück. Der private Schlüssel verlässt Restow
so nie, und ein Angreifer zwischen Knoten und Restow kann bei unverschlüsseltem HTTP keinen
eigenen Schlüssel unterschieben. Restow verbindet sich vor seiner Zusage mit dem Knoten. Scheitert
das, bleibt der Code gültig. Der Notfall-Lesezugang wird mit `restow-store emergency-access`
erzeugt statt beim Anbinden. Ein QR-Code folgt mit der Konsole der ISO (N4).

Ein Knoten gehört zu genau einer Restow-Instanz. Eine neue Instanz (nach Verlust des Servers)
wird an der Konsole angebunden; die Daten und ihre Sperren bleiben.

## 6. Uhr

Wer die Uhr vorstellt, lässt Sperren ablaufen. Der Knoten vertraut deshalb weder dem Server noch
blind einem Zeitserver:

- Er führt eine eigene, gespeicherte Zeit, die nur vorwärts läuft und der Systemuhr höchstens
  begrenzt folgt (Vorschlag: eine Abweichung nach vorn wird mit höchstens einer Stunde je Tag
  eingeholt).
- Ein größerer Sprung nach vorn (leere Uhrenbatterie, falsche Zeit nach einem Tausch) braucht
  eine Bestätigung an der Konsole. Bis dahin gelten alle Sperren weiter, gelöscht wird nichts.
- Eine Abweichung zur Zeit des Servers meldet Restow als Warnung am Repository.

## 7. Platten und Selbstheilung (ISO)

- **Standard: btrfs RAID1** für Daten und Metadaten, ab vier Platten **RAID10**. Die Prüfsummen
  erkennen stille Fehler beim Lesen, ein **monatlicher Scrub** liest alles und repariert aus dem
  Spiegel.
- **Kein btrfs RAID5/6**: wegen der bekannten Schwäche bei Stromausfall während des Schreibens
  nicht für Sicherungen. Parität ist eine offene Frage für später (mdadm RAID6 mit
  dm-integrity darunter).
- **Kein ZFS im ISO**: Die Lizenz erlaubt kein mitgeliefertes Kernelmodul, und ein Modul, das
  auf der Appliance gebaut werden muss, ist eine Fehlerquelle bei jedem Kernel-Update.
- **Zweite Verteidigungslinie**: stündliche schreibgeschützte Snapshots des Datenbereichs, die
  nur der Knoten selbst nach Ablauf entfernt. Sie fangen einen Fehler im Dienst ab, der eine
  Sperre übersieht.
- **Plattentausch** an der Konsole: defekte Platte anzeigen, neue wählen, Wiederaufbau mit
  Fortschritt. Erweitern um weitere Platten ebenso.
- **SMART**: kurzer Selbsttest wöchentlich, langer monatlich, je Platte; die Ergebnisse gehen
  in die Metriken (Abschnitt 11).
- Der Installer nutzt den Platten-Code des Recovery-ISO (`agent/internal/baremetal`,
  `agent/internal/recovery`): Erkennen der Platten mit eindeutiger Identität, Bestätigung vor
  dem Löschen, Partitionieren.

Im **Image** verwaltet der Knoten keine Platten; für Spiegel und Scrub ist der Host zuständig,
und die Oberfläche sagt das. Belegung, Fehlerraten der Schnittstelle und die Fehlerzähler des
Dateisystems liefert das Image immer. Für SMART und den Zustand einzelner Platten braucht der
Container die Geräte (`devices:` und das Recht für SMART-Abfragen); ohne sie zeigt Restow an der
Stelle "vom Host nicht freigegeben" statt eines grünen Hakens.

## 8. Härtung der Appliance (ISO)

Ziel: Wer nur das Netz erreicht, kommt nicht hinein; wer an der Konsole steht, kommt nicht an
die Daten; ein verändertes System startet nicht.

- Basis **Debian 13** wie das Recovery-ISO, mit derselben reproduzierbaren Build-Kette, einer
  Paketliste mit Prüfsummen (`packages.lock`) und den Lizenzen der Firmware.
- **Kein SSH, keine Shell.** Verändert wird nur an der Konsole; die Statusseite (Abschnitt 12)
  liest nur. Die Konsole zeigt ein Menü: Zustand, Netzwerk, Anbinden, Platten, Uhr bestätigen,
  Update-Zustand, Zurücksetzen. Kein Menüpunkt öffnet eine Shell.
- **Verifizierter Start.** Secure Boot mit einem von Restow signierten Kernel-Abbild (UKI:
  Kernel, Initramfs und Kommandozeile in einer signierten Datei). Der Besitzer bestätigt den
  Restow-Schlüssel einmal bei der Installation an der Konsole (MOK). Das Systemabbild ist mit
  **dm-verity** geschützt; die Prüfsumme der Wurzel steht in der signierten Kommandozeile. Ein
  verändertes Abbild startet nicht. Ohne Secure Boot (alte Hardware) startet der Knoten mit
  dem Hinweis "Start nicht verifiziert" in Restow und auf der Statusseite, und Restow zeigt ihn
  nicht als unveränderbar, nur als getrennten Speicher.
- **Kernel.** Lockdown im Modus `integrity` (folgt bei Secure Boot von selbst), nach dem Start
  keine Module mehr nachladbar (`kernel.modules_disabled=1`, nachdem Platten, Netz und Uhr
  stehen), `kptr_restrict=2`, `dmesg_restrict=1`, `unprivileged_bpf_disabled=1`,
  `yama.ptrace_scope=3`, kein `kexec`.
- **Kein Ausweg über den Start.** Die Kommandozeile ist Teil der signierten UKI und am Start
  nicht änderbar; `rescue.target` und `emergency.target` sind maskiert, eine fehlgeschlagene
  Einhängung führt zum Rückfall auf das andere Abbild (A/B), nie zu einer Root-Shell.
- **Der Dienst ist eingesperrt.** `restow-store` läuft als eigener Benutzer ohne Root, mit den
  Schutzoptionen von systemd (`ProtectSystem=strict`, `NoNewPrivileges`, `PrivateTmp`,
  `ProtectKernel*`, `RestrictAddressFamilies`, `SystemCallFilter=@system-service`,
  `CapabilityBoundingSet=` leer) und einem AppArmor-Profil; schreiben darf er nur in seinen
  Datenbereich. Platten-Werkzeuge (Scrub, SMART, Snapshots) laufen als getrennte Einheiten mit
  genau den Rechten, die sie brauchen, und werden nur vom Knoten selbst ausgelöst.
- **Firewall** (nftables): eingehend alles verboten außer dem Port der Schnittstelle und, wenn
  eingeschaltet, dem der Statusseite; ausgehend nur Update-Quelle, NTP, der eingetragene
  Mailserver und DNS.
- System schreibgeschützt in zwei Abbildern (A/B); der Datenbereich ist getrennt.
- **Konsole.** Das Kennwort wird bei der Einrichtung gesetzt, gehasht gespeichert (PBKDF2-SHA256
  mit 600 000 Runden aus der Go-Standardbibliothek, statt yescrypt, damit kein C-Code dazukommt)
  und öffnet nur das Menü. Nach Fehlversuchen wächst die Wartezeit (1 s, 2 s, 4 s … bis
  15 Minuten); jeder Fehlversuch geht in den signierten Zustand und als Hinweis an Restow.
- **Zurücksetzen** (alles löschen) nur an der Konsole, mit Wartefrist (Vorschlag 7 Tage), in
  der Restow täglich alarmiert und das Zurücksetzen an der Konsole abgebrochen werden kann.
- **Veraltete Knoten.** Jedes Release nennt in seinen signierten Metadaten, ob es
  Sicherheitskorrekturen enthält. Läuft ein Knoten ein Abbild, das älter ist als das letzte
  Release mit Sicherheitskorrekturen, meldet er das in seinem Zustand an Restow und schickt
  selbst eine Mail (Abschnitt 11).
- Was das ISO verspricht, steht im Aussagen-Register und wird in der CI belegt (Abschnitt 15):
  kein offener Port außer den zwei genannten, kein Login über Netz oder Konsole, ein
  verändertes Abbild startet nicht, der Dienst kann außerhalb seines Datenbereichs nicht
  schreiben.
- **Selbstprüfung des Dienstes** (umgesetzt, NODE-018): Bei jedem Start versucht
  `restow-store` auf der Appliance, in seiner eigenen Sandbox außerhalb seines Datenbereichs zu
  schreiben: eine Datei in jedem Einhängepunkt und in einer festen Liste von Verzeichnissen
  anzulegen, und Zustandsdateien, Programme, Kernel-Schalter und Platten zum Schreiben zu öffnen.
  Gelingt das irgendwo, nennt der Knoten es in seinem Zustand (Befund `confinement_broken`,
  Fehler, auch per Mail), und Restow zeigt seine Sperren nur noch wie GOVERNANCE, nicht mehr als
  unveränderbar. Die Startprüfung in QEMU verlangt, dass nichts beschreibbar ist, und scannt aus
  einem eigenen Netz alle TCP- und UDP-Ports über IPv4 und IPv6.

### 8.1 Das Docker-Image

Das Image läuft auf einem Host, dessen Root alles darf; unveränderbar wird es dadurch nie, und
Restow nennt es nur **getrennten Speicher** (Abschnitt 0). Gehärtet wird es trotzdem:
minimales Basis-Image, ein Benutzer ohne Root, schreibgeschütztes Dateisystem außer dem
Datenvolume, keine zusätzlichen Rechte (`cap_drop: [ALL]`, `no-new-privileges`), signiert und
mit Digest veröffentlicht wie die übrigen Restow-Images. Die Compose-Datei, die Restow
anbietet, setzt das alles bereits.

## 9. Updates

- Der Knoten **holt** Updates selbst und prüft die Release-Signatur wie der Updater. Restow
  kann kein Update einspielen: sonst wäre ein übernommener Server ein übernommener Knoten.
- ISO: neues Abbild in den freien Platz (A/B), Neustart, Rückfall auf das alte Abbild, wenn der
  Dienst nicht startet. Image: der Admin zieht das neue Image; der Knoten prüft beim Start nur
  sein eigenes Format.
- Restow zeigt die Version des Knotens und warnt, wenn sie zu alt für den Server ist. Das
  Protokoll ist versioniert; der Server spricht die Version des Knotens.

### 9.1 Herunterladen über die Oberfläche

- Unter Speicherziele › Speicherknoten bietet Restow beides an: das **ISO** und für das **Image**
  den Compose-Abschnitt mit Image-Digest. Wie beim Recovery-ISO lädt die Instanz das ISO ihres
  Release selbst, prüft die Signatur von `SHA256SUMS` mit dem Release-Schlüssel ihres Images und
  liefert es angemeldeten Administratoren aus; der GitHub-Release-Anhang bleibt der
  Ausweichlink.
- **Der Haken, offen benannt:** Der Knoten soll gerade gegen einen übernommenen Restow-Server
  schützen, und ein übernommener Server könnte ein verändertes ISO samt passender Prüfsumme
  ausliefern. Die Oberfläche sagt darum neben dem Download: "Prüfen Sie den Fingerabdruck des
  Release-Schlüssels außerhalb dieser Instanz (README und Release-Notes auf GitHub). Am
  sichersten laden Sie das ISO direkt vom GitHub-Release." Dazu zeigt sie die Prüfbefehle.
- **Abgleich an der Konsole.** Der Installer des ISO zeigt den Fingerabdruck des Schlüssels, mit
  dem sein Abbild signiert ist, und verlangt die Bestätigung, bevor er Platten anfasst. Mit dem
  verifizierten Start (Abschnitt 8) bestätigt der Besitzer denselben Schlüssel als MOK; ein ISO
  mit fremdem Schlüssel fällt dabei auf, gleich woher es kam.

## 10. Wiederherstellung ohne Restow-Server

Ist der Restow-Server verloren, hat niemand mehr sein Client-Zertifikat. Zwei Wege:

- **Notfall-Lesezugang**: Bei der Einrichtung erzeugt der Knoten einen Zugang, der nur lesen
  und auflisten darf, und zeigt ihn einmal an. Mit ihm und dem Master-Key liest
  `restow-restore` direkt vom Knoten. Umgesetzt in zwei Formen: als Datei
  (`restow-store emergency-access`, auf der Appliance auf einen USB-Stick mit FAT) und als Code
  zum Abschreiben (`restow-store emergency-code`, Punkt 6 der Konsole). Der Code (14 Gruppen zu
  vier Zeichen, Crockford-Base32) enthält einen 128-Bit-Seed, aus dem `restow-restore` den
  P-256-Schlüssel ableitet (HKDF-SHA256), die ersten 16 Byte des SHA-256 des
  Knotenzertifikats und eine Prüfsumme; die Adresse steht nicht darin. Der Knoten kennt den
  Leser nur am SHA-256 seines öffentlichen Schlüssels und nimmt jedes Zertifikat mit diesem
  Schlüssel an, so dass `restow-restore` sich sein Zertifikat selbst ausstellt
  (`agent/internal/store/accesscode.go`, `packages/core/src/storage/node-access-code.ts`). Für
  den USB-Stick sperrt die Härtung (Abschnitt 8) die USB-Speichertreiber nicht mehr; der Knoten
  hängt nichts selbst ein, die Konsole nur FAT auf Wunsch, ohne etwas davon auszuführen.
- **Neue Instanz anbinden** (Abschnitt 5): Der neue Server übernimmt die vorhandenen Daten wie
  heute beim Wiederherstellungsmodus; die Sperren laufen weiter.

## 11. Metriken und Meldungen

**Unter Repositories** bekommt ein Speicherknoten eine eigene Karte und eine Detailseite. Restow
holt die Metriken mit dem signierten Zustand ab (Abschnitt 14) und hebt den Verlauf auf.

| Gruppe | Metriken |
|---|---|
| Belegung | belegt, frei, davon gesperrt und bis wann, Zuwachs je Tag, Hochrechnung "voll in N Tagen", Belegung je Mandant (aus den Präfixen) |
| Platten | je Platte: Modell, Seriennummer, Alter in Betriebsstunden, Temperatur, SMART-Gesamturteil, neu zugewiesene und schwebende Sektoren, Verschleiß bei SSD und NVMe; defekte und fehlende Platten |
| SMART-Tests | je Platte: letzter kurzer und langer Selbsttest mit Datum und Ergebnis (bestanden, fehlgeschlagen, abgebrochen), überfällige Tests |
| Verbund | Zustand (vollständig, degradiert, Wiederaufbau mit Fortschritt), Fehlerzähler des Dateisystems je Platte (Lesen, Schreiben, Prüfsumme), letzter Scrub mit Dauer, reparierten und nicht reparierbaren Fehlern |
| Schnittstelle | Aufrufe und Fehlerrate je Art (Schreiben, Lesen, Löschen), abgelehnte Aufrufe unter Sperre, abgelehnte Zertifikate, Durchsatz und Antwortzeiten |
| Knoten | Auslieferung (Image oder ISO), Version, Update-Zustand, Laufzeit, Abweichung der Uhr, letzter Kontakt des Servers, Auslastung von Prozessor und Speicher, Temperatur |

Schwellen (Vorschlag, je Repository einstellbar): Belegung 80 und 90 Prozent, "voll in" unter 14
Tagen, jede nicht reparierbare Prüfsumme, jeder fehlgeschlagene SMART-Test, jede neu
zugewiesene Sektorzahl über null bei steigender Tendenz, degradierter Verbund sofort.

**Zwei Wege für Meldungen**, damit ein Ausfall des einen den anderen nicht stumm macht:

- **Über Restow**: Die Zustände des Knotens sind Ereignisse wie alle anderen (Alarm am
  Repository, Benachrichtigungen, Digest, Berichte, Webhooks).
- **Direkt vom Knoten per Mail**: Der Knoten hat eigene SMTP-Einstellungen und Empfänger,
  gesetzt an der Konsole (ISO) oder über die Konfiguration (Image), mit Testmail bei der
  Einrichtung. Er mailt selbst bei:
  - defekter oder fehlender Platte, degradiertem Verbund, fehlgeschlagenem SMART-Test,
    nicht reparierbarem Scrub-Fehler, Füllstand über der Schwelle;
  - **Funkstille**: Restow hat sich seit N Stunden nicht gemeldet oder seit N Tagen nichts
    geschrieben (Vorschlag 24 Stunden und 3 Tage). Das ist der Fall, in dem der Server
    ausgefallen ist oder jemand die Sicherungen abgestellt hat, und in dem von Restow keine
    Mail mehr kommt;
  - auffälligen Aufrufen: viele abgelehnte Löschungen unter Sperre, abgelehnte Zertifikate,
    ein angefordertes Zurücksetzen, ein bestätigter Sprung der Uhr;
  - fehlgeschlagenem Update und Rückfall auf das alte Abbild.
  Jede Mail nennt Knoten, Ereignis, Zeit und den nächsten Schritt, nie Schlüssel oder Inhalte.
  Wiederholungen sind gedrosselt (ein Ereignis einmal, danach täglich eine Erinnerung), und eine
  Mail, die nicht zugestellt werden konnte, steht an der Konsole und in den Metriken.
- Die Empfänger des Knotens können sich von denen in Restow unterscheiden. Empfohlen ist
  mindestens eine Adresse außerhalb der gesicherten Umgebung.

## 12. Weboberfläche des Knotens (nur lesend)

Der Knoten bekommt eine eigene, kleine Statusseite. Sie ist für den Fall da, in dem Restow nicht
erreichbar ist oder man dem Server nicht mehr traut, und für den Techniker vor Ort.

- **Nur lesend, ohne Ausnahme.** Die Seite kennt nur Abrufe; es gibt kein Formular und keinen
  Aufruf, der etwas ändert. Anbinden, Netzwerk, Plattentausch, Uhr bestätigen und Zurücksetzen
  bleiben an der Konsole (ISO) oder in der Konfiguration (Image). Damit kann auch ein gestohlenes
  Kennwort der Seite nichts verändern.
- **Inhalt**: dieselben Metriken wie unter Repositories (Abschnitt 11) mit dem Stand von jetzt
  und dem Verlauf der letzten 30 Tage, dazu die letzten Ereignisse, die letzten Mails des
  Knotens mit Zustellstatus, der Zustand der Sperren (wie viel ist bis wann gesperrt) und der
  Fingerabdruck des Zertifikats. Keine Schlüssel, keine Objektnamen, keine Mandantennamen
  (nur die Belegung je Präfix).
- **Minimal gebaut**: vom Dienst selbst ausgeliefertes HTML ohne Fremdquellen und ohne
  Framework, eigener Port, eigene Rechte im Dienst (die Seite kann nur die Metriken lesen,
  nicht die Ablage). Strenge Kopfzeilen, kein Cookie, das mehr als die Anmeldung trägt.
- **Zugang**: HTTPS mit dem Zertifikat des Knotens; der Fingerabdruck steht an der Konsole.
  Anmeldung mit einem eigenen Lesekennwort, das bei der Einrichtung gesetzt wird (nicht das
  der Konsole), mit Sperre nach Fehlversuchen. Die Seite lässt sich auf bestimmte Netze
  beschränken oder ganz abschalten.
- **Maschinenlesbar**: derselbe Stand als JSON und im üblichen Textformat für
  Überwachungssysteme, damit ein vorhandenes Monitoring den Knoten ohne Restow abfragen kann.
- Restow verlinkt von der Repository-Seite auf die Statusseite des Knotens.

## 13. Notfall-Übungen (erweiterte Disaster-Recovery-Tests)

Die Prüfungen von heute lesen Stichproben zurück. Eine Übung beweist mehr: dass der ganze Weg im
Ernstfall trägt, und wie lange er dauert. Jede Übung läuft nach Zeitplan oder auf Knopfdruck,
schreibt nur in ein Übungsziel, räumt hinter sich auf und hinterlässt einen Bericht mit
gemessener Dauer. Eine überfällige oder fehlgeschlagene Übung ist ein Alarm.

| Übung | Was sie beweist | Takt (Vorschlag) |
|---|---|---|
| **Server verloren** | Eine Stichprobe je Mandant wird nur mit Notfall-Lesezugang, Master-Key und `restow-restore` vom Knoten gelesen, ohne Datenbank und ohne Server | monatlich |
| **Ganzes Objekt** | Ein vollständiges Postfach, ein Rechner oder ein Gast wird in ein Übungsziel zurückgeschrieben, verglichen und gelöscht; die Dauer ergibt eine belegte Wiederherstellungszeit | vierteljährlich |
| **Kopie statt Primärziel** | Dieselbe Stichprobe wird vom Knoten als Kopie gelesen, während das Primärziel als nicht erreichbar gilt | monatlich |
| **Löschversuch** | Restow versucht mit seinem eigenen Zugang, ein gesperrtes Objekt zu löschen, zu überschreiben und die Sperre zu verkürzen; der Knoten muss alle drei ablehnen | wöchentlich |
| **Neue Instanz** | Eine leere Restow-Instanz in einer Übungsumgebung bindet den Knoten nur lesend an, findet Mandanten und Wiederherstellungspunkte und stellt eine Stichprobe wieder her | halbjährlich, geführt |
| **Plattenausfall** (ISO) | An der Konsole wird eine Platte aus dem Verbund genommen; Alarm, Mail des Knotens, Wiederaufbau und Scrub danach werden abgehakt | halbjährlich, geführt |
| **Funkstille** | Restow schweigt gegenüber dem Knoten für die Dauer der Schwelle; die Mail des Knotens muss ankommen | halbjährlich |

Geführte Übungen brauchen einen Menschen (Übungsumgebung, Konsole); Restow führt durch die
Schritte und hält das Ergebnis fest. Die übrigen laufen von selbst.

Umgesetzt (N6): der **Löschversuch** (`packages/core/src/storage/node-drill.ts`,
`apps/worker/src/storage-drills.ts`). Wöchentlich und auf Knopfdruck ("Drill now") schreibt
Restow ein Übungsobjekt unter `restow-drills/<Mandant>/delete-attempt/` mit einer Sperre von zwei
Tagen und versucht dann mit seinem eigenen Zugang, es zu löschen, zu überschreiben und die
Sperre zu verkürzen. Diese Anfragen gehen an Restows eigenen Wächtern vorbei
(`deletion-guard.ts`), die sie sonst vor dem Knoten anhielten, aber nur für Schlüssel unter
`restow-drills/`. Jeder Lauf ist eine Zeile in `storage_drills` (zwei Jahre) mit den Antworten
des Knotens und der Dauer; ein Fehlschlag wird jedes Mal gemeldet (`drill_failed`, Fehler), ein
Lauf, der nicht stattfinden konnte, einmal je Episode (`drill_error`, Warnung). Abgelaufene
Übungsobjekte löscht der nächste Lauf. Abweichung vom Entwurf: Das Übungsobjekt liegt nicht in
einem Übungsziel, sondern auf dem Knoten selbst; bewiesen werden soll ja, dass dieser Knoten
ablehnt.

Umgesetzt (N6): **Server verloren** und **Kopie statt Primärziel**
(`apps/worker/src/restore-drill.ts`), monatlich und auf Knopfdruck, für jedes Speicherziel eines
Mandanten (nicht nur Knoten): Der Worker liest einen Wiederherstellungspunkt allein vom
Primärziel bzw. von einer Kopie, wie `restow-restore` (packages/cli): die Schlüssel aus dem Ziel,
mit dem Master-Key geöffnet, der Wiederherstellungspunkt durch Auflisten gefunden (der neueste
von bis zu 40 zufälligen), bis zu 50 Objekte (256 MB) wiederhergestellt und per Hash geprüft,
nichts aus der Datenbank. Indiziert werden nur die Pakete, die der Wiederherstellungspunkt nennt,
und von ihnen nur der Index (`ChunkStore.buildFromIndexes`, zwei Bereichsanfragen je Paket). Die
gelesenen Bytes und die Dauer stehen im Lauf. Eigene Warteschlange `endpoint-storage-drill`
(stündlich). Alle Übungen melden über `storage.drill_alert`. Abweichungen vom Entwurf: Die
Übung "Server verloren" nutzt Restows eigenen Zugang zum Ziel, nicht den Notfall-Lesezugang
(der liegt offline beim Betreiber und ist in NODE-006 belegt); "eine Stichprobe je Mandant"
heißt hier je Mandant und Ziel. Der Standardspeicher der Installation hat keine Zielzeile und
wird noch nicht geübt.

Umgesetzt (N6): **Ganzes Objekt** (`runWholeObjectDrill` in `apps/worker/src/restore-drill.ts`),
vierteljährlich und auf Knopfdruck auf dem Primärziel. Entscheidung des Maintainers (Dezember
2026): zuerst der Chunk-Speicher (Postfächer, OneDrive, SharePoint, IMAP, Freigaben); ganze
Rechner deckt die Startprobe ab (docs/BAREMETAL.md 12.3), Gäste folgen. Gewählt wird das größte
Objekt des Mandanten bis 20 GB (`RESTOW_DRILL_MAX_BYTES`), sein letzter Wiederherstellungspunkt.
Abweichung vom Entwurf: Das Übungsziel ist ein Arbeitsverzeichnis des Workers
(`RESTOW_DRILL_DIR`), nicht das Postfach eines Kunden; geschrieben wird jede Datei, per Hash
geprüft und danach gelöscht. Vorher prüft die Übung, dass das Verzeichnis die Größe plus 1 GiB
frei hat. Die gemessene Dauer ist die belegte Wiederherstellungszeit für ein Objekt dieser
Größe.

Umgesetzt (N6): die **geführten Übungen** (`packages/core/src/storage/guided-drill.ts`). Ein
Admin startet sie an der Repository-Karte; Restow zeigt die Schritte, hakt ab, was es im
signierten Zustand des Knotens sieht, und hält fest, was der Mensch bestätigt ("Erledigt" oder
"Hat nicht geklappt" mit Notiz). Halbjährlich fällig, als Hinweis an der Karte (Entscheidung des
Maintainers, Dezember 2026: keine Benachrichtigung); nach 14 Tagen ohne Abschluss endet ein Lauf
als Fehler.

- **Neue Instanz**: Abweichung vom Entwurf: keine leere Restow-Instanz, sondern `restow-restore`
  in einer Übungsumgebung, allein mit Notfallcode und Master-Key, also genau der Weg, den es im
  Ernstfall gibt. Dafür kam `restow-restore list` dazu (Mandanten mit Zahl ihrer
  Wiederherstellungspunkte; mit `--tenant` die Punkte mit Datum und Quelle, ohne Datenbank).
  Beleg auf Restows Seite: Der Knoten meldet seit N6 den letzten Lesezugriff mit dem
  Notfall-Lesezugang (`interface.lastReaderContact`); Mandanten, Stichprobe und Aufräumen
  bestätigt der Mensch.
- **Plattenausfall**: nur auf der Appliance. Gesehen werden der beeinträchtigte Verbund, die Mail
  des Knotens dazu (`mail.lastSentByEvent`, neu), der vollständige Verbund und der Scrub danach.
  Der Knoten scrubbt seit N6 sofort, wenn ein beeinträchtigter Verbund wieder vollständig ist,
  statt bis zum nächsten Monatsscrub zu warten. Ob die Mail ankam, bestätigt der Mensch.
- **Funkstille**: Entscheidung des Maintainers (Dezember 2026): eine echte Pause, nur auf einem
  Knoten, der Kopie ist (auf einem Primärziel stünden die Sicherungen einen Tag still). Restow
  setzt `storage_targets.paused_until` auf die Schwelle des Knotens (`mail.silenceHours`, neu im
  Zustand) plus eine Stunde; bis dahin nimmt nichts von Restow Kontakt auf, Aufbewahrung und
  Speicherbereinigung des Mandanten warten, damit die Kopie nichts behält, was sie entfernt
  hätten. Danach zeigt der erste Zustand des Knotens, wann er die Funkstille gemeldet hat. Fehlt
  die Mail, obwohl Restow seit der ersten halben Stunde schwieg, schlägt die Übung fehl; hat ein
  schon laufender Lauf später noch geschrieben, endet sie als Fehler (nicht aussagekräftig).

Die Seite Wiederherstellbarkeit zeigt je Repository die letzte bestandene Übung jeder Art und
die gemessene Wiederherstellungszeit. Die Übungen "Server verloren", "Ganzes Objekt" und
"Kopie statt Primärziel" sind nicht an den Speicherknoten gebunden und gelten für jedes
Speicherziel; sie können vor 0.7.0 kommen.

## 14. Prüfung ("grün heißt Beweis")

- Die bestehende Stichprobe fragt das Sperrdatum frisch geschriebener Objekte beim Knoten ab.
- "Unveränderbar bis <Datum>" ist an einem Wiederherstellungspunkt nur grün, wenn der Knoten
  selbst das Datum gemeldet hat **und** ein ISO-Knoten ist. Ein Image-Knoten wird neutral
  angezeigt, wie heute GOVERNANCE.
- Der Knoten signiert seinen Zustand und seine Metriken (Auslieferung, Version, Uhr,
  Mindestsperre, Zustand des Verbunds, letzter Scrub, Abschnitt 11). Restow zeigt ihn am
  Repository und prüft die Signatur gegen das gemerkte Zertifikat.
- Die Aussagen dieses Dokuments stehen im Aussagen-Register (`docs/CLAIMS.md`, Bereich NODE),
  jede mit ihrem Test.

## 15. Tests

- Die Vertragstests von `StorageBackend` laufen gegen den Knoten wie gegen `local` und `s3`,
  ebenso die Tests der Unveränderbarkeit (Verlängerung, aufgeschobene Löschung).
- Regeln des Knotens: Überschreiben, Löschen und Verkürzen unter Sperre, Mindestsperre ohne
  mitgeschickte Sperre, jeder Aufruf mit einem Zertifikat ohne Recht.
- Uhr: Vorstellen, Zurückstellen, Sprung mit und ohne Bestätigung.
- Abbruch: Stromausfall während `put` (kein halbes Objekt, kein Objekt ohne Sperre), Journal
  und Attribut widersprechen sich.
- Platten (als Root auf Loop-Geräten und in einer VM in der CI): eine Seite des Spiegels
  beschädigen, Scrub repariert und meldet; eine Platte entfernen, Verbund degradiert, Alarm;
  Tausch und Wiederaufbau.
- ISO: Bau reproduzierbar, Start in einer VM, Einrichtung über die Konsole, Update A/B mit
  Rückfall.
- Härtung (Abschnitt 8), in einer VM mit Secure Boot in der CI: ein Byte im Systemabbild
  geändert startet nicht (dm-verity); eine UKI mit fremdem Schlüssel startet nicht; ein
  Portscan findet nur die zwei Ports; die Konsole öffnet mit keiner Eingabe eine Shell, auch
  nicht nach einer fehlgeschlagenen Einhängung; `restow-store` scheitert beim Schreiben
  außerhalb seines Datenbereichs; Fehlversuche an der Konsole verlängern die Wartezeit und
  erscheinen im Zustand; ein Knoten mit veraltetem Abbild meldet sich.
- Download (9.1): Die Instanz liefert nur ein ISO aus, dessen Prüfsumme in einem korrekt
  signierten `SHA256SUMS` steht; der Installer zeigt den Fingerabdruck und bricht ohne
  Bestätigung ab.
- Fehlerinjektion von der Restow-Seite: Knoten nicht erreichbar, Knoten voll, Zertifikat
  abgelehnt; jeweils Zustand und Alarm.
- Metriken und Mail: SMART-Daten aus aufgezeichneten Ausgaben echter Platten (gesund, mit
  Vorwarnung, defekt, ohne SMART), jede Schwelle löst Ereignis und Mail aus, Funkstille löst
  die Mail des Knotens aus, Drosselung und nicht zustellbare Mail.
- Statusseite: jeder Pfad antwortet nur auf Abrufe, kein Pfad ändert Zustand (als Test über
  alle Routen), Anmeldung mit Sperre, keine Schlüssel, Objekt- oder Mandantennamen in der
  Ausgabe.
- Jede Notfall-Übung als Test gegen einen Knoten in der CI, einschließlich der Fälle, in denen
  sie fehlschlagen muss (Notfall-Lesezugang widerrufen, Objekt fehlt, Knoten lehnt nicht ab).

## 16. Meilensteine (Vorschlag)

| | Inhalt |
|---|---|
| N1 | Dienst `restow-store` mit den Regeln und der Ablage, Vertragstests, Speicherziel `node` in Restow |
| N2 | Anbinden mit Code, Zertifikate, Notfall-Lesezugang, `restow-restore` liest vom Knoten |
| N3 | Uhr, signierter Zustand, Metriken unter Repositories, Alarme in Restow, eigene Mail des Knotens mit Funkstille, Statusseite (nur lesend), Docker-Image ("getrennter Speicher") |
| N4 | ISO: Installer, btrfs-Verbund, Scrub, SMART-Tests, Snapshots, Plattentausch, Konsole, Härtung (Abschnitt 8: UKI, dm-verity, Kernel, Dienst, Firewall), Download über die Oberfläche (9.1) |
| N5 | Updates (A/B, Signatur), Tests auf echter Hardware, Doku, Aussagen im Register |
| N6 | Notfall-Übungen: Löschversuch, Server verloren, Kopie statt Primärziel, Ganzes Objekt, danach die geführten |

Voraussetzung für N4: Das Recovery-ISO baut in der CI (0.5.0), denn Build-Kette und
Platten-Code werden geteilt.

## 17. Offene Fragen an den Maintainer

1. ~~**Edition**~~: entschieden (Dezember 2026), das Docker-Image in allen Editionen, das ISO ab
   Business.
2. **Band und Speicherknoten in derselben Version**: Beide sind für 0.7 vorgesehen. Reicht die
   Zeit für beides, oder hat eines Vorrang?
3. ~~**Standard der Mindestsperre** und der Wartefrist beim Zurücksetzen~~: entschieden
   (Dezember 2026), 30 Tage Mindestsperre und 7 Tage Wartefrist, an der Konsole änderbar.
4. ~~**Secure Boot** für das ISO~~: entschieden (November 2026), mit verifiziertem Start
   (Abschnitt 8).
5. **Parität** (RAID6) für große Knoten: in 0.7.0 weglassen (Vorschlag) oder gleich mitbauen?
6. **Testhardware**: ein kleiner Rechner mit mindestens zwei, besser vier Platten.
7. **Notfall-Übungen vor 0.7.0**: Die drei Übungen, die jedes Speicherziel betreffen ("Server
   verloren", "Ganzes Objekt", "Kopie statt Primärziel"), schon in 0.5.x oder 0.6 bauen?
8. **Schwellen und Takte** der Metriken und Übungen wie vorgeschlagen?
9. **Statusseite**: beim ISO ab Werk eingeschaltet (Vorschlag) oder erst nach Einschalten an
   der Konsole?
10. **Knoten an einem anderen Standort, nur über VPN erreichbar**: Für die Unveränderbarkeit
    spielt der Weg keine Rolle. Die Sperren setzt der Knoten selbst durch, und Restow braucht nur
    einen Port zum Knoten (TLS mit gegenseitig gespeicherten Zertifikaten). Wer das VPN
    übernimmt, kann trotzdem nichts löschen. Offen ist, wie die Verbindung zustande kommt:
    - **VPN am Router** (Site-to-Site): Die ISO braucht nichts Zusätzliches. Das geht heute schon.
    - **Eingebauter Client** (z. B. WireGuard) mit fester Konfiguration, die an der Konsole
      eingegeben wird: Er wird Teil der gehärteten ISO (Abschnitt 8) und wird mit ihr signiert
      und aktualisiert.

    Beim Image ist das kein Thema: Der Host bringt seine eigene Verbindung mit. Zu beachten ist
    auch, dass beim Anbinden der Knoten Restow einmal erreichen muss (Abschnitt 5). Danach
    verbindet sich nur noch Restow zum Knoten.
