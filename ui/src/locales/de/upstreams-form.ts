import type { UpstreamsFormMessages } from '@/locales/types';

export const deUpstreamsForm: UpstreamsFormMessages = {
  'upstreamsForm.paste.urlWithHeadersOne': '{transport} erkannt · {count} Header',
  'upstreamsForm.paste.urlWithHeadersOther': '{transport} erkannt · {count} Header',
  'upstreamsForm.paste.urlSimple': '{transport}-URL erkannt',
  'upstreamsForm.paste.urlWithName': '{transport} erkannt · {name}',
  'upstreamsForm.paste.jsonWithName': 'MCP-Konfiguration erkannt · {name} ({transport})',
  'upstreamsForm.paste.jsonGeneric': '{transport}-JSON-Konfiguration erkannt',
  'upstreamsForm.paste.jsonMulti': '{count} Dienste erkannt; {name} ausgefüllt',
  'upstreamsForm.paste.cmdBase': 'STDIO erkannt · {command}',
  'upstreamsForm.paste.cmdArgsOne': '{count} Argument',
  'upstreamsForm.paste.cmdArgsOther': '{count} Argumente',
  'upstreamsForm.paste.cmdEnvOne': '{count} Umgebungsvariable',
  'upstreamsForm.paste.cmdEnvOther': '{count} Umgebungsvariablen',
  'upstreamsForm.paste.listSep': ', ',
  'upstreamsForm.paste.formJsonFilled': 'MCP-JSON-Konfiguration analysiert und ausgefüllt',
  'upstreamsForm.paste.unrecognizedTitle': 'Inhalt der Zwischenablage nicht erkannt',
  'upstreamsForm.paste.unrecognizedDesc':
    'Unterstützt mcpServers-JSON, STDIO-Befehle oder Dienst-URLs',

  'upstreamsForm.cmd.singleLine': 'Einzeilig',
  'upstreamsForm.cmd.multiLine': 'Mehrzeilig',
  'upstreamsForm.cmd.lockedMultilineTip':
    'Argumente enthalten Zeilenumbrüche; mehrzeilige Bearbeitung ist zum Erhalt gesperrt',
  'upstreamsForm.cmd.chipCmdTip': 'Befehl: {command} (Klick für mehrzeilige Bearbeitung)',
  'upstreamsForm.cmd.chipArgTip': '{arg} (Klick für mehrzeilige Bearbeitung)',
  'upstreamsForm.cmd.removeArgAria': 'Argument {arg} entfernen',
  'upstreamsForm.cmd.emptyStringLabel': 'leere Zeichenkette',
  'upstreamsForm.cmd.executableLabel': 'Ausführbarer Befehl',
  'upstreamsForm.cmd.argsPerLineLabel': 'Argumente (eins pro Zeile)',

  'upstreamsForm.kv.missingKey':
    'Ein Eintrag hat keinen Schlüsselnamen; ergänzen oder Zeile entfernen',
  'upstreamsForm.kv.keyHasSpaces': 'Schlüssel „{key}“ darf keine Leerzeichen enthalten',
  'upstreamsForm.kv.duplicateKey': 'Doppelter Schlüssel „{key}“',
  'upstreamsForm.kv.splitFilledOne': '{count} {label}-Eintrag ausgefüllt',
  'upstreamsForm.kv.splitFilledOther': '{count} {label}-Einträge automatisch aufgeteilt',
  'upstreamsForm.kv.pasteInvalid':
    'Keine gültigen {label} in der Zwischenablage (KEY=VAL oder JSON-Objekt unterstützt)',
  'upstreamsForm.kv.pastedOne': '{count} {label}-Eintrag ausgefüllt',
  'upstreamsForm.kv.pastedOther': '{count} {label}-Einträge ausgefüllt',
  'upstreamsForm.kv.maskBtn': 'Maskieren',
  'upstreamsForm.kv.plaintextBtn': 'Klartext',
  'upstreamsForm.kv.pasteBtn': 'Einfügen',
  'upstreamsForm.kv.keyInputAria': '{label} Schlüssel {index}',
  'upstreamsForm.kv.valueInputAria': '{label} Wert {index}',
  'upstreamsForm.kv.maskedValueTip':
    'Oben auf „Klartext“ klicken, um sensible Werte anzuzeigen oder zu bearbeiten',
  'upstreamsForm.kv.deleteRowAria': '{label} Zeile {index} löschen',

  'upstreamsForm.json.placeholder':
    'mcpServers-JSON oder Dienstkonfiguration einfügen oder oben „Beispiele ▾“ wählen',
  'upstreamsForm.json.pasteHint': 'bitte direkt mit Strg+V einfügen',
  'upstreamsForm.json.multiPrompt':
    '{count} Dienste erkannt; wählen Sie 1 zum Import in diese Konfiguration:',
  'upstreamsForm.json.multiGroupAria': 'Einzelnen Dienst zum Import wählen',
  'upstreamsForm.json.fieldTip':
    'Kompatibel mit mcpServers-Wrapper, benannten oder reinen command/url-Objekten; Live-Sync mit Formular',
  'upstreamsForm.json.maskPreview': 'Maskierte Vorschau',
  'upstreamsForm.json.editPlaintext': 'Klartext bearbeiten',
  'upstreamsForm.json.copiedRedacted': 'Maskiertes JSON kopiert',
  'upstreamsForm.json.copiedPlain': 'JSON-Konfiguration kopiert',
  'upstreamsForm.json.examplesBtn': 'Beispiele',
  'upstreamsForm.json.exampleStdio': 'STDIO-Beispiel',
  'upstreamsForm.json.exampleHttp': 'HTTP-Beispiel',
  'upstreamsForm.json.maskedErrorBanner':
    'Aktuelle Konfiguration enthält Fehler; oben auf „Klartext bearbeiten“ klicken.',
  'upstreamsForm.json.maskedReadonlyNote':
    'Zugangsdaten sind maskiert (schreibgeschützt); oben „Klartext bearbeiten“ wählen',
  'upstreamsForm.json.recognizedService': 'Erkannt als {transport}-Dienst',
  'upstreamsForm.json.editKeyIgnored':
    'Im Bearbeitungsmodus bleibt der Schlüssel „{name}“ erhalten; JSON-Schlüssel „{rawName}“ ignoriert',
  'upstreamsForm.json.redactPreviewFailed': 'Maskierte Vorschau fehlgeschlagen',
  'upstreamsForm.json.redactPreviewLoading': 'Maskierte Vorschau wird erzeugt…',
  'upstreamsForm.json.slugRequired': 'Bitte einen Dienstnamen eingeben',
  'upstreamsForm.json.slugLength': 'Dienstname muss zwischen 1 und 16 Zeichen lang sein',
  'upstreamsForm.json.slugEdgeHyphen':
    'Dienstname darf nicht mit einem Bindestrich beginnen oder enden',
  'upstreamsForm.json.slugChars':
    'Dienstname darf nur Kleinbuchstaben, Ziffern und Bindestriche enthalten',
  'upstreamsForm.json.slugReserved': 'Dienstname darf nicht den reservierten Namen zevan verwenden',
  'upstreamsForm.json.iconMustBeString': 'Feld „icon“ muss eine Zeichenkette sein',
  'upstreamsForm.json.iconLength': 'Feld „icon“ muss zwischen 1 und 32 Zeichen lang sein',
  'upstreamsForm.json.iconEdgeHyphen':
    'Feld „icon“ darf nicht mit einem Bindestrich beginnen oder enden',
  'upstreamsForm.json.iconChars':
    'Feld „icon“ darf nur Kleinbuchstaben, Ziffern und Bindestriche enthalten',
  'upstreamsForm.json.fieldMustBeObject': 'Feld „{field}“ muss ein JSON-Objekt sein',
  'upstreamsForm.json.fieldEntryMustBeString':
    'Wert von „{field}.{key}“ muss eine Zeichenkette sein',
  'upstreamsForm.json.fieldMustBeStringArray': 'Feld „{field}“ muss ein String-Array sein',
  'upstreamsForm.json.fieldItemMustBeString': 'Feld „{field}[{index}]“ muss eine Zeichenkette sein',
  'upstreamsForm.json.fieldMustBeString': 'Feld „{field}“ muss eine Zeichenkette sein',
  'upstreamsForm.json.fieldMustBeBoolean': 'Feld „{field}“ muss ein Wahrheitswert sein',
  'upstreamsForm.json.fieldMustBePositive': 'Feld „{field}“ muss eine Zahl größer als 0 sein',
  'upstreamsForm.json.fieldMustBeNonNegative': 'Feld „{field}“ muss eine nicht-negative Zahl sein',
  'upstreamsForm.json.fieldEnumMustBeString': 'Feld „{field}“ muss eine Zeichenkette sein ({hint})',
  'upstreamsForm.json.fieldEnumInvalid': 'Ungültiger Wert „{value}“ für „{field}“ ({hint})',
  'upstreamsForm.json.unsupportedTransport':
    'Nicht unterstützter Transport „{type}“; nur stdio, http oder sse unterstützt',
  'upstreamsForm.json.bothCommandAndUrl':
    'command und url können nicht gleichzeitig gesetzt sein; einen Transport wählen',
  'upstreamsForm.json.missingEndpoint':
    'Pflichtfeld fehlt: STDIO benötigt command, HTTP/SSE benötigt url',
  'upstreamsForm.json.invalidShare':
    'Ungültiger Wert „{value}“ für „share“; erwartet session, project oder global',
  'upstreamsForm.json.timeoutMustBePositive': 'Zeitlimit muss größer als 0 sein',
  'upstreamsForm.json.toolsMustBeObject': 'Feld „tools“ muss ein Objekt mit allow / deny sein',
  'upstreamsForm.json.agentsMustBeObject': 'Feld „agents“ muss ein Objekt mit only-Array sein',
  'upstreamsForm.json.sleepPolicyHint': 'on_demand, always_on oder manual',
  'upstreamsForm.json.managedRuntimeHint': 'binary, python, node oder docker',
  'upstreamsForm.json.dockerModeHint': 'managed, attach oder compose',
  'upstreamsForm.json.stdioNeedsCommand': 'STDIO-Dienst benötigt ein nicht-leeres Feld „command“',
  'upstreamsForm.json.remoteNeedsUrl': '{transport}-Dienst benötigt ein nicht-leeres Feld „url“',
  'upstreamsForm.json.urlSchemeError': 'Dienst-„url“ muss mit http:// oder https:// beginnen',
  'upstreamsForm.json.invalidFormat': 'Ungültiges Format',
  'upstreamsForm.json.rootMustBeObject': 'Wurzelwert muss ein JSON-Objekt sein',
  'upstreamsForm.json.wrapperMustBeObject': 'Feld „{wrapper}“ muss ein JSON-Objekt sein',
  'upstreamsForm.json.wrapperEmpty': '„{wrapper}“ enthält keine Dienstkonfigurationen',
  'upstreamsForm.json.entryMustBeObject':
    'Konfiguration für Dienst „{key}“ muss ein JSON-Objekt sein',
  'upstreamsForm.json.emptyObject':
    'JSON-Objekt ist leer; command (STDIO) oder url (HTTP/SSE) angeben',
  'upstreamsForm.json.missingEndpointAlt':
    'Pflichtfeld fehlt: STDIO benötigt command, HTTP/SSE benötigt url',

  'upstreamsForm.fields.sleep5m': '5 Min.',
  'upstreamsForm.fields.sleep10mDefault': '10 Min. (Standard)',
  'upstreamsForm.fields.sleep30m': '30 Min.',
  'upstreamsForm.fields.sleepCustom': 'Benutzerdefiniert…',
  'upstreamsForm.fields.sleepManual': 'Manuell starten/stoppen',
  'upstreamsForm.fields.runtimeBinary': 'Lokale Binärdatei',
  'upstreamsForm.fields.idleMinutesError':
    'Leerlauf-Ruhezeit muss eine Ganzzahl zwischen 1 und 1440 sein (leer = 10 Min.)',
  'upstreamsForm.fields.urlRequired': 'Bitte Dienst-URL eingeben',
  'upstreamsForm.fields.urlSchemeError':
    'URL muss mit http://, https:// oder einer Umgebungsvariablen-Vorlage beginnen',
  'upstreamsForm.fields.tooltipAria': 'Info zu {label}',
  'upstreamsForm.fields.transportLabel': 'Protokoll',
  'upstreamsForm.fields.transportTip':
    'STDIO: lokaler CLI-Prozess; Streamable HTTP: lokales/entferntes HTTP; SSE: Legacy-Stream',
  'upstreamsForm.fields.customIdleMinutesAria': 'Benutzerdefinierte Ruhezeit in Minuten',
  'upstreamsForm.fields.minuteCompact': 'Min',
  'upstreamsForm.fields.minuteFull': 'Min.',

  'upstreamsForm.model.summaryTimeout': 'Zeitlimit {sec}s',
  'upstreamsForm.model.summaryShareAuto': 'Auto-Wiederverwendung',
  'upstreamsForm.model.summaryCustomCwd': 'Eigenes Verzeichnis',
  'upstreamsForm.model.summaryToolFilter': 'Tool-Filter',
  'upstreamsForm.model.summaryStartTimeout': 'Startlimit {sec}s',
  'upstreamsForm.model.summaryAutoRestart': 'Auto-Neustart',
  'upstreamsForm.model.summaryNoAutoRestart': 'Kein Auto-Neustart',
  'upstreamsForm.model.summaryReadyProbe': 'Bereitschaftsprüfung',
  'upstreamsForm.model.summaryHasDesc': 'Mit Notiz',
  'upstreamsForm.model.errManagedCommand': 'Bitte verwalteten Startbefehl eingeben',
  'upstreamsForm.model.errDockerContainer': 'Bitte Containernamen oder -ID eingeben',
  'upstreamsForm.model.errComposeFiles': 'Bitte mindestens einen Compose-Dateipfad angeben',
  'upstreamsForm.model.errDockerImage': 'Bitte Docker-Image-Namen eingeben',
  'upstreamsForm.model.errCommand': 'Bitte Startbefehl eingeben',
  'upstreamsForm.model.errReadyUrl':
    'Bereitschafts-URL muss mit http://, https:// oder einer Umgebungsvariablen-Vorlage beginnen',
  'upstreamsForm.model.errSelectOneMulti':
    'Dieser Bereich konfiguriert einen einzelnen MCP-Dienst; oben 1 Dienst auswählen',
  'upstreamsForm.model.errJsonEmpty': 'Bitte MCP-Dienst-JSON eingeben oder einfügen',

  'upstreamsForm.form.displayAlias': 'Anzeigename',
  'upstreamsForm.form.displayAliasTip':
    'Lesbarer Name in der Oberfläche; ändert das Tool-Präfix nicht',
  'upstreamsForm.form.collapseAliasAria': 'Anzeigenamen ausblenden',
  'upstreamsForm.form.displayAliasPlaceholder': 'Optional, z. B. Lokale Dokusuche',
  'upstreamsForm.form.commandLabel': 'Startbefehl',
  'upstreamsForm.form.commandTip':
    'Teilt einzeilige Befehle oder eingefügtes mcpServers-JSON automatisch auf; erhält Pfade mit Leerzeichen',
  'upstreamsForm.form.envLabel': 'Umgebungsvariablen',
  'upstreamsForm.form.envTip': `Unterstützt mehrzeilige .env (KEY=VAL) oder JSON; \${env:VAR}-Referenzen bleiben Klartext`,
  'upstreamsForm.form.addEnvBtn': 'Umgebungsvariable hinzufügen',
  'upstreamsForm.form.idleSleepLabel': 'Leerlauf-Ruhezustand',
  'upstreamsForm.form.stdioIdleTip':
    'STDIO wird lokal von Zevan verwaltet: stoppt Leerlaufprozesse und startet bei Aufruf automatisch neu',
  'upstreamsForm.form.managedByZevanBadge': 'Lokal von Zevan verwaltet',
  'upstreamsForm.form.urlLabel': 'Dienst-URL',
  'upstreamsForm.form.urlTip':
    'Standard-mcpServers-JSON direkt einfügen zum automatischen Ausfüllen',
  'upstreamsForm.form.headersTip': `Unterstützt mehrzeilige Key: Value oder JSON; \${env:VAR}-Referenzen bleiben Klartext`,
  'upstreamsForm.form.addHeaderBtn': 'Header hinzufügen',
  'upstreamsForm.form.visibilityLabel': 'Client-Sichtbarkeit',
  'upstreamsForm.form.visibilityTip':
    'Tools und Aufrufe nach Client isolieren (Token-Client > Token-Name > clientInfo)',
  'upstreamsForm.form.advancedTitle': 'Erweiterte Einstellungen',
  'upstreamsForm.form.shareScopeLabel': 'Wiederverwendung',
  'upstreamsForm.form.shareScopeTip': 'Auto / Pro Sitzung / Pro Projekt / Global geteilt',
  'upstreamsForm.form.timeoutSecLabel': 'Zeitlimit (Sek.)',
  'upstreamsForm.form.timeoutSecTip': 'Maximale Wartezeit für Prozessstart oder MCP-Handshake',
  'upstreamsForm.form.cwdLabel': 'Arbeitsverzeichnis',
  'upstreamsForm.form.cwdStdioTip': `Prozessverzeichnis; unterstützt \${projectRoot} und \${project}`,
  'upstreamsForm.form.cwdManagedTip': `Unterstützt \${projectRoot} und \${serviceDataDir}`,
  'upstreamsForm.form.descLabel': 'Zweckbeschreibung',
  'upstreamsForm.form.descTip':
    'Kurze Beschreibung der Fähigkeiten; wird beim automatischen Projekt-Routing zuerst angezeigt',
  'upstreamsForm.form.descPlaceholder': 'Optional: Einzeiler zum Einsatzzweck',
  'upstreamsForm.form.allowListLabel': 'Tool-Freigabeliste',
  'upstreamsForm.form.allowListTip': 'Unterstützt *-Platzhalter; leer gibt alle Tools frei',
  'upstreamsForm.form.allowListPlaceholder': 'Leer für alle Tools',
  'upstreamsForm.form.denyListLabel': 'Tool-Sperrliste',
  'upstreamsForm.form.denyListTip': 'Unterstützt *-Platzhalter; Sperrliste hat Vorrang',
  'upstreamsForm.form.managedParamsTitle': 'Verwaltete Laufzeitparameter',
  'upstreamsForm.form.copiedVarToast': 'Variable {var} kopiert',
  'upstreamsForm.form.copyDataDirTip': 'Klicken, um die Datenverzeichnis-Variable zu kopieren',
  'upstreamsForm.form.dockerNetworkLabel': 'Container-Netzwerkmodus',
  'upstreamsForm.form.dockerNetworkTip':
    'Entspricht Docker HostConfig.NetworkMode; leer nutzt Standardnetzwerk',
  'upstreamsForm.form.dockerNetworkPlaceholder': 'Optional, z. B. bridge / host / my-net',
  'upstreamsForm.form.dockerCmdLabel': 'Container-Startargumente (Cmd)',
  'upstreamsForm.form.dockerCmdTip':
    'Ein Argument pro Zeile; überschreibt das Standard-Cmd nach dem Image-Namen',
  'upstreamsForm.form.composeServicesLabel': 'Compose-Dienste',
  'upstreamsForm.form.composeServicesTip':
    'Leer steuert alle Dienste im Stack; Namen angeben für Teilsteuerung',
  'upstreamsForm.form.composeServicesPlaceholder':
    'Optional, durch Leerzeichen/Komma getrennt; leer = alle',
  'upstreamsForm.form.readyUrlLabel': 'Bereitschaftsprüfungs-URL',
  'upstreamsForm.form.readyUrlTip':
    'Standardmäßig die Dienst-URL; hier optional eigenen Health-Endpunkt angeben',
  'upstreamsForm.form.readyUrlPlaceholder': 'Optional, z. B. http://127.0.0.1:8080/health',
  'upstreamsForm.form.startTimeoutLabel': 'Start-Zeitlimit (Sek.)',
  'upstreamsForm.form.startTimeoutTip': 'Bereich 1–600, Standard 30',
  'upstreamsForm.form.stopGraceLabel': 'Stopp-Frist (Sek.)',
  'upstreamsForm.form.stopGraceTip': 'Bereich 1–120, Standard 5',
  'upstreamsForm.form.autoRestartAria': 'Automatischen Neustart bei Fehler umschalten',
  'upstreamsForm.form.autoRestartLabel': 'Auto-Neustart bei Absturz',
  'upstreamsForm.form.maxRestartsPrefix': 'Max.',
  'upstreamsForm.form.maxRestartsSuffix': 'Mal',
  'upstreamsForm.form.enableServiceLabel': 'Dienst aktivieren',
  'upstreamsForm.form.enableServiceTip':
    'Deaktivieren stoppt und verbirgt alle Tools, behält aber die Konfiguration',

  'upstreamsForm.managed.dockerModeManaged': 'Verwaltetes Image',
  'upstreamsForm.managed.dockerModeAttach': 'Vorhandener Container',
  'upstreamsForm.managed.dockerModeCompose': 'Compose-Stack',
  'upstreamsForm.managed.toggleLabel': 'Prozess / Container durch Zevan verwalten',
  'upstreamsForm.managed.toggleTip':
    'Startet und überwacht lokale Prozesse oder Container automatisch; für entfernte Dienste deaktiviert lassen',
  'upstreamsForm.managed.toggleAria': 'Prozess oder Container durch Zevan verwalten',
  'upstreamsForm.managed.runtimeLabel': 'Laufzeit',
  'upstreamsForm.managed.idleTip':
    'Stoppt Leerlaufprozesse; Dauerbetrieb startet automatisch mit dem Gateway',
  'upstreamsForm.managed.commandTip':
    'Vollständige Befehlszeile zum Aufteilen eingeben oder rechts mehrzeilig bearbeiten',
  'upstreamsForm.managed.dockerAccessLabel': 'Containermodus',
  'upstreamsForm.managed.dockerAccessTip':
    'Verwaltetes Image: erstellt Einzelcontainer; Vorhandener Container: startet/stoppt einen bestehenden Container; Compose-Stack: up -d / stop für mehrere Container (Volumes bleiben erhalten).',
  'upstreamsForm.managed.dockerAccessAria': 'Docker-Containermodus',
  'upstreamsForm.managed.dockerImageLabel': 'Docker-Image',
  'upstreamsForm.managed.dockerContainerNameLabel': 'Containername',
  'upstreamsForm.managed.dockerContainerNameTip':
    'Leer erzeugt automatisch einen festen Namen aus dem Dienstnamen',
  'upstreamsForm.managed.dockerContainerNamePlaceholder': 'Optional; sonst automatisch',
  'upstreamsForm.managed.dockerPortsLabel': 'Port-Zuordnungen',
  'upstreamsForm.managed.dockerPortsTip': 'Eins pro Zeile; Bindung an 127.0.0.1 empfohlen',
  'upstreamsForm.managed.dockerVolumesLabel': 'Volume-Mounts',
  'upstreamsForm.managed.dockerVolumesTip': `Unterstützt \${serviceDataDir}:/data und \${projectRoot}:/workspace`,
  'upstreamsForm.managed.attachContainerLabel': 'Name oder ID des vorhandenen Containers',
  'upstreamsForm.managed.composeFilesLabel': 'Compose-Dateien',
  'upstreamsForm.managed.composeFilesTip':
    'Ein compose.yml-Pfad pro Zeile; mehrere Dateien werden der Reihe nach überlagert',
  'upstreamsForm.managed.pickFilesBtn': 'Dateien wählen',
  'upstreamsForm.managed.composeProjectLabel': 'Projektname',
  'upstreamsForm.managed.composeProjectTip':
    'Entspricht docker compose -p; leer verwendet name aus Datei oder Ordnername',
  'upstreamsForm.managed.composeProjectPlaceholder': 'Automatisch erkennen',
  'upstreamsForm.managed.composeEnvFileLabel': 'Umgebungsdatei (.env)',
  'upstreamsForm.managed.composeEnvFileTip':
    'Entspricht --env-file; leer nutzt .env neben der Compose-Datei',
  'upstreamsForm.managed.composeEnvFilePlaceholder': 'Optional; Standard .env',
  'upstreamsForm.managed.attachEnvNote':
    'Beim Anhängen an einen bestehenden Container erfolgt nur start / stop; Umgebungsvariablen verwaltet der Container',
  'upstreamsForm.managed.composeEnvNote':
    'Ruhezustand führt nur compose stop aus (behält Container und Volumes); Umgebungsvariablen stammen aus Compose und .env',
  'upstreamsForm.managed.envLabel': 'Verwaltete Umgebungsvariablen',
  'upstreamsForm.managed.envTip': `Wird dem verwalteten Prozess/Container übergeben; unterstützt .env/JSON, \${serviceDataDir} und \${env:VAR}`,
  'upstreamsForm.managed.preflightHeader': 'Vorabprüfung & Startbefehl-Vorschau',
  'upstreamsForm.managed.preflightChecking': 'Prüft…',
  'upstreamsForm.managed.preflightBtn': 'Vorabprüfung',
  'upstreamsForm.managed.preflightOk': 'Umgebung und Startparameter sind einsatzbereit',
  'upstreamsForm.managed.preflightFailedDefault': 'Vorabprüfung fehlgeschlagen',
  'upstreamsForm.managed.portBusy': 'Port {port} belegt',
  'upstreamsForm.managed.portFree': 'Port {port} frei',
  'upstreamsForm.managed.launchCommandLabel': 'Startbefehl',
  'upstreamsForm.managed.copiedCommandToast': 'Startbefehl der Vorabprüfung kopiert',
  'upstreamsForm.managed.sleepBehavior': 'Ruheaktion: {command}',
  'upstreamsForm.managed.dataDir': 'Datenverzeichnis: {dir}',

  'upstreamsForm.sheet.editAria': 'Dienst {name} bearbeiten',
  'upstreamsForm.sheet.configModeAria': 'MCP-Konfigurationsmodus',
  'upstreamsForm.sheet.tabForm': 'Formular',
  'upstreamsForm.sheet.tabJson': 'JSON',
  'upstreamsForm.sheet.smartPaste': 'Smart-Einfügen',
  'upstreamsForm.sheet.scopeLabel': 'Bereich',
  'upstreamsForm.sheet.scopeTip':
    'Global ist immer sichtbar; Projektdienste werden über /gateway nach Verzeichnis oder per eigenem Zugang eingebunden',
  'upstreamsForm.sheet.serviceNameLabel': 'Dienstname',
  'upstreamsForm.sheet.serviceNameTipJson':
    'Tool-Präfix (name__tool), 1–16 Kleinbuchstaben, Ziffern oder Bindestriche; leer übernimmt JSON-Namen',
  'upstreamsForm.sheet.serviceNameTipForm':
    'Tool-Präfix (name__tool), 1–16 Kleinbuchstaben, Ziffern oder Bindestriche',
  'upstreamsForm.sheet.deleteServiceBtn': 'Dienst löschen',
  'upstreamsForm.sheet.saveFailedBtn': 'Fehlgeschlagen',
  'upstreamsForm.sheet.dirtyDotTip': 'Ungespeicherte Konfigurationsänderungen',
  'upstreamsForm.sheet.saveConfigBtn': 'Speichern',
  'upstreamsForm.sheet.discardTitle': 'Ungespeicherte Änderungen verwerfen?',
  'upstreamsForm.sheet.discardDesc': 'Beim Schließen gehen die aktuellen Änderungen verloren.',
  'upstreamsForm.sheet.keepEditingBtn': 'Weiter bearbeiten',
  'upstreamsForm.sheet.discardConfirmBtn': 'Verwerfen',
  'upstreamsForm.sheet.deleteTitle': '{name} löschen',
  'upstreamsForm.sheet.deleteDesc':
    'Laufende Instanzen werden gestoppt und die bisherige Konfiguration automatisch gesichert.',
  'upstreamsForm.sheet.deleteConfirmBtn': 'Löschen',
  'upstreamsForm.sheet.deletingBtn': 'Löscht…',

  'upstreamsForm.actions.preflightPassedToast': 'Vorabprüfung erfolgreich',
  'upstreamsForm.actions.preflightFailedToast': 'Vorabprüfung fehlgeschlagen',
  'upstreamsForm.actions.preflightCheckHint': 'Startbefehl und Port-Status prüfen',
  'upstreamsForm.actions.preflightReqFailed': 'Vorabprüfungs-Anfrage fehlgeschlagen',
  'upstreamsForm.actions.handshakePassed': 'Handshake erfolgreich ({duration})',
  'upstreamsForm.actions.detectedToolsOne': '{count} Tool erkannt',
  'upstreamsForm.actions.detectedToolsOther': '{count} Tools erkannt',
  'upstreamsForm.actions.testFailed': 'Verbindungstest fehlgeschlagen',
  'upstreamsForm.actions.testReqError': 'Fehler bei Testanfrage',
  'upstreamsForm.actions.savedProbing': 'Gespeichert; Tool-Katalog wird im Hintergrund ermittelt…',
  'upstreamsForm.actions.savedToast': 'Konfiguration gespeichert',
  'upstreamsForm.actions.saveFailedToast': 'Speichern fehlgeschlagen',
  'upstreamsForm.actions.deletedToast': 'Dienst {name} gelöscht',
  'upstreamsForm.actions.deleteFailedToast': 'Löschen fehlgeschlagen',
};
