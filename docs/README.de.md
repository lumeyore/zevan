<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Desktop-MCP-Gateway für Multi-Agent-Workflows.**

Verwalte MCP-Dienste aus Claude Code, Cursor, Codex und weiteren Clients zentral an einem Ort — einmal konfigurieren, überall nutzen.

<p>
  <img src="https://img.shields.io/badge/version-v0.2.1-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#kompatibilität"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#kompatibilität"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · **Deutsch** · [Français](./README.fr.md) · [Español](./README.es.md)

<a href="#vorschau">Vorschau</a> · <a href="#installation">Installation</a> · <a href="#unterstützte-clients">Unterstützte Clients</a> · <a href="#sicherheit">Sicherheit</a> · <a href="#kompatibilität">Kompatibilität</a>

<img src="./images/en/overview-light.png" alt="Übersicht · Live-Routing und verwaltete Dienste" />

</div>

---

## Welches Problem löst Zevan?

Jeder KI-Agent pflegt eine eigene MCP-Konfiguration: Sobald ein Dienst hinzukommt oder geändert wird, muss dieselbe Anpassung in jedem Client wiederholt werden. Gleichzeitig teilen die meisten Agents ihre MCP-Konfiguration standardmäßig über alle Sitzungen hinweg, sodass projektspezifische Dienste auch in fremde Sitzungen geladen werden und das Kontextfenster belasten.

Zevan stellt ein zentrales lokales MCP-Gateway bereit. Jeder Client verbindet sich nur einmal mit dem Gateway, während alle Upstream-Dienste zentral gepflegt und clientübergreifend genutzt werden. Das Gateway isoliert Upstream-Dienste nach dem aktiven Projekt und routet nur die dort benötigten Tools, sodass fachfremde Tools aus anderen Sitzungen fernbleiben.

![Zevan Architekturdiagramm](./images/en/architecture.png)

## Warum Zevan

