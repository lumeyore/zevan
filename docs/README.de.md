<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Der lokale Capability-Hub für KI-Clients**

<p>
  <a href="https://github.com/lumeyore/zevan/releases"><img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#clients-und-plattformen"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#funktionsweise"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · **Deutsch** · [Français](./README.fr.md) · [Español](./README.es.md)

Zevan ist eine Desktop-Anwendung, die MCP-Dienste und Skills für Claude Code, Cursor, Codex und weitere Clients zentral verwaltet. Jeder Dienst wird nur einmal konfiguriert, jeder Skill nur einmal gespeichert, und beide lassen sich Projekten zuordnen. Lokale Prozesse und Docker-Container starten bei Bedarf und werden im Leerlauf beendet.

<p><img src="./images/en/overview-light.png" alt="Zevan-Übersicht mit Live-Routing zwischen Clients, Gateway und MCP-Diensten" width="880" /></p>

</div>

## Warum Zevan

| Bisher | Mit Zevan |
| --- | --- |
| Jeder Client führt eine eigene MCP-Konfiguration mit eigenem Pfad und Format; eine Dienständerung muss mehrfach gepflegt werden | Konfiguration einmal pflegen, alle Clients verbinden sich über denselben Endpunkt |
| Derselbe Skill liegt als Kopie in mehreren Ordnern; nach einer Änderung bleiben die übrigen veraltet | Einmal in der Skill-Bibliothek pflegen und per Symlink in Clients installieren – Änderungen sind sofort synchron |
| Datenbank-Tools aus Projekt A tauchen auch in Sitzungen von Projekt B auf | Dienste an Projekte binden; die KI lädt die Tools des aktuellen Projekts |
| Lokale Dienste und Container belegen auch ohne Aufrufe Arbeitsspeicher | Start und Stopp an Zevan delegieren: bei Bedarf starten, im Leerlauf freigeben |

## Schnellstart

1. Installationspaket von [GitHub Releases](https://github.com/lumeyore/zevan/releases) herunterladen und starten. Das Gateway lauscht standardmäßig auf `http://127.0.0.1:18765/gateway`.
2. Vorhandene lokale MCP-Konfigurationen und Skills scannen und die gewünschten Einträge zum Import auswählen.
3. „Clients“ öffnen, ein Zugangs-Token für den Client erzeugen und auf „Ein-Klick-Verbindung“ klicken. Vor dem Schreiben lässt sich der Diff prüfen; die Originalkonfiguration wird unter `~/.zevan/backups/client-configs/` gesichert.

> [!NOTE]
> Beim Einzelimport eines lokalen Skills wird der ursprüngliche Ordner durch einen Symlink auf die Skill-Bibliothek ersetzt. Beim Massenimport ist diese Option standardmäßig deaktiviert.

Eine manuelle Einrichtung ist ebenfalls möglich. Die meisten Clients nutzen das folgende Format; das exakte Snippet pro Client lässt sich unter „Clients → Konfigurationssnippet anzeigen“ kopieren:

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": { "Authorization": "Bearer <Dein Zugangs-Token>" }
    }
  }
}
```

### CLI

Das Installationspaket enthält den Befehl `zevan`, der sich unter „Einstellungen → CLI & KI“ zum `PATH` hinzufügen lässt. Er verbindet sich mit dem laufenden Zevan und liefert mit `--json` maschinenlesbares JSON für Skripte und KI-Aufrufe.

```bash
# Projekt registrieren und einen projektspezifischen Dienst hinzufügen; --test prüft zuerst die Verbindung und bricht bei Fehlern ab
zevan project add my-app --root /path/to/my-app
zevan mcp add context7 --url https://mcp.context7.com/mcp --scope project:my-app --test

