<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Lokales MCP-Gateway für mehrere KI-Clients.**

Zentrale Verwaltung von MCP-Diensten für Claude Code, Cursor, Codex und weitere Clients mit Projektisolation, bedarfsabhängigem Tool-Laden und automatischem Ruhezustand für Prozesse.

<p>
  <img src="https://img.shields.io/badge/version-v0.2.3-4d6bfe" alt="version">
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

Wer mehrere KI-Clients wie Claude Code, Cursor und Codex parallel nutzt, stößt bei der MCP-Konfiguration typischerweise auf drei Probleme:

- **Verteilte Konfigurationen**: Jeder Client verwendet eigene Dateipfade, Formate und Feldstrukturen. Jede Änderung an einem Upstream-Dienst muss in mehreren Dateien einzeln nachgezogen werden.
- **Störung durch fremde Projektdienste**: Die meisten Clients laden standardmäßig dieselbe globale MCP-Liste in alle Sitzungen, sodass projektspezifische Datenbanken, Dokumente oder interne Werkzeuge in unbeteiligte Arbeitsbereiche gelangen.
- **Aufgeblähte Tool-Listen und dauerhaft laufende Prozesse**: Mit steigender Zahl an Upstreams werden vollständige Parameterdefinitionen vieler Tools in jeder Gesprächsrunde direkt in den Kontext geladen; lokale `stdio`-Kindprozesse und Docker-Container bleiben zudem auch ohne Aufrufe aktiv und belegen Arbeitsspeicher.

Zevan schaltet zwischen Clients und Upstream-Diensten eine lokale MCP-Gateway-Schicht und trennt Client-Anbindung, Dienstkonfiguration und Prozesslebenszyklus sauber voneinander.

## Architekturüberblick

Der Kern von Zevan ist in Rust geschrieben, die Desktop-Anwendung basiert auf Tauri 2. Standardmäßig stellt das Gateway auf der lokalen Loopback-Adresse `http://127.0.0.1:18765/gateway` einen einheitlichen HTTP-MCP-Endpunkt bereit. Jeder KI-Client benötigt nur noch einen Eintrag auf Zevan; alle Upstream-MCP-Dienste werden zentral im Desktop-Gateway gepflegt und gelten unmittelbar nach dem Speichern.

![Zevan-Architekturdiagramm](./images/en/architecture.png)

## Schnellstart

### 1. Installieren und starten

