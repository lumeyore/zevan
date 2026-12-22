import type { ImportMessages } from '@/locales/types';

export const deImport: ImportMessages = {
  'import.error.readUpstreamsBlocked':
    'Vorhandene Dienste konnten nicht gelesen werden; Import blockiert. Bitte erneut scannen: {error}',
  'import.error.readProjectsBlocked':
    'Vorhandene Projekte konnten nicht gelesen werden; Import blockiert. Bitte erneut scannen: {error}',
  'import.scan.doneTitle': 'Scan abgeschlossen',
  'import.scan.foundOne': '{count} Kandidatendienst gefunden',
  'import.scan.foundOther': '{count} Kandidatendienste gefunden',
  'import.scan.failedTitle': 'Scan fehlgeschlagen',
  'import.test.toolsOne': '{count} Tool',
  'import.test.toolsOther': '{count} Tools',
  'import.apply.importedOne': '{count} Konfiguration in Zevan importiert',
  'import.apply.importedOther': '{count} Konfigurationen in Zevan importiert',
  'import.apply.writeFailed': 'Konfiguration konnte nicht geschrieben werden',
  'import.apply.selectAtLeastOne': 'Mindestens einen Dienst zum Import auswählen',
  'import.apply.duplicateTargets':
    'Doppelte Kombination „Bereich / Dienstname“ erkannt; bitte umbenennen oder abwählen',

  'import.card.scanTitle': 'Lokale MCP-Konfigurationen scannen',
  'import.card.includeUserAria': 'Benutzer-Konfigurationsdateien einbeziehen',
  'import.card.includeUserLabel': 'Benutzerkonfiguration einbeziehen',
  'import.card.scanning': 'Scanne',
  'import.card.scanBtn': 'Scan starten',
  'import.card.extraDirs': 'Zusätzliche Projektverzeichnisse',
  'import.card.extraDirsPlaceholder': 'Ein Projektpfad pro Zeile, z. B. D:/Projects/my-app',
  'import.card.supportedClientsSummary':
    'Erkennt {count} Clients automatisch, darunter Claude Code, Cursor und Codex',

  'import.filter.clientTabsAria': 'Nach Quell-Client filtern',
  'import.filter.allCount': 'Alle ({count})',
  'import.filter.unhitOne': '{count} weiterer Client ohne importierbare Einträge',
  'import.filter.unhitOther': '{count} weitere Clients ohne importierbare Einträge',
  'import.filter.unhitTipAria': 'Clients ohne importierbare Einträge',
  'import.filter.unhitTip':
    'Kein externer MCP konfiguriert oder nur mit Zevan verbunden: {clients}',
  'import.filter.listSep': ', ',
  'import.filter.mergedDupsOne': '· {count} Duplikat zusammengeführt',
  'import.filter.mergedDupsOther': '· {count} Duplikate zusammengeführt',
  'import.filter.searchPlaceholder': 'Kandidatendienste filtern…',
  'import.filter.selectSafe': 'Sichere wählen',
  'import.filter.clear': 'Leeren',
  'import.apply.writing': 'Schreibe',
  'import.apply.done': 'Importiert',
  'import.apply.failed': 'Import fehlgeschlagen',
  'import.apply.importSelected': 'Auswahl importieren ({count})',
  'import.empty.noCandidates': 'Keine importierbaren MCP-Dienste an den gewählten Orten gefunden',
  'import.empty.noMatch': 'Keine Kandidaten für die aktuellen Filter',

  'import.row.duplicateNameErr': 'Konflikt mit einem anderen ausgewählten Eintrag',
  'import.row.managedBadge': 'Verwaltet',
  'import.row.sourcePrefix': 'Quelle: {label}',
  'import.row.edit': 'Bearbeiten',
  'import.row.compareDiff': 'Diff vergleichen',
  'import.row.compare': 'Vergleichen',
  'import.row.testing': 'Teste',
  'import.row.testPassed': 'Bestanden',
  'import.row.testFailed': 'Fehlgeschlagen',
  'import.row.test': 'Testen',
  'import.row.scopeLabel': 'Bereich',
  'import.row.scopePlaceholder': 'global oder Projekt-ID',
  'import.row.nameLabel': 'Dienstname',
  'import.row.shareLabel': 'Freigabebereich',
  'import.row.shareSession': 'Pro Sitzung',
  'import.row.shareProject': 'Pro Projekt',
  'import.row.shareGlobal': 'Global geteilt',

  'import.diff.tabConflict': 'Unterschiede nach Client',
  'import.diff.tabManaged': 'Mit verwaltet vergleichen',
  'import.diff.conflictSummary':
    'unterscheidet sich in {count} lokalen Clients (abweichende Felder hervorgehoben; Karte klicken zum Wechseln)',
  'import.diff.selectVersionAria': 'Importversion für {name} wählen',
  'import.diff.recentlyModified': 'Zuletzt geändert',
  'import.diff.willImport': 'Wird importiert',
  'import.diff.clickToPick': 'Auswählen',
  'import.diff.managedIdentical':
    'Kernfelder stimmen mit der aktuellen Zevan-Konfiguration überein (keine sichtbaren Unterschiede)',
  'import.diff.managedDiffCountOne':
    'Vergleich mit aktueller Zevan-Konfiguration ({count} abweichendes Feld hervorgehoben)',
  'import.diff.managedDiffCountOther':
    'Vergleich mit aktueller Zevan-Konfiguration ({count} abweichende Felder hervorgehoben)',
  'import.diff.currentConfigTitle': 'Aktuelle Zevan-Konfiguration',
  'import.diff.activeBadge': 'Aktiv',
  'import.diff.incomingTitle': 'Eingehende Konfiguration · {source}',
  'import.diff.renameToImport': 'Zum Importieren umbenennen oder Bereich ändern',

  'import.helper.scopeRequired': 'Bitte Bereich eingeben',
  'import.helper.clientsOverflow': '{clients} ({count} Clients)',
  'import.helper.pathsSame': '{path} ({count} identisch)',
  'import.helper.conflictBadge': '{count} Client-Diffs',
  'import.helper.mergedBadge': '{count} Defs vereint',
  'import.helper.normalizedTip': 'Name normalisiert: {raw} → {suggested}',
  'import.helper.versionedPathWarn':
    'Pfad ändert sich mit App-Versionen; vor dem Import testen empfohlen',
  'import.localSkillsHint': 'Möchten Sie lokale Skills importieren?',
  'import.goToLocalSkills': 'Zu Skills → Lokale Skills',
};