# Für alle Projekte freigeben und die Dienstliste anzeigen
zevan mcp scope context7 global
zevan mcp list
```

Die vollständige Befehlsreferenz zeigt `zevan guide`. Soll die KI Dienste und Skills direkt verwalten, lässt sich der integrierte Skill `zevan-cli` im Client installieren.

## Funktionsweise

Clients verbinden sich ausschließlich mit Zevan; Zevan leitet Aufrufe an den jeweiligen MCP-Dienst weiter. Dienste lassen sich global freigeben oder einem bzw. mehreren Projekten zuordnen; Dienste ohne Zuordnung bleiben unter „Nicht gebunden“ und werden keinem Client bereitgestellt.

**Projekt-Routing**. Welche Tools die KI sieht, hängt vom gewählten Endpunkt ab:

| Endpunkt | Verfügbare Tools | Einsatzbereich |
| --- | --- | --- |
| `/gateway` | Zunächst nur globale Dienste. Ruft die KI anhand des Arbeitsverzeichnisses `zevan__use_project` auf, kommen die Dienste dieses Projekts hinzu | Alltag: eine Konfiguration für alle Projekte |
| `/gateway?project=<id>` | Ausschließlich die Dienste dieses Projekts, ohne globale Dienste | Projekte mit strikter Isolation |

Der Standard-Endpunkt blendet irrelevante Tools aus, ist aber keine Zugriffskontrolle: Die KI kann jedes registrierte Projekt einbinden.

**Prozesslebenszyklus**. `stdio`-Dienste starten bei Bedarf; im Leerlauf wird der gesamte Prozessbaum beendet. Lokale HTTP-/SSE-Dienste lassen sich ebenfalls von Zevan verwalten – unterstützt werden native Programme, Python, Node.js, Docker-Images, bestehende Container und Docker Compose, mit demselben Start bei Bedarf und Ruhezustand im Leerlauf. Die Standard-Leerlaufzeit beträgt 10 Minuten.

**Bedarfsweises Laden**. Bei Diensten mit vielen Tools lässt sich diese Option aktivieren: Dienste mit mehr als 8 Tools werden zu einem Proxy-Tool zusammengeklappt, das die KI bei Bedarf erweitert; häufig genutzte Tools können angeheftet werden. Diese Option ist standardmäßig deaktiviert.

## Hauptfunktionen

### MCP-Dienstverwaltung

Einzelne Tools lassen sich gezielt aktivieren, deaktivieren, umbenennen oder neu beschreiben; zudem kann pro Dienst festgelegt werden, welche Clients ihn sehen dürfen. Tools lassen sich direkt in der Oberfläche testen, und im Fehlerfall steht der `stderr`-Ausgabestrom des Dienstes zur Ansicht bereit.

<p align="center"><img src="./images/en/services-tools.png" alt="MCP-Dienstliste, gruppiert nach Global, Projekt und Nicht gebunden, mit Tool-Anzahl, Kontextschätzung und Speicherverbrauch" width="860" /></p>

### Skill-Bibliothek

Scannt die Skill-Ordner aller Clients, erkennt gleichnamige Skills und unterscheidet zwischen identischem Ordner, identischem Inhalt und abweichendem Inhalt. Bei abweichendem Inhalt lassen sich Versionen vergleichen und gezielt importieren.

Skills können im gemeinsamen Verzeichnis `~/.agents/skills`, in einzelnen Clients oder in bestimmten Projekten installiert werden. Bei Projektinstallationen pflegt Zevan automatisch `.git/info/exclude`, ohne bereits von Git verfolgte Skills im Repository zu beeinträchtigen. Bearbeitungen oder Updates in Zevan behalten ältere Versionen bei, sodass ein Vergleich und Rollback jederzeit möglich sind.

<p align="center"><img src="./images/en/skills-library.png" alt="Kartenansicht der Skill-Bibliothek mit Gruppen, Tags und Installationsstatus pro Client" width="860" /></p>

### Online-Marktplatz

9 integrierte Quellen, erweiterbar um eigene Quellen:

- **Skills**: ModelScope, SkillHub, ClawHub, CocoLoop, Skill0, Vercel, Cloudflare
- **MCP-Dienste**: MCP Registry, ModelScope

Skill-Dateien lassen sich vor dem Import in der Vorschau prüfen. Bei MCP-Diensten werden Transportart und Startparameter automatisch vorausgefüllt und fehlende Pflichtfelder markiert.

### Statistiken, Protokolle und Backups

Die Übersicht erfasst Aufrufzahlen für 24 Stunden, 7 Tage und 30 Tage, listet die meistgenutzten Dienste, Tools und Clients auf und schätzt den Kontextverbrauch jedes Dienstes. Jeder Aufruf wird protokolliert und lässt sich filtern, mit maskierten Parametern und Ergebnissen prüfen oder direkt erneut ausführen.

Konfigurationen und Skills lassen sich über WebDAV, S3-kompatiblen Speicher oder ein privates GitHub-Repository sichern – wahlweise lokal verschlüsselt und automatisch synchronisiert.

<p align="center"><img src="./images/en/overview-stats.png" alt="Aufrufstatistiken mit Aufrufvolumen, Top-5-Rangliste und MCP-Kontextverteilung" width="860" /></p>

## Clients und Plattformen

Die folgenden 16 Clients unterstützen Ein-Klick-Verbindung sowie den Scan und Import von Benutzer- und Projektkonfigurationen:

Claude Code · Codex · Cursor · Antigravity · VS Code · Windsurf · Trae / Trae CN · Gemini CLI · OpenCode · ZCode · Qoder · WorkBuddy · CodeBuddy · Kiro CLI · Kimi Code · Pi

DeepSeek Harness, Cline und Zed bieten Konfigurationssnippets zum manuellen Einfügen; DeepSeek Harness unterstützt zusätzlich Scan und Import von Projektkonfigurationen.

| Plattform | Architektur | Installationspaket | Voraussetzungen |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | `-setup.exe`, `-portable.exe` | WebView2-Laufzeit |
| macOS | Apple Silicon / Intel | `.dmg` | Keine |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` | WebKitGTK und Tray-Laufzeitbibliotheken |

