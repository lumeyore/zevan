<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Lokales MCP-Gateway und Skill-Bibliothek für KI-Clients.**

Nutze dieselben MCP-Server und Skills in Claude Code, Cursor und Codex. Lege für jedes Projekt fest, welche Werkzeuge verfügbar sind.

<p>
  <img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#sicherheit-und-kompatibilität"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#sicherheit-und-kompatibilität"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · **Deutsch** · [Français](./README.fr.md) · [Español](./README.es.md)

<a href="#schnellstart">Schnellstart</a> · <a href="#kernfunktionen">Kernfunktionen</a> · <a href="#vorschau">Vorschau</a> · <a href="#unterstützte-clients">Unterstützte Clients</a> · <a href="#sicherheit-und-kompatibilität">Sicherheit und Kompatibilität</a>

<img src="./images/en/overview-light.png" width="880" alt="Übersicht · Live-Routing und verwaltete Dienste" />

</div>

---

## Welches Problem löst Zevan?

Wer mehrere KI-Clients wie Claude Code, Cursor und Codex parallel nutzt, stößt typischerweise auf drei Probleme:

- **Verteilte Konfigurationen**: Jeder Client verwendet eigene Dateipfade, Formate und Feldstrukturen. Änderungen an einem Upstream-Dienst müssen in mehreren Dateien einzeln nachgezogen werden, und lokale Skill-Ordner laufen leicht auseinander.
- **Störung durch fremde Projektdienste**: Die meisten Clients laden standardmäßig dieselbe globale MCP-Liste in alle Sitzungen, sodass projektspezifische Datenbanken, Dokumente oder interne Werkzeuge in unbeteiligte Arbeitsbereiche gelangen.
- **Aufgeblähte Tool-Listen und dauerhaft laufende Prozesse**: Mit steigender Zahl an Upstreams werden vollständige Parameterdefinitionen vieler Tools in jeder Gesprächsrunde direkt in den Kontext geladen; lokale `stdio`-Kindprozesse und Docker-Container bleiben zudem auch ohne Aufrufe aktiv und belegen Arbeitsspeicher.

Zevan schaltet zwischen Clients und Upstream-Ressourcen ein lokales MCP-Gateway sowie eine zentrale Skill-Bibliothek und trennt Client-Anbindung, Dienst- und Skill-Konfiguration sowie Prozesslebenszyklus sauber voneinander.

## Architekturüberblick

Der Kern von Zevan ist in Rust geschrieben, die Desktop-Anwendung basiert auf Tauri 2. Standardmäßig stellt das Gateway auf der lokalen Loopback-Adresse `http://127.0.0.1:18765/gateway` einen einheitlichen HTTP-MCP-Endpunkt bereit. Jeder KI-Client benötigt nur noch einen Eintrag auf Zevan; alle Upstream-MCP-Dienste werden zentral gepflegt und gelten unmittelbar nach dem Speichern. Skills liegen in einer zentralen Bibliothek und werden als Symlink oder unabhängige Kopie in Clients, dem gemeinsamen Verzeichnis (`~/.agents/skills`) oder Projekten installiert.

![Zevan-Architekturdiagramm](./images/en/architecture.png)

## Schnellstart

### 1. Installieren und starten