- **Nur eine Upstream-Konfiguration pflegen.** Alle Upstream-Dienste werden zentral in der Desktop-Konsole angelegt, bearbeitet und gesteuert; jeder Client behält nur einen Eintrag auf das lokale Gateway, und Änderungen greifen sofort nach dem Speichern.
- **Projekt-Tools bei Bedarf laden.** Der Standard-Endpunkt stellt zunächst nur globale Tools (Global) und den Index registrierter Projekte bereit; projektspezifische Tools werden erst beim Eintritt in den passenden Arbeitsbereich eingebunden und gelangen nicht in unbeteiligte Kontexte.
- **Prozesse bei Bedarf starten und automatisch freigeben.** Lokale `stdio`-Upstreams starten ihren Kindprozess erst beim ersten Aufruf, unterstützen Freigabe-Richtlinien auf Global-, Projekt- oder Sitzungsebene und räumen den Prozessbaum bei Leerlauf oder Sitzungsende zuverlässig ab.
- **Lokale HTTP/SSE-Dienste als Verwaltet betreiben.** Lokale Binärdateien, Python, Node.js sowie Docker-Dienste (verwaltete Images, bestehende Container, Compose-Stacks) lassen sich direkt über Zevan betreiben: Sie starten beim ersten Aufruf (`Aktiv`), wechseln im Leerlauf in den Zustand `Ruhend` und geben Speicher wieder frei. Das Seitenleisten-Panel „Speicher“ fasst den Verbrauch von Zevan und allen aktiven Diensten zusammen und pausiert Dienste einzeln oder gesammelt.
- **Ein-Klick-Verbindung für gängige Agents mit Konfigurations-Snapshots.** Zevan führt den `zevan`-Eintrag passend zum jeweiligen Client-Format zusammen, sichert zuvor automatisch die Originaldatei und ermöglicht unter „Konfigurations-Snapshots“ jederzeit Diff-Vergleiche und ein Rollback per Klick. → [Unterstützte Clients](#unterstützte-clients)
- **Getrennte Client-Tokens und Sichtbarkeitsregeln.** Für jeden Client lässt sich ein eigenes Zugangs-Token erzeugen, um Quellen in Topologie und Protokollen klar zu unterscheiden und jeden Upstream auf „Alle Clients“ oder „Ausgewählte“ einzuschränken. → [Sicherheit](#sicherheit)
- **Live-Visualisierung der Tool-Routen.** Übersicht und Projektansicht zeigen über animierte Verbindungen in Echtzeit, welche Clients auf welche globalen oder projektspezifischen Upstreams zugreifen, welches Tool gerade läuft und welchen Status jeder Dienst hat (`Bereit`, `Nicht verbunden`, `Offline`, `Deaktiviert`).
- **Nativ in Rust, leichtgewichtig im Dauerbetrieb.** Der Gateway-Kern ist in Rust implementiert, die Desktop-Oberfläche basiert auf Tauri 2 — mit minimalem Speicherverbrauch auch im Hintergrund.
- **Präfix-Cache des Modells stabil halten.** Das Pausieren und Aufwecken von Diensten verändert nicht die für Clients sichtbare Tool-Liste. Ist „Präfix-Cache-Schutz“ aktiviert, greifen Konfigurationsänderungen mitten im Gespräch erst in neuen Sitzungen, was unnötige Cache-Invalidierungen reduziert.

## Vorschau

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-light.png" alt="Übersicht · Live-Routing und verwaltete Dienste" /><br />
      <sub>Übersicht · Live-Routing und verwaltete Dienste</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-dark.png" alt="Übersicht · Dunkles Design" /><br />
      <sub>Übersicht · Dunkles Design</sub>
    </td>
  </tr>
</table>

<details>
<summary>Weitere Screenshots der Oberfläche anzeigen</summary>

#### Übersichts-Overlays

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-context.png" alt="Kontext-Token-Aufschlüsselung: Global dauerhaft und Projekt nach Bedarf" /><br />
      <sub>Kontext-Token-Aufschlüsselung: Global dauerhaft und Projekt nach Bedarf</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-resource.png" alt="Seitenleisten-Panel Speicher mit Details und Ein-Klick-Ruhezustand" /><br />
      <sub>Seitenleisten-Panel Speicher mit Details und Ein-Klick-Ruhezustand</sub>
    </td>
  </tr>
</table>

#### MCP-Dienste

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/services-tools.png" alt="Token-Schätzung pro Tool, 7-Tage-Aufrufe und Deaktivieren ungenutzter Tools" /><br />
      <sub>Token-Schätzung pro Tool, 7-Tage-Aufrufe und Deaktivieren ungenutzter Tools</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/services-managed.png" alt="Docker-Compose-Verwaltung und automatischer Ruhezustand" /><br />
      <sub>Docker-Compose-Verwaltung und automatischer Ruhezustand</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/services-add-managed.png" alt="Dienst hinzufügen mit Konfiguration für lokale Prozesse oder Container" width="50%" /><br />
      <sub>Dienst hinzufügen mit Konfiguration für lokale Prozesse oder Container</sub>
    </td>
  </tr>
</table>

#### Projekte

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/projects-list.png" alt="Projektkarten und Status aktiver Sitzungen" /><br />
      <sub>Projektkarten und Status aktiver Sitzungen</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/projects-detail.png" alt="Projektexklusive Dienste und isolierter Einstiegspunkt" /><br />
      <sub>Projektexklusive Dienste und isolierter Einstiegspunkt</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/projects-routing.png" alt="Projekt-Live-Routing und projektübergreifende Isolation" width="50%" /><br />
      <sub>Projekt-Live-Routing und projektübergreifende Isolation</sub>
    </td>
  </tr>
</table>

#### Client-Zugriff und Konfigurations-Snapshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/clients-access.png" alt="Client-Tokens, Routenfarben und Sichtbarkeitsbereich" /><br />
      <sub>Client-Tokens, Routenfarben und Sichtbarkeitsbereich</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/clients-setup-diff.png" alt="Vorabprüfung der Ein-Klick-Verbindung und vollständiger Diff" /><br />
      <sub>Vorabprüfung der Ein-Klick-Verbindung und vollständiger Diff</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/clients-snapshots.png" alt="Snapshot-Vergleich und Ein-Klick-Rollback" width="50%" /><br />
      <sub>Snapshot-Vergleich und Ein-Klick-Rollback</sub>
    </td>
  </tr>
</table>

#### Konfiguration importieren

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/import-supported.png" alt="Automatische Erkennung von 19 verbreiteten KI-Clients" /><br />
      <sub>Automatische Erkennung von 19 verbreiteten KI-Clients</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/import-scan-diff.png" alt="Schreibgeschützter Scan, Deduplizierung und clientübergreifender Diff" /><br />
      <sub>Schreibgeschützter Scan, Deduplizierung und clientübergreifender Diff</sub>
    </td>
  </tr>
</table>

#### Aufrufprotokolle

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/logs-list.png" alt="Mehrdimensionale Filter und Echtzeit-Aufrufprotokolle" /><br />
      <sub>Mehrdimensionale Filter und Echtzeit-Aufrufprotokolle</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/logs-inspector.png" alt="Maskierter Detail-Inspektor und direkte Wiederholung" /><br />
      <sub>Maskierter Detail-Inspektor und direkte Wiederholung</sub>
    </td>
  </tr>
</table>

#### Einstellungen und Schnellzugriff

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/settings-runtime.png" alt="Basisbetrieb, automatische Maskierung und Präfix-Cache-Schutz" /><br />
      <sub>Basisbetrieb, automatische Maskierung und Präfix-Cache-Schutz</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/command-palette-dark.png" alt="Globale Befehlspalette mit Ctrl+K" /><br />
      <sub>Globale Befehlspalette mit Ctrl+K</sub>
    </td>
  </tr>
</table>

</details>

## Unterstützte Clients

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

Formatunterschiede zwischen Clients werden automatisch berücksichtigt; Antigravity und Windsurf verwenden `serverUrl`.

## Weitere Funktionen

| Funktion | Beschreibung |
| --- | --- |
| **Verbindungstest & Tool-Testlauf** | Vor dem Speichern lässt sich die Verbindung prüfen und die Tool-Liste abrufen; einzelne Tools können direkt mit JSON-Parametern getestet werden, ohne Protokolle oder Statistiken zu beeinflussen. |
| **Aufrufprotokolle & Audit-Analyse** | Verlauf nach Client, Dienst oder Status filtern, Laufzeiten, Fehlermeldungen sowie automatisch maskierte Eingabe- und Ausgabedaten prüfen und Aufrufe direkt wiederholen. |
| **Remote-Statusprüfung & Offline-Nachprüfung** | Überwacht automatisch den Status globaler und projektaktiver Remote-Dienste; Dienste im Zustand `Offline` werden im Hintergrund erneut geprüft und lassen sich jederzeit per Klick nachprüfen. |
| **Routing-Regeln für Bedarfsladen** | Unter „Client-Zugriff“ stehen fertige Regel-Snippets bereit: Nach dem Einfügen in `AGENTS.md` oder `CLAUDE.md` werden `zevan__use_project` und `zevan__call_tool` zuverlässig ausgelöst. |
| **Konfigurationsmigration & In-App-Updates** | Exportiert maskierte Konfigurationspakete mit Diff-Vorschau vor dem Import; die Desktop-App erkennt neue Versionen automatisch, prüft Signaturen und aktualisiert direkt. |
| **Token-Schätzung & Tool-Anpassung** | Schätzt die Kontext-Token-Belegung pro Dienst und Tool; Tool-Aliase und Beschreibungen lassen sich unter „Anpassen“ standardmäßig oder pro Client ändern, ohne den Upstream anzutasten. |
| **Präfix-Cache-Schutz** | Unterdrückt im laufenden Gespräch Updates der Tool-Liste, um unnötige Invalidierungen des Modell-Präfix-Caches zu vermeiden; bei Bedarf lassen sich aktive Sitzungen manuell synchronisieren. |
| **Mehrsprachige Oberfläche** | Unterstützt 8 Sprachen (Englisch, Chinesisch vereinfacht und traditionell, Japanisch, Koreanisch, Deutsch, Französisch, Spanisch) sowie „Systemstandard“; sofortiger Wechsel ohne Neuladen in „Einstellungen“ oder über `Ctrl+K` für Konsole, Infobereich-Menü, native Dialoge und Portkonflikt-Diagnose. |

## Installation

Lade das passende Paket für deine Plattform von [GitHub Releases](https://github.com/lumeyore/zevan/releases) herunter und starte es: Für Windows stehen x64-/ARM64-NSIS-Installer sowie portable Einzeldateien bereit, für macOS `.dmg`-Images (Apple Silicon / Intel) und für Linux x64-/ARM64-Pakete als `.deb`, `.rpm` und `.AppImage`. Das Gateway lauscht standardmäßig auf `http://127.0.0.1:18765/gateway`. Nach dem ersten Start unter „Konfiguration importieren“ lokale Clients scannen oder Dienste unter „MCP-Dienste“ hinzufügen, danach unter „Client-Zugriff“ ein Token erzeugen und „Ein-Klick-Verbindung“ ausführen.

Für die manuelle Einrichtung steht unter „Client-Zugriff → Konfigurationssnippet anzeigen“ das passende Snippet je Client bereit. Das folgende generische JSON-Beispiel gilt für Standard-Clients; bei Antigravity und Windsurf ist `url` durch `serverUrl` zu ersetzen:

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": {
        "Authorization": "Bearer <dein-einstiegs-token>"
      }
    }
  }
}
```

### Aus dem Quellcode bauen

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

Systemvoraussetzungen, CLI-Modus, Prüf-Gates und Beitragsrichtlinien sind in [docs/CONTRIBUTING.md](./CONTRIBUTING.md) dokumentiert.

## Sicherheit

| Risiko | Schutz in Zevan |
| --- | --- |
| **Token-Rechteausweitung** | Einstiegs-Tokens gelten ausschließlich für `/gateway`; Verwaltungs-Endpunkte unter `/api/v1/*` akzeptieren nur das separate Admin-Token über HTTP-Header. |
| **Externe und Cross-Origin-Zugriffe** | Das Gateway lauscht strikt auf dem Loopback-Interface `127.0.0.1`; jede Anfrage durchläuft eine `Host`- und `Origin`-Prüfung. |
| **Tool-Vermischung zwischen Projekten** | `/gateway` lädt Projekt-Tools nach Bedarf anhand des Arbeitsbereichs; `/gateway?project=<id>` gibt ausschließlich Dienste des Zielprojekts frei und lehnt unbekannte Projekte ab. |
| **Offenlegung von Zugangsdaten in Logs und Exporten** | Aufruf-Payloads, Laufzeitlogs und Standard-Exporte maskieren Geheimnisse automatisch; reine Anzeigefelder wie Notizen und Farben gelangen nie in MCP-Antworten. |

Lokale Konfiguration, Datenbank `zevan.db`, Snapshots und Protokolle liegen standardmäßig unter `~/.zevan/` und lassen sich über die Umgebungsvariable `ZEVAN_HOME` umleiten. Vor einer Deinstallation können Client-Konfigurationen über „Konfigurations-Snapshots“ zurückgesetzt werden; anschließend genügt das Löschen dieses Verzeichnisses.

## Kompatibilität

| Plattform | Architekturen | Paketformate | Hinweise |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS-Installer (`-setup.exe`), portables Einzelpaket (`-portable.exe`) | Desktop-App nutzt die System-WebView2-Laufzeit |
| macOS | Apple Silicon / Intel | `.dmg` | Natives WebKit, unterstützt signierte In-App-Updates |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, einzelnes `.AppImage` | Desktop-App benötigt System-WebKitGTK und Tray-Bibliotheken |

- Nach außen stellt das Gateway ausschließlich einen reinen HTTP-MCP-Endpunkt bereit und unterstützt MCP `2025-03-26` sowie `2026-07-28`; als Upstreams werden `stdio`, Streamable HTTP und klassisches HTTP+SSE unterstützt.
- **Stabilitätsstufen der Schnittstellen**: Der Endpunkt `/gateway` samt Query-Parametern, Namen und Semantik der integrierten Meta-Tools (`zevan__use_project` und `zevan__call_tool`), die Schema-Felder von `config.json` und `global.json` sowie die CLI-Parameter von `zevan` gelten als stabile Schnittstellen; Schema-Änderungen erfolgen per Versionsmigration und werden im CHANGELOG dokumentiert. Die Verwaltungs-API `/api/v1` ist intern für die integrierte Konsole bestimmt und kann sich zwischen Versionen ändern.

## Lizenz

Fehlerberichte und Funktionswünsche bitte über [GitHub Issues](https://github.com/lumeyore/zevan/issues) einreichen; Sicherheitslücken vertraulich gemäß [SECURITY.md](../SECURITY.md) melden.

Veröffentlicht unter der [MIT-Lizenz](../LICENSE); Lizenzhinweise zu Open-Source-Drittkomponenten finden sich in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