<details>
<summary><b>Gateway-Parameter und Kompatibilität</b></summary>

- **Protokoll**: Das Gateway ist kompatibel mit MCP `2025-03-26` und `2026-07-28` und bindet `stdio`-, Streamable-HTTP- sowie klassische HTTP+SSE-Dienste an.
- **Bedarfsweises Laden**: `?tools=on-demand` am Endpunkt erzwingt das Zusammenklappen, `?tools=all` erzwingt die vollständige Liste. Claude Code, Codex, Antigravity, Cursor, Qoder, Pi, OpenCode, Kiro CLI, Kimi Code und ZCode bringen eine eigene Tool-Suche mit und erhalten stets alle Tools, sofern `?tools=on-demand` nicht explizit gesetzt ist.
- **Änderungen während einer Sitzung**: Bei aktiviertem „Präfix-Cache-Schutz“ greifen Änderungen an der Tool-Liste erst in neuen Sitzungen oder nach manuellem Klick auf „Sync“.
- **Datenverzeichnis**: Standardmäßig `~/.zevan/`, anpassbar über `ZEVAN_HOME`. Bei Upgrades werden Daten automatisch migriert; ältere Versionen öffnen neuere Daten schreibgeschützt.
- **Stabile Schnittstellen**: `/gateway`-Parameter, Meta-Tools, Felder in `config.json` und `global.json` sowie `zevan`-CLI-Parameter. `/api/v1/*` ist ausschließlich für die integrierte Oberfläche bestimmt und kann sich ändern.

</details>

<details>
<summary><b>Sicherheit und Datenschutz</b></summary>

- **Netzwerk**: Das Gateway lauscht ausschließlich auf `127.0.0.1` und prüft `Host` und `Origin` jeder Anfrage. Beim Durchsuchen des Marktplatzes, bei Fern-Backups und beim Aufruf externer MCP-Dienste werden die jeweiligen externen Adressen kontaktiert.
- **Tokens**: Zugangs-Tokens gewähren ausschließlich Zugriff auf `/gateway`. Die Verwaltungs-API nutzt ein separates Token, das nur über HTTP-Header übermittelt wird und weder in URLs noch in Protokollen auftaucht.
- **Projektisolation**: `/gateway?project=<id>` weist nicht registrierte Projekt-IDs ab. Für jeden Dienst lässt sich zusätzlich festlegen, welche Clients zugreifen dürfen.
- **Maskierung**: Aufrufprotokolle, Laufzeitprotokolle und standardmäßig exportierte Konfigurationspakete blenden Zugangsdaten automatisch aus.
- **Backup-Verschlüsselung**: Optional `Argon2id + AES-256-GCM`, lokal verschlüsselt vor dem Hochladen.
- **Deinstallation**: Zuerst Client-Konfigurationen unter „Snapshots“ wiederherstellen, Symlinks auf die Skill-Bibliothek und zu behaltende Dateien prüfen und erst danach `~/.zevan/` löschen.

</details>

## Entwicklung

Zevan wird mit Rust und Tauri 2 entwickelt. Für den Build aus dem Quellcode werden Rust `1.98.1`, Node.js 22+ und pnpm 12 benötigt:

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop

# Nur das Gateway ohne Desktop-Oberfläche starten
cargo run -p zevan-core --bin zevan-gateway -- --data-dir <Verzeichnis>
```

Vor dem Einreichen von Code bitte [CONTRIBUTING.md](./CONTRIBUTING.md) lesen. Fehler und Vorschläge gehören in [GitHub Issues](https://github.com/lumeyore/zevan/issues); vor dem Anhängen von Protokollen oder Konfigurationen bitte Tokens und lokale Pfade entfernen. Sicherheitslücken bitte vertraulich gemäß [SECURITY.md](../SECURITY.md) melden. Versionsänderungen stehen in [CHANGELOG.md](../CHANGELOG.md).

## Lizenz

[MIT](../LICENSE). Lizenzhinweise zu Drittkomponenten finden sich in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