Das passende Paket für die eigene Plattform von [GitHub Releases](https://github.com/lumeyore/zevan/releases) herunterladen und ausführen: Für Windows stehen x64-/ARM64-NSIS-Installer sowie portable Einzeldateien bereit, für macOS `.dmg`-Images für Apple Silicon und Intel, für Linux x64-/ARM64-Pakete als `.deb`, `.rpm` und einzelnes `.AppImage`. Nach dem Start lauscht das Gateway standardmäßig auf `http://127.0.0.1:18765/gateway`.

### 2. Vorhandene Konfigurationen scannen und importieren

Unter „Konfig importieren“ auf „Scan starten“ klicken: Zevan liest Benutzer- und Projektkonfigurationen unterstützter lokaler Clients rein schreibgeschützt aus, ohne Quelldateien zu verändern. Über mehrere Clients hinweg doppelt definierte Dienste werden automatisch zusammengeführt und mit hervorgehobenen Feldunterschieden angezeigt; nach Prüfung lassen sich die gewünschten Einträge direkt importieren. Clients ohne externe MCP-Einträge oder mit ausschließlicher Zevan-Anbindung erscheinen in der Filterleiste unter „N weitere Clients ohne importierbare Einträge“; per Mauszeiger lässt sich die konkrete Liste zur Kontrolle des Scan-Umfangs einblenden.

### 3. Token erzeugen und Clients verbinden

Unter „Client-Zugriff“ ein eigenes Zugangs-Token für den Ziel-Client erzeugen und auf „Ein-Klick-Verbindung“ klicken. Vor dem Schreiben zeigt Zevan den vollständigen Diff, führt den Eintrag `zevan` im nativen Format des Ziel-Clients zusammen und sichert die Originaldatei unter `~/.zevan/backups/client-configs/`. Bei Bedarf lassen sich unter „Konfigurations-Snapshots“ Unterschiede vergleichen und frühere Stände per Klick wiederherstellen.

Für eine manuelle Einrichtung steht das passende Snippet je Client unter „Client-Zugriff → Konfigurationssnippet anzeigen“ zum Kopieren bereit. Client-spezifische Feldunterschiede übernimmt Zevan automatisch; folgendes Standard-JSON dient als Beispiel:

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

### Aus dem Quellcode bauen und CLI-Modus

Zum Bauen aus dem Quellcode werden Rust `1.98.1`, Node.js 22+ und pnpm 12 benötigt. Vor dem Start der Desktop-App oder der integrierten `/ui/`-Oberfläche müssen zuerst die statischen Frontend-Artefakte gebaut werden:

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

Für den Betrieb im kopflosen CLI-Modus `cargo run -p zevan-core --bin zevan` ausführen; ein separates Datenverzeichnis lässt sich über `--data-dir <Verzeichnis>` oder die Umgebungsvariable `ZEVAN_HOME` festlegen. Vollständige Entwicklungsvoraussetzungen und Beitragsregeln sind in [CONTRIBUTING.md](./CONTRIBUTING.md) dokumentiert.

## Kernfunktionen

### Zentrale Verwaltung und Projektisolation

Alle Upstream-Dienste werden zentral in `~/.zevan/global.json` gepflegt, ohne Konfigurationskopien pro Projekt anzulegen. Jeder Dienst erhält genau einen Geltungsbereich: **Global**, **Ausgewählte Projekte** oder **Nicht gebunden**. Ein Dienst lässt sich mehreren Projekten gleichzeitig zuordnen und teilt dabei Konfiguration sowie Laufzeitinstanz. Beim Entfernen aus einem Projekt oder beim Löschen eines Projekts bleibt der Dienst selbst erhalten; fällt das letzte zugeordnete Projekt weg, wechselt er automatisch in den Bereitschaftszustand „Nicht gebunden“ und wird nicht global freigegeben.

Auf der Zugriffsebene stehen zwei Endpunkte bereit: Der Standard-Endpunkt `/gateway` bindet anhand des aktuellen Arbeitsverzeichnisses automatisch die zum Projekt gehörenden Dienste ein. `/gateway?project=<id>` dient als strikt isolierter Einstieg, gibt ausschließlich Dienste des Zielprojekts ohne globale Dienste frei und weist nicht registrierte Projekt-IDs ab.

### Tools bei Bedarf laden

Bei mehreren angebundenen Upstreams umfasst eine einzelne Sitzung schnell Dutzende Tool-Definitionen, deren vollständige Übertragung in jeder Gesprächsrunde viel Kontext belegt. Bei Neuinstallationen ist „Tools bei Bedarf laden“ standardmäßig deaktiviert, sodass zunächst alle nativen Tools direkt freigegeben werden. Die Option lässt sich unter „Einstellungen → Basisbetrieb“ aktivieren und greift pro MCP-Dienst: Dienste mit höchstens `8` Tools bleiben direkt als native Tools sichtbar, während Dienste mit mehr als `8` Tools in einem einzigen gleichnamigen Proxy-Tool zusammengefasst werden, dessen Beschreibung alle sichtbaren Tool-Namen samt kurzem Zweck auflistet; das Modell lädt das vollständige Parameter-Schema eines Ziel-Tools erst bei Bedarf.

Clients mit integrierter Tool-Suche – Claude Code, Codex, Antigravity, Cursor, Qoder, pi, OpenCode, Kiro CLI, Kimi und ZCode – erhalten unabhängig von diesem Schalter immer alle nativen Tools. Andere Clients (wie Windsurf, Trae, Gemini CLI, VS Code, CodeBuddy, WorkBuddy, Cline, Zed oder eigene Clients) folgen der globalen Einstellung; um einen einzelnen Client oder eine Debug-Sitzung zu überschreiben, erzwingt `?tools=on-demand` an der Gateway-URL das Zusammenfassen pro Dienst und `?tools=all` die vollständige Freigabe aller nativen Tools. Für zusammengefasste Dienste lassen sich häufig genutzte Tools anhand der 30-Tage-Aufrufstatistik per Klick (inklusive Live-Kontextvorschau) oder direkt pro Tool-Zeile global und projektbezogen anheften, sodass sie für die KI direkt sichtbar bleiben.

### Verwaltung lokaler Prozesse und Docker-Container

Für lokale `stdio`-Upstreams startet Zevan den Kindprozess erst beim ersten Aufruf, unterstützt Wiederverwendungsrichtlinien auf Global-, Projekt- oder Sitzungsebene und räumt bei Leerlauf oder Sitzungsende den gesamten Prozessbaum automatisch ab.

Auch für HTTP/SSE-Dienste auf lokalen Ports bietet Zevan den Modus „Verwaltet“ — für lokale Binärdateien, Python und Node.js ebenso wie für Docker-Images, bestehende Container und Docker-Compose-Stacks. Verwaltete Dienste starten beim ersten Aufruf automatisch, wechseln bei Leerlauf selbstständig in den Ruhezustand und geben dabei bis auf `0 MB` Speicher frei. Das Seitenleisten-Panel „Speicher“ summiert den Verbrauch von Zevan selbst sowie aller aktiven Prozesse und Container in `MB` in Echtzeit und erlaubt das Pausieren einzelner Instanzen oder über „Alle pausieren“.

### Steuerung und Beobachtbarkeit

- **Automatisches Erkennen beim ersten Aufruf**: Neu angelegte oder importierte Dienste müssen nicht einzeln manuell getestet werden; trifft eine Client-Anfrage erstmals auf einen noch nicht geprüften Upstream, erkennt Zevan den Dienst automatisch und speichert den Tool-Katalog lokal zwischen.
- **Präfix-Cache-Schutz**: Ruhezustand und Neustart von Diensten verändern nicht die für Clients sichtbare Tool-Liste. Ist „Präfix-Cache-Schutz“ aktiviert, greifen Konfigurationsänderungen während eines laufenden Gesprächs erst ab neuen Sitzungen; für eine sofortige Übertragung lässt sich manuell „Sync“ auslösen.
- **Tool-Anpassung und Testlauf**: Auf den Seiten „MCP-Dienste“ und „Projekte“ lassen sich einzelne Tools aktivieren oder deaktivieren, dauerhaft ungenutzte Tools gesammelt über „Unbenutzte deaktivieren“ abschalten sowie Aliase und Beschreibungen global oder pro Client überschreiben, ohne den Upstream zu verändern. Ein integrierter Einzel-Tool-Test prüft Antworten direkt mit JSON-Argumenten, ohne die Aufrufprotokolle zu belasten.
- **Live-Routing, maskierte Protokolle und mehrsprachige Oberfläche**: „Übersicht“ und Projektdetails zeigen eine Live-Routing-Topologie mit Aufrufwegen und Dienstzuständen. „Aufrufprotokolle“ filtert nach Projekt, Client, Dienst und Status, zeigt automatisch maskierte Ein- und Ausgabedaten und ermöglicht direkte Wiederholungen. Desktop-App, Infobereich und native Dialoge bringen 8 Sprachen samt „Systemstandard“ mit und lassen sich in den „Einstellungen“ oder über `Ctrl+K` / `⌘K` unmittelbar umschalten.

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

Zevan bringt Konfigurationsadapter für 19 verbreitete KI-Clients mit; davon unterstützen 16 sowohl das Zusammenführen per Ein-Klick-Verbindung als auch den schreibgeschützten Konfigurationsscan auf Benutzer- und Projektebene:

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

Dateipfade, Formate und Feldkonventionen der einzelnen Clients berücksichtigt Zevan automatisch ohne manuelle Nacharbeit. Auf der Seite „Client-Zugriff“ steht zudem ein kopierbares globales Regel-Snippet bereit, das in `AGENTS.md` oder `CLAUDE.md` eingefügt Clients zuverlässig anweist, `zevan__use_project` und `zevan__call_tool` verzeichnisbasiert aufzurufen.

## Sicherheit und Kompatibilität

### Sicherheitsgrenzen

| Risiko | Behandlung |
| --- | --- |
| **Token-Rechteausweitung** | Zugangs-Tokens gelten ausschließlich für `/gateway`. Die Verwaltungs-API `/api/v1/*` erfordert ein separates Admin-Token, das nur über HTTP-Header übermittelt wird und weder in URL-Parametern noch in Protokollen erscheint. |
| **Externe und Cross-Origin-Zugriffe** | Das Gateway bindet sich ausschließlich an die lokale Loopback-Adresse `127.0.0.1`; jede Anfrage durchläuft eine `Host`- und `Origin`-Prüfung. |
| **Projekt- und clientübergreifende Zugriffe** | `/gateway` bindet Projekt-Tools anhand des Arbeitsverzeichnisses ein, während `/gateway?project=<id>` ein einzelnes Projekt strikt isoliert und unbekannte IDs abweist. Für jeden Upstream lässt sich eine Client-Allowlist über „Alle Clients“ oder „Ausgewählte“ festlegen. |
| **Zugangsdaten-Lecks und Anzeigeverschmutzung** | Aufruf-Payloads, Laufzeitprotokolle und standardmäßig exportierte Konfigurationspakete maskieren Zugangsdaten automatisch; reine Anzeigefelder wie Notizen und Routenfarben gelangen nie in MCP-Protokollantworten. |

Lokale Konfiguration, die SQLite-Datenbank `zevan.db`, Konfigurations-Snapshots und Protokolle liegen standardmäßig unter `~/.zevan/` und lassen sich über die Umgebungsvariable `ZEVAN_HOME` umleiten. Vor einer Deinstallation können Client-Konfigurationen über „Konfigurations-Snapshots“ per Klick zurückgesetzt werden; anschließend genügt das Löschen des Datenverzeichnisses.

### Plattformen und Protokolle

| Plattform | Architekturen | Paketformate | Hinweise |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS-Installer (`-setup.exe`), portables Einzelpaket (`-portable.exe`) | Desktop-App benötigt die System-WebView2-Laufzeit |
| macOS | Apple Silicon / Intel | `.dmg` | Natives WebKit, unterstützt signierte In-App-Updates |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, einzelnes `.AppImage` | Desktop-App benötigt System-WebKitGTK und Tray-Bibliotheken |

Nach außen stellt das Gateway einen reinen HTTP-MCP-Endpunkt bereit und ist kompatibel mit MCP `2025-03-26` sowie `2026-07-28`; als Upstreams werden `stdio`, Streamable HTTP und klassisches HTTP+SSE unterstützt. Die Parameter von `/gateway`, die Semantik der integrierten Meta-Tools, die Felder von `config.json` und `global.json` sowie die CLI-Parameter von `zevan` gelten als stabile Schnittstellen; Strukturänderungen erfolgen per automatischer Migration und werden in [CHANGELOG.md](../CHANGELOG.md) dokumentiert. `/api/v1/*` ist ausschließlich für die integrierte Verwaltungsoberfläche bestimmt und kann sich zwischen Versionen ändern.

Zevan ist als lokales Einzelbenutzer-MCP-Gateway ausgelegt und unterstützt derzeit weder LAN- oder Internet-Remote-Deployments noch Mandanten-Kontosysteme, Nicht-MCP-Protokollproxys oder einen MCP-Dienstmarktplatz.

## Mitwirken

Fehlerberichte und Funktionswünsche bitte über [GitHub Issues](https://github.com/lumeyore/zevan/issues) einreichen und vor dem Anhängen von Protokollen oder Konfigurationen alle Tokens sowie lokalen Pfade entfernen; Sicherheitslücken bitte vertraulich gemäß [SECURITY.md](../SECURITY.md) melden. Hinweise zu Code- und Dokumentationsbeiträgen enthält [CONTRIBUTING.md](./CONTRIBUTING.md), Versionsänderungen sind in [CHANGELOG.md](../CHANGELOG.md) festgehalten.

Dieses Projekt steht unter der [MIT-Lizenz](../LICENSE); Lizenzhinweise zu Drittkomponenten finden sich in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
