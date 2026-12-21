import type { ImportMessages } from '@/locales/types';

export const esImport: ImportMessages = {
  'import.error.readUpstreamsBlocked':
    'No se pudieron leer los servicios existentes; importación bloqueada. Vuelve a escanear: {error}',
  'import.error.readProjectsBlocked':
    'No se pudieron leer los proyectos existentes; importación bloqueada. Vuelve a escanear: {error}',
  'import.scan.doneTitle': 'Escaneo completo',
  'import.scan.foundOne': '{count} servicio candidato encontrado',
  'import.scan.foundOther': '{count} servicios candidatos encontrados',
  'import.scan.failedTitle': 'Error de escaneo',
  'import.test.toolsOne': '{count} herramienta',
  'import.test.toolsOther': '{count} herramientas',
  'import.apply.importedOne': '{count} configuración importada en Zevan',
  'import.apply.importedOther': '{count} configuraciones importadas en Zevan',
  'import.apply.writeFailed': 'Error al guardar la configuración',
  'import.apply.selectAtLeastOne': 'Selecciona al menos un servicio para importar',
  'import.apply.duplicateTargets':
    'Se detectó un par «ámbito / nombre de servicio» duplicado; cámbialo o desmárcalo antes de importar',

  'import.card.scanTitle': 'Escanear configuraciones MCP locales',
  'import.card.includeUserAria': 'Incluir archivos de configuración de usuario',
  'import.card.includeUserLabel': 'Incluir configs de usuario',
  'import.card.scanning': 'Escaneando',
  'import.card.scanBtn': 'Iniciar escaneo',
  'import.card.extraDirs': 'Directorios de proyecto adicionales',
  'import.card.extraDirsPlaceholder': 'Una ruta de proyecto por línea, p. ej. D:/Projects/my-app',
  'import.card.supportedClientsSummary':
    'Detecta automáticamente {count} clientes, incluidos Claude Code, Cursor y Codex',

  'import.filter.clientTabsAria': 'Filtrar por cliente de origen',
  'import.filter.allCount': 'Todos ({count})',
  'import.filter.unhitOne': '{count} cliente más sin nada que importar',
  'import.filter.unhitOther': '{count} clientes más sin nada que importar',
  'import.filter.unhitTipAria': 'Clientes sin nada que importar',
  'import.filter.unhitTip': 'Sin MCP externo configurado o solo conectado a Zevan: {clients}',
  'import.filter.listSep': ', ',
  'import.filter.mergedDupsOne': '· {count} duplicado combinado',
  'import.filter.mergedDupsOther': '· {count} duplicados combinados',
  'import.filter.searchPlaceholder': 'Filtrar servicios candidatos…',
  'import.filter.selectSafe': 'Elegir seguros',
  'import.filter.clear': 'Limpiar',
  'import.apply.writing': 'Escribiendo',
  'import.apply.done': 'Importado',
  'import.apply.failed': 'Error al importar',
  'import.apply.importSelected': 'Importar seleccionados ({count})',
  'import.empty.noCandidates':
    'No se encontraron entradas de servicios MCP importables en las ubicaciones seleccionadas',
  'import.empty.noMatch': 'No hay candidatos que coincidan con los filtros actuales',

  'import.row.duplicateNameErr': 'Conflicto de nombre con otro elemento marcado',
  'import.row.managedBadge': 'Gestionado',
  'import.row.sourcePrefix': 'Origen: {label}',
  'import.row.edit': 'Editar',
  'import.row.compareDiff': 'Comparar Diff',
  'import.row.compare': 'Comparar',
  'import.row.testing': 'Probando',
  'import.row.testPassed': 'OK',
  'import.row.testFailed': 'Error',
  'import.row.test': 'Probar',
  'import.row.scopeLabel': 'Ámbito',
  'import.row.scopePlaceholder': 'global o ID de proyecto',
  'import.row.nameLabel': 'Nombre del servicio',
  'import.row.shareLabel': 'Alcance compartido',
  'import.row.shareSession': 'Por sesión',
  'import.row.shareProject': 'Por proyecto',
  'import.row.shareGlobal': 'Global compartido',

  'import.diff.tabConflict': 'Diferencias entre clientes',
  'import.diff.tabManaged': 'Comparar con gestionado',
  'import.diff.conflictSummary':
    'difiere en {count} clientes locales (campos distintos resaltados; haz clic en una tarjeta para elegir versión)',
  'import.diff.selectVersionAria': 'Seleccionar versión de importación para {name}',
  'import.diff.recentlyModified': 'Más reciente',
  'import.diff.willImport': 'Se importará',
  'import.diff.clickToPick': 'Usar esta',
  'import.diff.managedIdentical':
    'Los campos clave coinciden con la configuración actual de Zevan (sin diferencias visibles)',
  'import.diff.managedDiffCountOne':
    'Comparación con la configuración actual de Zevan ({count} campo distinto resaltado)',
  'import.diff.managedDiffCountOther':
    'Comparación con la configuración actual de Zevan ({count} campos distintos resaltados)',
  'import.diff.currentConfigTitle': 'Configuración actual de Zevan',
  'import.diff.activeBadge': 'Activo',
  'import.diff.incomingTitle': 'Configuración a importar · {source}',
  'import.diff.renameToImport': 'Renombra o cambia el ámbito para importar',

  'import.helper.scopeRequired': 'Ingresa un ámbito',
  'import.helper.clientsOverflow': '{clients} ({count} clientes)',
  'import.helper.pathsSame': '{path} ({count} iguales)',
  'import.helper.conflictBadge': '{count} diffs cliente',
  'import.helper.mergedBadge': '{count} defs unidas',
  'import.helper.normalizedTip': 'Nombre normalizado: {raw} → {suggested}',
  'import.helper.versionedPathWarn':
    'La ruta cambia con las versiones de la app; se recomienda probar antes de importar',
  'import.localSkillsHint': '¿Buscas importar skills locales?',
  'import.goToLocalSkills': 'Ir a Skills → Skills locales',
};