Das passende Paket für die eigene Plattform von [GitHub Releases](https://github.com/lumeyore/zevan/releases) herunterladen und ausführen: Für Windows stehen x64-/ARM64-NSIS-Installer sowie portable Einzeldateien bereit, für macOS `.dmg`-Images für Apple Silicon und Intel, für Linux x64-/ARM64-Pakete als `.deb`, `.rpm` und einzelnes `.AppImage`. Nach dem Start lauscht das Gateway standardmäßig auf `http://127.0.0.1:18765/gateway`.

### 2. Vorhandene Konfigurationen scannen und importieren

Unter „MCP-Dienste → Lokale Suche“ auf „Scan starten“ klicken: Zevan liest Benutzer- und Projektkonfigurationen unterstützter lokaler Clients schreibgeschützt aus, ohne Quelldateien zu verändern. Doppelt definierte Dienste werden automatisch zusammengeführt und mit hervorgehobenen Feldunterschieden angezeigt. Clients ohne externe MCP-Einträge oder mit ausschließlicher Zevan-Anbindung erscheinen in der Filterleiste unter „N weitere Clients ohne importierbare Einträge“.

### 3. Token erzeugen und Clients verbinden

Unter „Client-Zugriff“ ein eigenes Zugangs-Token für den Ziel-Client erzeugen und auf „Ein-Klick-Verbindung“ klicken. Vor dem Schreiben zeigt Zevan den vollständigen Diff, führt den Eintrag `zevan` im nativen Format des Clients zusammen und sichert die Originaldatei unter `~/.zevan/backups/client-configs/`. Frühere Stände lassen sich unter „Konfigurations-Snapshots“ vergleichen und wiederherstellen.

Für eine manuelle Einrichtung steht das passende Snippet je Client unter „Client-Zugriff → Konfigurationssnippet anzeigen“ bereit; folgendes Standard-JSON dient als Beispiel:

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": {
        "Authorization": "Bearer <dein-zugangs-token>"
      }
    }
  }
}
```

### 4. Skills importieren und installieren

Unter „Skills → Lokale Skills“ vorhandene Verzeichnisse scannen, Duplikate gruppieren und in die zentrale Bibliothek übernehmen oder im „Skill-Markt“ Dateien vor dem Import prüfen. Von „Skills → Bibliothek“ aus lassen sich Skills in `~/.agents/skills`, einzelne Clients oder Projekte installieren.

### Aus dem Quellcode bauen und CLI-Modus

Zum Bauen aus dem Quellcode werden Rust `1.98.1`, Node.js 22+ und pnpm 12 benötigt. Vor dem Start der Desktop-App oder der integrierten `/ui/`-Oberfläche müssen zuerst die statischen Frontend-Artefakte gebaut werden:

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

Für den kopflosen Gateway-Betrieb `cargo run -p zevan-core --bin zevan-gateway` ausführen (`-- --data-dir <Verzeichnis>` oder `ZEVAN_HOME` optional). Die schlanke `zevan`-CLI lässt sich über `cargo run -p zevan-cli -- --help` starten oder über „Einstellungen → CLI & KI“ bzw. den Windows-Installer in `PATH` eintragen. Entwicklungsvoraussetzungen und Beitragsregeln stehen in [CONTRIBUTING.md](./CONTRIBUTING.md).

## Kernfunktionen

### Zentrale Verwaltung und Projektisolation

Alle Upstream-Dienste werden zentral in `~/.zevan/global.json` gepflegt, ohne Konfigurationskopien pro Projekt anzulegen. Jeder Dienst erhält genau einen Geltungsbereich: **Global**, **Ausgewählte Projekte** oder **Nicht gebunden**. Ein Dienst lässt sich mehreren Projekten gleichzeitig zuordnen und teilt dabei Konfiguration sowie Laufzeitinstanz. Beim Entfernen aus einem Projekt oder beim Löschen eines Projekts bleibt der Dienst selbst erhalten; fällt das letzte zugeordnete Projekt weg, wechselt er automatisch in den Bereitschaftszustand „Nicht gebunden“.

Auf der Zugriffsebene stehen zwei Endpunkte bereit: Der Standard-Endpunkt `/gateway` bindet anhand des aktuellen Arbeitsverzeichnisses automatisch die zum Projekt gehörenden Dienste ein. `/gateway?project=<id>` gibt ausschließlich Dienste des Zielprojekts ohne globale Dienste frei und weist nicht registrierte Projekt-IDs ab.

### Tools bei Bedarf laden

Bei mehreren angebundenen Upstreams umfasst eine einzelne Sitzung schnell Dutzende Tool-Definitionen. Bei Neuinstallationen ist „Tools bei Bedarf laden“ standardmäßig deaktiviert, sodass zunächst alle nativen Tools direkt freigegeben werden. Die Option lässt sich unter „Einstellungen → MCP-Gateway“ aktivieren und greift pro MCP-Dienst: Dienste mit höchstens `8` Tools bleiben direkt sichtbar, größere Dienste werden in einem gleichnamigen Proxy-Tool zusammengefasst, dessen Beschreibung alle sichtbaren Tool-Namen samt Zweck auflistet; das vollständige Schema wird erst bei Bedarf geladen.

Clients mit integrierter Tool-Suche – Claude Code, Codex, Antigravity, Cursor, Qoder, pi, OpenCode, Kiro CLI, Kimi und ZCode – erhalten unabhängig von diesem Schalter immer alle nativen Tools. Andere Clients folgen der globalen Einstellung; `?tools=on-demand` oder `?tools=all` an der Gateway-URL überschreibt das Verhalten für einzelne Clients. Häufig genutzte Tools lassen sich anhand der 30-Tage-Statistik oder manuell pro Zeile anheften.

### Skill-Verwaltung

- **Zentrale Bibliothek und lokaler Scan**: Vorhandene Skill-Ordner lokaler Clients erkennen, identische oder abweichende Kopien gruppieren und in das gemeinsame Verzeichnis (`~/.agents/skills`) übernehmen.
- **Symlink-Übernahme und Projektinstallation**: Skills per Symlink aus einer Quelle teilen oder als unabhängige Kopie mit Abweichungserkennung und manueller Synchronisierung installieren. Verwaltete Projektinstallationen pflegen `.git/info/exclude` automatisch.
- **Versionsverlauf und sicheres Bearbeiten**: Integrierte Datei-Workbench mit Erkennung paralleler Änderungen, lokalen Notizen, Hash-gefärbten Tags, Snapshot-Verlauf pro Skill, Diff-Ansicht und Wiederherstellung.

### MCP- und Skill-Marktplätze

Durchsuche 9 integrierte Katalogquellen – 7 für Skills (ModelScope, SkillHub, ClawHub, CocoLoop, Skill0, Vercel, Cloudflare) und 2 für MCP-Server (MCP Registry, ModelScope) – sowie eigene Katalog-URLs. Filterbare Quellen bieten Kategorie-Symbolleisten sowie Download-, Star- oder Aufrufzahlen. Skills lassen sich schreibgeschützt ohne Ablage auf der Festplatte vorab prüfen, während MCP-Einträge Startbefehle normalisieren und fehlende Pflichtfelder abfragen.

### Aufrufstatistiken und Live-Routing

**Übersicht** bündelt zwei Registerkarten: **Live-Routing** visualisiert Client-Verbindungen, Dienstzustände und Aufrufwege in Echtzeit, während **Aufrufstatistiken** Verlaufsdiagramme für `24 Std.`, `7 Tage` und `30 Tage`, Top-5-Ranglisten nach Dienst, Tool und Client sowie ein Ringdiagramm der MCP-Kontextverteilung zeigt. **Aufrufprotokolle** filtert mehrdimensional, maskiert Ein- und Ausgaben automatisch und unterstützt direkte Wiederholungen.

### Verwaltung lokaler Prozesse und Docker-Container

Für lokale `stdio`-Upstreams startet Zevan den Kindprozess erst beim ersten Aufruf, unterstützt Wiederverwendungsrichtlinien auf Global-, Projekt- oder Sitzungsebene und räumt bei Leerlauf oder Sitzungsende den gesamten Prozessbaum automatisch ab.

Auch für HTTP/SSE-Dienste auf lokalen Ports bietet Zevan den Modus „Verwaltet“ für lokale Binärdateien, Python, Node.js, Docker-Images, bestehende Container und Docker-Compose-Stacks. Verwaltete Dienste starten beim ersten Aufruf, wechseln bei Leerlauf in den Ruhezustand und geben bis auf `0 MB` Speicher frei. Das Seitenleisten-Panel „Speicher“ zeigt den Verbrauch in `MB` in Echtzeit und erlaubt das Pausieren einzelner Instanzen oder aller auf einmal.

### `zevan`-CLI und verschlüsselte Fern-Backups

- **`zevan`-CLI und PATH-Integration**: Gateway, MCP-Dienste und Skills lassen sich mit der mitgelieferten `zevan`-CLI im Terminal steuern, über „Einstellungen → CLI & KI“ oder den Windows-Installer in `PATH` aufnehmen und um den integrierten `zevan-cli`-Skill ergänzen.
- **Verschlüsselte Fern-Snapshots**: Sicherung von Diensten, Projekten und Skills nach WebDAV, S3-kompatiblem Speicher oder privaten GitHub-Repositories mit optionaler Ende-zu-Ende-Verschlüsselung, automatischer Sicherung bei Änderungen, Zeitplan sowie Größen- und Ausschlussgrenzen.

### Steuerung und Oberfläche

- **Automatisches Erkennen beim ersten Aufruf**: Neue oder importierte Dienste werden bei der ersten Anfrage automatisch erkannt und zwischengespeichert.
- **Präfix-Cache-Schutz**: Ruhezustand und Neustart verändern die sichtbare Tool-Liste nicht; Änderungen während laufender Gespräche warten bis zur nächsten Sitzung oder lassen sich über „Sync“ sofort anwenden.
- **Tool-Anpassung und Testlauf**: Einzelne Tools umschalten, ungenutzte gesammelt deaktivieren, Aliase und Beschreibungen überschreiben und Antworten ohne Protokolleintrag testen.
- **Vier Farbpaletten und mehrsprachige Oberfläche**: Vier von Hell/Dunkel unabhängige Farbvarianten (**Minimal Mono** als Standard, **Teal**, **Ozeanblau**, **Indigo**) sowie 8 Sprachen samt „Systemstandard“.

## Vorschau

### MCP-Dienste

<p align="center">
  <img src="./images/en/services-tools.png" width="860" alt="Einheitliche Gruppierung, projektbezogene Farbmarkierungen sowie Token-Schätzung und 7-Tage-Aufrufzahlen pro Tool" /><br />
  <sub>Einheitliche Gruppierung, projektbezogene Farbmarkierungen sowie Token-Schätzung und 7-Tage-Aufrufzahlen pro Tool</sub>
</p>

### Projekte

<p align="center">
  <img src="./images/en/projects-detail.png" width="860" alt="Arbeitsbereichs-Isolation, isolierter Projektzugang und projektübergreifend gemeinsam genutzte Dienste" /><br />
  <sub>Arbeitsbereichs-Isolation, isolierter Projektzugang und projektübergreifend gemeinsam genutzte Dienste</sub>
</p>

### Client-Zugriff

<p align="center">
  <img src="./images/en/clients-access.png" width="860" alt="Client-spezifische Zugangstokens, Routenfarben, Live-Status und Ein-Klick-Verbindung" /><br />
  <sub>Client-spezifische Zugangstokens, Routenfarben, Live-Status und Ein-Klick-Verbindung</sub>
</p>

### Aufrufprotokolle

<p align="center">
  <img src="./images/en/logs-list.png" width="860" alt="Mehrfach gefilterte Aufrufprotokolle mit integriertem On-Demand-Laden und Upstream-Latenz" /><br />
  <sub>Mehrfach gefilterte Aufrufprotokolle mit integriertem On-Demand-Laden und Upstream-Latenz</sub>
</p>

### Grundeinstellungen

<p align="center">
  <img src="./images/en/settings-runtime.png" width="860" alt="Schalter für „Tools bei Bedarf laden“, Präfix-Cache-Schutz und automatische Payload-Maskierung" /><br />
  <sub>Schalter für „Tools bei Bedarf laden“, Präfix-Cache-Schutz und automatische Payload-Maskierung</sub>
</p>

## Unterstützte Clients

Die Tabelle gilt für MCP-Konfigurationen. Die Ziele für die Skill-Installation richten sich nach den Optionen in der Bibliothek. Zevan bringt Konfigurationsadapter für 19 KI-Clients mit; davon unterstützen 16 sowohl die Ein-Klick-Verbindung als auch den schreibgeschützten Konfigurationsscan auf Benutzer- und Projektebene:

| Client | Ein-Klick-Verbindung | Konfigurationsscan & Import |
| --- | --- | --- |
| Claude Code | ✓ | ✓ |
| Codex | ✓ | ✓ |
| Cursor | ✓ | ✓ |
| Antigravity | ✓ | ✓ |
| VS Code | ✓ | ✓ |
| Windsurf | ✓ | ✓ |
| Trae / Trae CN | ✓ | ✓ |
| Gemini CLI | ✓ | ✓ |
| OpenCode | ✓ | ✓ |
| ZCode | ✓ | ✓ |
| Qoder | ✓ | ✓ |
| WorkBuddy | ✓ | ✓ |
| CodeBuddy | ✓ | ✓ |
| Kiro CLI | ✓ | ✓ |
| Kimi Code | ✓ | ✓ |
| Pi | ✓ | ✓ |
| DeepSeek Harness | Nur Konfigurationssnippet | Nur Projektebene |
| Cline | Nur Konfigurationssnippet | — |
| Zed | Nur Konfigurationssnippet | — |

Dateipfade, Formate und Feldkonventionen der Clients übernimmt Zevan automatisch. Unter „Client-Zugriff“ steht zudem ein kopierbares globales Regel-Snippet für `AGENTS.md` oder `CLAUDE.md` bereit.

## Sicherheit und Kompatibilität

### Sicherheitsgrenzen

| Risiko | Behandlung |
| --- | --- |
| **Token-Rechteausweitung** | Zugangs-Tokens gelten ausschließlich für `/gateway`. Die Verwaltungs-API `/api/v1/*` erfordert ein separates Admin-Token, das nur über HTTP-Header übermittelt wird und weder in URL-Parametern noch in Protokollen erscheint. |
| **Externe und Cross-Origin-Zugriffe** | Das Gateway bindet sich ausschließlich an die lokale Loopback-Adresse `127.0.0.1`; jede Anfrage durchläuft eine `Host`- und `Origin`-Prüfung. |
| **Projekt- und clientübergreifende Zugriffe** | `/gateway` bindet Projekt-Tools anhand des Arbeitsverzeichnisses ein, während `/gateway?project=<id>` ein einzelnes Projekt strikt isoliert und unbekannte IDs abweist. Für jeden Upstream lässt sich eine Client-Allowlist festlegen. |
| **Zugangsdaten-Lecks und Anzeigeverschmutzung** | Aufruf-Payloads, Laufzeitprotokolle und standardmäßig exportierte Konfigurationspakete maskieren Zugangsdaten automatisch; reine Anzeigefelder gelangen nie in MCP-Protokollantworten. |

Lokale Konfiguration, die SQLite-Datenbank `zevan.db`, Konfigurations-Snapshots, Skill-Verlauf und Protokolle liegen standardmäßig unter `~/.zevan/` und lassen sich über `ZEVAN_HOME` umleiten. Vor einer Deinstallation Client-Konfigurationen zurücksetzen, Symlinks auf die Skill-Bibliothek sowie wichtige Dateien prüfen und erst dann das Datenverzeichnis löschen.

### Plattformen und Protokolle

| Plattform | Architekturen | Paketformate | Hinweise |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS-Installer (`-setup.exe`), portables Einzelpaket (`-portable.exe`) | Desktop-App benötigt die System-WebView2-Laufzeit |
| macOS | Apple Silicon / Intel | `.dmg` | Natives WebKit, unterstützt signierte In-App-Updates |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, einzelnes `.AppImage` | Desktop-App benötigt System-WebKitGTK und Tray-Bibliotheken |

Das Gateway stellt einen reinen HTTP-MCP-Endpunkt bereit und ist kompatibel mit MCP `2025-03-26` sowie `2026-07-28`; als Upstreams werden `stdio`, Streamable HTTP und klassisches HTTP+SSE unterstützt. Die Parameter von `/gateway`, die Semantik der integrierten Meta-Tools, die Felder von `config.json` und `global.json` sowie die CLI-Parameter von `zevan` gelten als stabile Schnittstellen; Strukturänderungen erfolgen per automatischer Migration und werden in [CHANGELOG.md](../CHANGELOG.md) dokumentiert. `/api/v1/*` ist intern für die integrierte Verwaltungsoberfläche bestimmt.

Zevan ist für eine Person auf einem Rechner ausgelegt. Der Marktplatz ruft den ausgewählten Katalog ab, Fern-Backups übertragen Snapshots an das konfigurierte Ziel, und externe Server erhalten die an sie gerichteten Anfragen. Das Gateway ist weder im LAN noch im Internet erreichbar.

## Mitwirken

Fehlerberichte und Funktionswünsche bitte über [GitHub Issues](https://github.com/lumeyore/zevan/issues) einreichen und vor dem Anhängen von Protokollen oder Konfigurationen alle Tokens sowie lokalen Pfade entfernen; Sicherheitslücken bitte vertraulich gemäß [SECURITY.md](../SECURITY.md) melden. Hinweise zu Beiträgen enthält [CONTRIBUTING.md](./CONTRIBUTING.md), Versionsänderungen stehen in [CHANGELOG.md](../CHANGELOG.md).

Dieses Projekt steht unter der [MIT-Lizenz](../LICENSE); Lizenzhinweise zu Drittkomponenten finden sich in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
