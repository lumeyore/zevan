import type { ImportMessages } from '@/locales/types';

export const frImport: ImportMessages = {
  'import.error.readUpstreamsBlocked':
    'Impossible de lire les services existants ; importation bloquée. Veuillez relancer l’analyse : {error}',
  'import.error.readProjectsBlocked':
    'Impossible de lire les projets existants ; importation bloquée. Veuillez relancer l’analyse : {error}',
  'import.scan.doneTitle': 'Analyse terminée',
  'import.scan.foundOne': '{count} service candidat trouvé',
  'import.scan.foundOther': '{count} services candidats trouvés',
  'import.scan.failedTitle': "Échec de l'analyse",
  'import.test.toolsOne': '{count} outil',
  'import.test.toolsOther': '{count} outils',
  'import.apply.importedOne': '{count} configuration importée dans Zevan',
  'import.apply.importedOther': '{count} configurations importées dans Zevan',
  'import.apply.writeFailed': "Échec d'écriture de la configuration",
  'import.apply.selectAtLeastOne': 'Sélectionnez au moins un service à importer',
  'import.apply.duplicateTargets':
    'Doublon « portée / nom de service » détecté ; renommez ou décochez avant d’importer',

  'import.card.scanTitle': 'Analyser les configurations MCP locales',
  'import.card.includeUserAria': 'Inclure les fichiers de configuration utilisateur',
  'import.card.includeUserLabel': 'Inclure les configs utilisateur',
  'import.card.scanning': 'Analyse',
  'import.card.scanBtn': "Lancer l'analyse",
  'import.card.extraDirs': 'Répertoires de projet supplémentaires',
  'import.card.extraDirsPlaceholder': 'Un chemin de projet par ligne, ex. D:/Projects/my-app',
  'import.card.supportedClientsSummary':
    'Détecte automatiquement {count} clients, dont Claude Code, Cursor et Codex',

  'import.filter.clientTabsAria': 'Filtrer par client source',
  'import.filter.allCount': 'Tous ({count})',
  'import.filter.unhitOne': '{count} autre client sans élément à importer',
  'import.filter.unhitOther': '{count} autres clients sans élément à importer',
  'import.filter.unhitTipAria': 'Clients sans élément à importer',
  'import.filter.unhitTip':
    'Aucun MCP externe configuré, ou connecté uniquement à Zevan : {clients}',
  'import.filter.listSep': ', ',
  'import.filter.mergedDupsOne': '· {count} doublon fusionné',
  'import.filter.mergedDupsOther': '· {count} doublons fusionnés',
  'import.filter.searchPlaceholder': 'Filtrer les services candidats…',
  'import.filter.selectSafe': 'Sélectionner sûrs',
  'import.filter.clear': 'Effacer',
  'import.apply.writing': 'Écriture',
  'import.apply.done': 'Importé',
  'import.apply.failed': "Échec d'import",
  'import.apply.importSelected': 'Importer sélection ({count})',
  'import.empty.noCandidates':
    'Aucune entrée de service MCP importable trouvée dans les emplacements choisis',
  'import.empty.noMatch': 'Aucun candidat ne correspond aux filtres actuels',

  'import.row.duplicateNameErr': 'Conflit de nom avec un autre élément coché',
  'import.row.managedBadge': 'Géré',
  'import.row.sourcePrefix': 'Source : {label}',
  'import.row.edit': 'Modifier',
  'import.row.compareDiff': 'Comparer Diff',
  'import.row.compare': 'Comparer',
  'import.row.testing': 'Test',
  'import.row.testPassed': 'Réussi',
  'import.row.testFailed': 'Échec',
  'import.row.test': 'Tester',
  'import.row.scopeLabel': 'Portée',
  'import.row.scopePlaceholder': 'global ou ID de projet',
  'import.row.nameLabel': 'Nom du service',
  'import.row.shareLabel': 'Portée de partage',
  'import.row.shareSession': 'Par session',
  'import.row.shareProject': 'Par projet',
  'import.row.shareGlobal': 'Partage global',

  'import.diff.tabConflict': 'Différences multi-clients',
  'import.diff.tabManaged': 'Comparer avec existant',
  'import.diff.conflictSummary':
    'diffère entre {count} clients locaux (champs divergents surlignés ; cliquez une carte pour choisir la version)',
  'import.diff.selectVersionAria': "Choisir la version d'import pour {name}",
  'import.diff.recentlyModified': 'Plus récent',
  'import.diff.willImport': 'Sera importé',
  'import.diff.clickToPick': 'Utiliser',
  'import.diff.managedIdentical':
    'Les champs clés correspondent à la configuration Zevan actuelle (aucune différence visible)',
  'import.diff.managedDiffCountOne':
    'Comparaison avec la configuration Zevan actuelle ({count} champ différent surligné)',
  'import.diff.managedDiffCountOther':
    'Comparaison avec la configuration Zevan actuelle ({count} champs différents surlignés)',
  'import.diff.currentConfigTitle': 'Configuration Zevan actuelle',
  'import.diff.activeBadge': 'Actif',
  'import.diff.incomingTitle': 'Configuration à importer · {source}',
  'import.diff.renameToImport': 'Renommez ou changez la portée pour importer',

  'import.helper.scopeRequired': 'Veuillez saisir une portée',
  'import.helper.clientsOverflow': '{clients} ({count} clients)',
  'import.helper.pathsSame': '{path} ({count} identiques)',
  'import.helper.conflictBadge': '{count} écarts clients',
  'import.helper.mergedBadge': '{count} défs fusionnées',
  'import.helper.normalizedTip': 'Nom normalisé : {raw} → {suggested}',
  'import.helper.versionedPathWarn':
    "Le chemin varie selon la version de l'application ; test conseillé avant import",
  'import.localSkillsHint': 'Vous souhaitez importer des skills locaux ?',
  'import.goToLocalSkills': 'Aller dans Skills → Skills locaux',
};
