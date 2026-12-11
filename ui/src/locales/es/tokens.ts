import type { TokensMessages } from '@/locales/types';

export const esTokens: TokensMessages = {
  'tokens.snippets.clientTitle': 'Configuración MCP de {client}',
  'tokens.snippets.genericTitle': 'Configuración MCP',

  'tokens.lazyRule.snippet': `## Regla de enrutamiento automático de proyectos Zevan
- Si el espacio de trabajo está dentro del directorio raíz de un proyecto registrado en Zevan (o un subdirectorio), llama una vez a \`zevan__use_project\` (pasando \`project\`) al inicio de la sesión para montar sus herramientas, sin esperar aviso ni preguntar antes al usuario; fuera de todo proyecto registrado y sin relación con servicios específicos de un proyecto, no montes ninguno.
- Si el cliente carga herramientas MCP en diferido (Lazy), busca o lee \`zevan__use_project\` al inicio de la sesión para revisar la lista de proyectos registrados y llámalo para montar (si la lista de herramientas no se actualiza automáticamente, ejecuta bajo demanda con \`zevan__call_tool\`).`,
  'tokens.lazyRule.title': 'Fragmento de regla global de cliente',
  'tokens.lazyRule.tipAria': 'Acerca del fragmento de regla global de cliente',
  'tokens.lazyRule.tip':
    'Opcional. Pégalo en el archivo de reglas globales del cliente para cambiar de proyecto automáticamente según el directorio.',
  'tokens.lazyRule.copyRule': 'Copiar regla',
  'tokens.lazyRule.copiedToast': 'Fragmento de regla global copiado',
  'tokens.lazyRule.desc':
    'Pégalo en el archivo de reglas globales del cliente para alternar proyectos automáticamente por directorio.',
  'tokens.lazyRule.snippetTitle': 'Fragmento de regla global',

  'tokens.activity.online': 'En línea',
  'tokens.activity.lastActive': 'Última actividad {time}',
  'tokens.activity.visibleServicesOne': '{count} servicio visible ({tokens})',
  'tokens.activity.visibleServicesOther': '{count} servicios visibles ({tokens})',

  'tokens.row.switchColorTip': 'Haz clic para cambiar el color de ruta',
  'tokens.row.switchColorAria': 'Cambiar el color de ruta de {name}',
  'tokens.row.moreActionsAria': 'Más acciones',
  'tokens.row.menuViewSnippet': 'Ver fragmento de configuración',
  'tokens.row.menuSnapshots': 'Instantáneas y reversión',
  'tokens.row.menuRotate': 'Rotar token',
  'tokens.row.menuDelete': 'Eliminar token',

  'tokens.apply.previewFailed': 'Error al previsualizar la configuración del cliente',
  'tokens.apply.archivedRemoved': '{name} (archivado y eliminado)',
  'tokens.apply.upToDateTitle': 'La configuración de {client} ya está actualizada',
  'tokens.apply.upToDateDesc':
    'No es necesario volver a escribir; no se creó una nueva copia de seguridad',
  'tokens.apply.writtenTitle': 'Configuración de {client} guardada',
  'tokens.apply.writtenArchivedOne':
    '{count} servicio antiguo archivado; configuración original respaldada',
  'tokens.apply.writtenArchivedOther':
    '{count} servicios antiguos archivados; configuración original respaldada',
  'tokens.apply.writtenBackupDesc':
    'Copia de seguridad guardada; puedes revertir en cualquier momento',
  'tokens.apply.applyFailed': 'Error en la conexión con un clic',
  'tokens.apply.title': 'Conexión con un clic · {name}',
  'tokens.apply.phaseWriting': 'Respaldando y escribiendo…',
  'tokens.apply.phaseUnchanged': 'Actualizado',
  'tokens.apply.phaseDone': '✓ Escrito',
  'tokens.apply.descBefore': 'Combina la entrada ',
  'tokens.apply.descAfter': ' conservando la configuración existente.',
  'tokens.apply.targetFileLabel': 'Archivo de configuración destino',
  'tokens.apply.connectedBadge': 'Conectado',
  'tokens.apply.fileExists': 'El archivo existe',
  'tokens.apply.fileWillCreate': 'Se creará automáticamente',
  'tokens.apply.entryLabel': 'Entrada zevan por escribir',
  'tokens.apply.viewDiff': 'Ver diff completo',
  'tokens.apply.copiedSnippet': '{title} copiado',
  'tokens.apply.archiveOldTitle': 'Quitar MCP antiguos duplicados (respaldados automáticamente)',
  'tokens.apply.doneUnchangedNote':
    '✓ La configuración ya está actualizada; no hace falta escribir.',
  'tokens.apply.doneBackupNote':
    '✓ Configuración original respaldada en ~/.zevan/backups/client-configs/; puedes revertir en «Instantáneas».',
  'tokens.apply.preBackupBefore': 'Se respalda automáticamente antes de escribir en ',
  'tokens.apply.preBackupAfter': ', reversible en cualquier momento.',
  'tokens.apply.writing': 'Escribiendo',
  'tokens.apply.written': 'Escrito',
  'tokens.apply.confirmWrite': 'Confirmar escritura',

  'tokens.page.loadFailed': 'Error al cargar las credenciales de acceso',
  'tokens.page.nameRequired': 'Ingresa un nombre de cliente o elige un icono predefinido',
  'tokens.page.nameReserved': 'No se permite el nombre reservado "default"',
  'tokens.page.nameExists': 'El token {name} ya existe',
  'tokens.page.createdToast': 'Token {name} creado',
  'tokens.page.createFailed': 'Error al crear el token',
  'tokens.page.colorUpdateFailed': 'Error al actualizar el color de ruta',
  'tokens.page.rotatedToast': 'Token {name} rotado',
  'tokens.page.rotateFailed': 'Error al rotar el token',
  'tokens.page.deletedToast': 'Token {name} eliminado',
  'tokens.page.deleteFailed': 'Error al eliminar el token',
  'tokens.page.cardTitle': 'Tokens de acceso de cliente',
  'tokens.page.snapshotsBtn': 'Instantáneas',
  'tokens.page.generateBtn': 'Generar token',
  'tokens.page.emptyTitle': 'Aún no hay tokens de acceso de cliente',
  'tokens.page.emptyDesc': 'Crea tokens dedicados para tus clientes de IA',
  'tokens.page.hideToken': 'Ocultar token',
  'tokens.page.showToken': 'Mostrar token',
  'tokens.page.copyBearerTip': 'Copiar token',
  'tokens.page.copiedBearerToast': 'Token de {name} copiado',
  'tokens.page.snippetBtn': 'Fragmento',
  'tokens.page.reconnectBtn': 'Reconectar',
  'tokens.page.oneClickBtn': 'Conexión 1 clic',
  'tokens.page.createDialogTitle': 'Generar token de cliente',
  'tokens.page.clientNameLabel': 'Nombre del cliente',
  'tokens.page.clientNamePlaceholder': 'Escribe un nombre personalizado o elige un icono abajo',
  'tokens.page.clearPresetAria': 'Quitar cliente predefinido y volver a entrada manual',
  'tokens.page.clientLabel': 'Cliente',
  'tokens.page.clientIconsAria': 'Iconos de cliente',
  'tokens.page.presetSelectedTip': '{name} (clic de nuevo para quitar)',
  'tokens.page.moreClientsAria': 'Más clientes',
  'tokens.page.otherClientsAria': 'Otros clientes',
  'tokens.page.colorLabel': 'Color de ruta',
  'tokens.page.previewFallback': 'Vista previa de cliente',
  'tokens.page.saving': 'Guardando',
  'tokens.page.saved': 'Guardado',
  'tokens.page.failed': 'Error',
  'tokens.page.confirmDeleteTitle': 'Eliminar token · {name}',
  'tokens.page.confirmRotateTitle': 'Rotar token · {name}',
  'tokens.page.confirmDeleteDesc':
    'Al eliminarlo, este token quedará revocado de inmediato y los clientes que lo usen serán rechazados.',
  'tokens.page.confirmRotateDesc':
    'Al rotar se genera una clave nueva y la anterior deja de funcionar al instante; actualiza el Bearer Token en el cliente.',
  'tokens.page.confirmDeleteBtn': 'Confirmar eliminación',
  'tokens.page.confirmRotateBtn': 'Confirmar rotación',
  'tokens.page.snippetDialogTitle': 'Configuración de acceso MCP · {name}',
  'tokens.page.snippetDescBefore': 'La ruta predeterminada ',
  'tokens.page.snippetDescAfter':
    ' enruta automáticamente los servicios MCP del proyecto según el directorio actual.',
  'tokens.page.configPathLabel': 'Ruta del archivo de configuración: ',

  'tokens.snapshots.badgeFirstCreate': 'Creación',
  'tokens.snapshots.badgePreRestore': 'Pre-reversión',
  'tokens.snapshots.badgePreConnect': 'Pre-conexión',
  'tokens.snapshots.loadContentFailed': 'Error al leer el contenido de la instantánea',
  'tokens.snapshots.alreadyCurrentTitle': '{client} ya coincide con la configuración actual',
  'tokens.snapshots.alreadyCurrentDesc':
    'El archivo destino coincide con esta instantánea; no hace falta revertir',
  'tokens.snapshots.restoredTitle': 'Configuración de {client} revertida',
  'tokens.snapshots.restoredRemovedFile': 'Archivo de configuración recién creado eliminado',
  'tokens.snapshots.restoredReusedBackup':
    'Ya existía una instantánea idéntica; se reutilizó sin duplicar copias',
  'tokens.snapshots.restoredNewBackup':
    'Se guardó 1 instantánea de protección de la configuración anterior',
  'tokens.snapshots.deletedTitle': 'Instantánea eliminada',
  'tokens.snapshots.deletedDesc': 'Copia de {client} ({time}) eliminada',
  'tokens.snapshots.allClients': 'Todos los clientes',
  'tokens.snapshots.clearedTitle': 'Instantáneas de {scope} vaciadas',
  'tokens.snapshots.clearedDescOne': '{count} copia histórica eliminada',
  'tokens.snapshots.clearedDescOther': '{count} copias históricas eliminadas',
  'tokens.snapshots.restoreFailed': 'Error al revertir la instantánea',
  'tokens.snapshots.deleteFailed': 'Error al eliminar la instantánea',
  'tokens.snapshots.clearFailed': 'Error al vaciar las instantáneas',
  'tokens.snapshots.clearClientBtn': 'Vaciar instantáneas de {client}',
  'tokens.snapshots.clearAllBtn': 'Vaciar todas las instantáneas',
  'tokens.snapshots.dialogTitle': 'Instantáneas de configuración y reversión',
  'tokens.snapshots.dialogDesc':
    'Se conservan automáticamente hasta 10 instantáneas únicas por cliente; selecciona una para ver diferencias, revertir o limpiar.',
  'tokens.snapshots.filterAria': 'Filtrar instantáneas por cliente',
  'tokens.snapshots.allClientsCount': 'Todos los clientes ({count})',
  'tokens.snapshots.emptyTitle': 'Sin instantáneas de configuración',
  'tokens.snapshots.emptyDesc':
    'Se guarda automáticamente una copia del archivo original al conectar con un clic',
  'tokens.snapshots.matchesCurrent': 'Coincide',
  'tokens.snapshots.archivedCountOne': '{count} archivado',
  'tokens.snapshots.archivedCountOther': '{count} archivados',
  'tokens.snapshots.deleteTooltip': 'Eliminar esta instantánea',
  'tokens.snapshots.deleteAria': 'Eliminar instantánea de {client}',
  'tokens.snapshots.noneSelectedTitle': 'Ninguna instantánea seleccionada',
  'tokens.snapshots.noneSelectedDesc':
    'Haz clic en una instantánea de la izquierda para ver su contenido y diferencias',
  'tokens.snapshots.diffHeaderLabel': 'Archivo actual → Instantánea revertida',
  'tokens.snapshots.previewModeAria': 'Modo de vista previa',
  'tokens.snapshots.tabDiff': 'Diferencias',
  'tokens.snapshots.tabRaw': 'Texto original',
  'tokens.snapshots.masked': 'Enmascarado',
  'tokens.snapshots.plaintext': 'Texto plano',
  'tokens.snapshots.alreadyCurrentBtn': 'Ya actual',
  'tokens.snapshots.restoreBtn': 'Revertir a esta instantánea',
  'tokens.snapshots.matchesCurrentBanner':
    'Idéntico al archivo local actual (0 diferencias); no hace falta revertir.',
  'tokens.snapshots.viewRawBtn': 'Ver texto original',
  'tokens.snapshots.newFileWarning':
    'El archivo original no existía antes de conectar; revertir solo quitará la entrada zevan (o eliminará el archivo nuevo si queda vacío).',
  'tokens.snapshots.truncatedWarning':
    'El archivo supera 512 KiB; la vista previa se truncó por seguridad, pero la reversión usa el respaldo completo.',
  'tokens.snapshots.binaryWarning':
    'Contenido no UTF-8 o binario detectado; no hay vista previa de texto, pero la reversión exacta por bytes funciona.',
  'tokens.snapshots.reloadBtn': 'Recargar',
  'tokens.snapshots.binaryNoDiff': 'Los archivos binarios no admiten vista diff de texto',
  'tokens.snapshots.noPreviewContent': 'Sin contenido para mostrar',
  'tokens.snapshots.bothEmpty': 'Tanto el archivo destino como la instantánea están vacíos',
  'tokens.snapshots.collapseUnchangedOne': 'Contraer {count} línea sin cambios',
  'tokens.snapshots.collapseUnchangedOther': 'Contraer {count} líneas sin cambios',
  'tokens.snapshots.expandUnchangedOne':
    '⋯ {count} línea sin cambios contraída (clic para expandir) ⋯',
  'tokens.snapshots.expandUnchangedOther':
    '⋯ {count} líneas sin cambios contraídas (clic para expandir) ⋯',
  'tokens.snapshots.notExistedTitle': 'El archivo no existía antes de conectar',
  'tokens.snapshots.notExistedDesc':
    'Esta instantánea registra el estado previo a la creación y no contiene archivo original',
  'tokens.snapshots.footerNote':
    'Limpiar instantáneas solo borra el historial de copias y no afecta la configuración activa',
  'tokens.snapshots.confirmRestoreTitle': '¿Revertir la configuración de {client}?',
  'tokens.snapshots.confirmDeleteTitle': '¿Eliminar esta instantánea de configuración?',
  'tokens.snapshots.confirmClearTitle': '¿Vaciar las instantáneas de {scope}?',
  'tokens.snapshots.confirmFallbackTitle': 'Confirmar acción',
  'tokens.snapshots.confirmRestoreExistedDesc':
    'Restaurará {path} al estado del {time}. Si el archivo actual difiere de las copias existentes, se guardará una copia de seguridad «Pre-reversión»; si ya existe una igual, se reutilizará.',
  'tokens.snapshots.confirmRestoreCreatedDesc':
    'Quitará la entrada zevan de {path} (y eliminará el archivo creado si no queda otra configuración). Se guardará una copia «Pre-reversión» si no existía ya.',
  'tokens.snapshots.confirmDeleteDesc':
    'Eliminará permanentemente el registro de copia y el archivo .bak de {client} ({time}) sin modificar la configuración local activa.',
  'tokens.snapshots.confirmClearDescOne':
    'Eliminará {count} archivo de respaldo y su registro de índice sin afectar ninguna configuración activa.',
  'tokens.snapshots.confirmClearDescOther':
    'Eliminará {count} archivos de respaldo históricos y sus índices sin afectar ninguna configuración activa.',
  'tokens.snapshots.confirmRestoreBtn': 'Confirmar reversión',
  'tokens.snapshots.confirmDeleteBtn': 'Eliminar instantánea',
  'tokens.snapshots.confirmClearBtn': 'Confirmar vaciado',
};
