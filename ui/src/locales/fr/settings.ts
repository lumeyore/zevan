import type { SettingsMessages } from '@/locales/types';

export const frSettings: SettingsMessages = {
  'settings.appearance.title': 'Apparence',
  'settings.appearance.resetDefault': 'Réinitialiser',
  'settings.appearance.resetToast': 'Police et taille par défaut restaurées',

  'settings.language.label': 'Langue',
  'settings.language.groupTitle': 'Langue',
  'settings.language.ariaLabel': 'Sélectionner la langue de l’interface',
  'settings.language.saveFailedToast': 'Échec de l’enregistrement de la langue',

  'settings.language.name.en': 'Anglais',
  'settings.language.name.zh-CN': 'Chinois simplifié',
  'settings.language.name.zh-TW': 'Chinois traditionnel',
  'settings.language.name.ja': 'Japonais',
  'settings.language.name.ko': 'Coréen',
  'settings.language.name.de': 'Allemand',
  'settings.language.name.fr': 'Français',
  'settings.language.name.es': 'Espagnol',

  'settings.theme.label': 'Thème',
  'settings.palette.label': 'Style de couleur',
  'settings.palette.mono': 'Mono minimal',
  'settings.palette.teal': 'Sarcelle',
  'settings.palette.ocean': 'Bleu océan',
  'settings.palette.indigo': 'Indigo',
  'settings.fontSize.label': 'Taille de police',
  'settings.fontSize.decreaseAria': 'Réduire la taille de police',
  'settings.fontSize.increaseAria': 'Augmenter la taille de police',
  'settings.fontSize.inputAria': 'Taille de police en pixels',

  'settings.font.label': 'Police',
  'settings.font.systemDefault': 'Police système',
  'settings.font.defaultKeywords': 'police systeme defaut systeme segoe',
  'settings.font.fallbackNoticeDesktop':
    '« {font} » est introuvable parmi les polices installées ; la police système par défaut sera utilisée.',
  'settings.font.fallbackNoticeBrowser':
    '« {font} » n’a pas été détectée par le navigateur ; si elle n’est pas installée, la police système par défaut sera utilisée.',

  'connectionError.failed': 'Échec de la connexion',
  'connectionError.http401': 'HTTP 401 Unauthorized',
  'connectionError.http403': 'HTTP 403 Forbidden',
  'connectionError.http404': 'HTTP 404 Not Found',
  'connectionError.httpStatus': 'HTTP {status}',
  'connectionError.timeout': 'Délai de connexion dépassé',
  'connectionError.refused': 'Connexion refusée par le service cible',
  'connectionError.unreachable': 'Service cible inaccessible',
  'connectionError.dns': 'Échec de la résolution DNS',
  'connectionError.invalidHeaders': 'En-têtes HTTP invalides',
  'connectionError.invalidUrl': 'Format d’URL invalide',
  'connectionError.upstreamOffline': 'Le service amont est hors ligne',
  'connectionError.upstreamTimeout': 'Délai dépassé pour la requête amont',
  'connectionError.unauthorized': 'Authentification requise ou refusée',
  'connectionError.forbidden': 'Accès refusé par le service cible',

  'updater.error.UPDATER_NETWORK_TIMEOUT':
    'La vérification de mise à jour a expiré ou GitHub est inaccessible. Vérifiez votre réseau et réessayez.',
  'updater.error.UPDATER_RATE_LIMITED':
    'Limite de requêtes de l’API GitHub atteinte. Réessayez plus tard ou téléchargez depuis Releases.',
  'updater.error.UPDATER_DOWNLOAD_FAILED':
    'Échec du téléchargement du paquet de mise à jour. Vérifiez la connexion et réessayez.',
  'updater.error.UPDATER_SIGNATURE_INVALID':
    'Échec de la vérification de signature du paquet. Installation annulée par sécurité.',
  'updater.error.UPDATER_INVALID_URL':
    'URL de mise à jour rejetée par la liste autorisée. Seuls les liens HTTPS officiels Zevan sont admis.',
  'updater.error.UPDATER_INSTALL_LAUNCH_FAILED':
    'Impossible de lancer l’installeur. Veuillez télécharger et installer manuellement depuis GitHub Releases.',
  'updater.error.UPDATER_PACKAGE_VERIFY_FAILED':
    'Échec de vérification du manifeste ou du paquet de mise à jour. Réessayez ou téléchargez manuellement.',
  'updater.error.UPDATER_UNSUPPORTED_PLATFORM':
    'Ce format de paquet ne prend pas en charge la mise à jour automatique intégrée. Téléchargez depuis GitHub Releases.',
  'updater.error.fallback': 'Échec de l’opération de mise à jour.',

  'settings.font.loading': 'Chargement des polices système…',
  'settings.font.loadedDesktop': '{count} polices système installées chargées',
  'settings.font.loadedBrowserLocal': '{count} polices locales chargées',
  'settings.font.loadedBrowserFallback':
    'Mode navigateur · {count} polices courantes détectées ; saisissez un nom puis Entrée',
  'settings.font.selectAria': 'Choisir la police de l’interface',
  'settings.font.dialogAria': 'Choisir une police système',
  'settings.font.searchPlaceholder': 'Rechercher une police ou saisir un nom puis Entrée…',
  'settings.font.searchAria': 'Rechercher des polices système',
  'settings.font.clearSearchAria': 'Effacer la recherche',
  'settings.font.listAria': 'Liste des polices système',
  'settings.font.loadingInstalled': 'Chargement des polices locales…',
  'settings.font.noMatch': 'Aucune police système correspondante',
  'settings.font.useCustom': 'Utiliser la police personnalisée « {family} »',
  'settings.font.enterToApply': 'Entrée pour appliquer',
  'settings.font.defaultPreview': 'Éàç Aa 123',
  'settings.font.cjkPreview': 'CJK Aa',

  'settings.validate.listenRequired': 'Veuillez saisir une adresse d’écoute (ex. 127.0.0.1:18765)',
  'settings.validate.listenLoopback':
    'Doit être une adresse locale 127.0.0.1 avec port (ex. 127.0.0.1:18765)',
  'settings.validate.listenPortRange': 'Le port d’écoute doit être un entier entre 1 et 65535',
  'settings.validate.intRequired': 'Veuillez saisir {label}',
  'settings.validate.intInteger': '{label} doit être un nombre entier',
  'settings.validate.intRange': '{label} doit être compris entre {min} et {max}',
  'settings.validate.intMin': '{label} doit être supérieur ou égal à {min}',

  'settings.backup.diff.addedCount': 'Ajoutés {count}',
  'settings.backup.diff.overwrittenCount': 'Écrasés {count}',
  'settings.backup.diff.skippedCount': 'Ignorés {count}',
  'settings.backup.diff.emptyBucket': 'Aucun élément de ce type dans la sauvegarde',
  'settings.backup.diff.addedPrefix': 'Ajoutés :',
  'settings.backup.diff.overwrittenPrefix': 'Écrasés :',
  'settings.backup.diff.skippedPrefix': 'Ignorés :',

  'settings.runtime.title': 'Fonctionnement',
  'settings.runtime.listenLabel': 'Adresse d’écoute',
  'settings.runtime.listenTooltipAria': 'À propos de l’adresse d’écoute',
  'settings.runtime.listenTooltip':
    'IP et port de la passerelle locale. Boucle locale uniquement par défaut ; redémarrage requis après modification.',
  'settings.runtime.restartHint': 'Redémarrage requis',
  'settings.runtime.retentionLabel': 'Rétention des journaux',
  'settings.runtime.retentionTooltipAria': 'À propos de la rétention des journaux',
  'settings.runtime.retentionTooltip':
    'Durée de conservation en jours des journaux d’appels locaux avant purge automatique.',
  'settings.runtime.recordPayloadsLabel': 'Enregistrer les charges utiles (masquage auto)',
  'settings.runtime.recordPayloadsTooltipAria': 'À propos de l’enregistrement des charges utiles',
  'settings.runtime.recordPayloadsTooltip':
    'Masque et enregistre les entrées/sorties de chaque appel d’outil (max. 32 Ko) ; désactivez pour conserver uniquement les métadonnées.',
  'settings.runtime.cacheProtectionTooltipAria': 'À propos de la protection du cache de préfixe',
  'settings.runtime.cacheProtectionTooltip':
    'Gèle la liste d’outils des conversations en cours pour limiter les invalidations de cache ; les changements s’appliquent aux nouvelles sessions ou via Synchroniser.',
  'settings.runtime.syncing': 'Synchro…',
  'settings.runtime.syncCount': 'Synchroniser ({count})',

  'settings.loadFailed': 'Échec du chargement des paramètres',
  'settings.desktop.closeToTrayTitle': 'Réduire dans la zone de notification à la fermeture',
  'settings.desktop.closeToTrayDesc':
    'Maintient la passerelle active ; quittez depuis la zone de notification',
  'settings.desktop.closeToTrayEnabledToast': 'Réduction dans la zone de notification activée',
  'settings.desktop.closeToTrayDisabledToast': 'Réduction dans la zone de notification désactivée',
  'settings.desktop.closeToTrayEnabledDesc':
    'Fermer la fenêtre laisse Zevan tourner en arrière-plan',
  'settings.desktop.closeToTrayDisabledDesc': 'Fermer la fenêtre quitte directement Zevan',
  'settings.desktop.closeToTrayFailed':
    'Impossible de modifier la réduction en zone de notification',
  'settings.desktop.autostartTitle': 'Lancer à l’ouverture de session',
  'settings.desktop.autostartDesc': 'Démarre silencieusement dans la barre d’état',
  'settings.desktop.autostartEnabledToast': 'Démarrage automatique activé',
  'settings.desktop.autostartDisabledToast': 'Démarrage automatique désactivé',
  'settings.desktop.autostartEnabledDesc':
    'Zevan démarrera discrètement dans la zone de notification',
  'settings.desktop.autostartFailed': 'Échec de la configuration du démarrage automatique',

  'settings.backup.exportTitle': 'Exporter une sauvegarde locale',
  'settings.backup.exportTooltipAria': 'À propos de l’export de sauvegarde locale',
  'settings.backup.exportTooltip':
    'Exporte la configuration des services, projets et skills sans les jetons client ni admin.',
  'settings.backup.redactLabel': 'Masquer les champs sensibles',
  'settings.backup.redactTooltipAria': 'À propos du masquage des champs sensibles',
  'settings.backup.redactTooltip':
    'Masque automatiquement les variables d’environnement, en-têtes et identifiants URL.',
  'settings.backup.exporting': 'Export…',
  'settings.backup.exportBtn': 'Exporter le paquet',
  'settings.backup.exportSuccess': 'Paquet de configuration exporté',
  'settings.backup.exportDescRedacted': '{file} (champs sensibles masqués)',
  'settings.backup.exportDescPlain':
    '{file} (contient des secrets en clair ; conservez-le en lieu sûr)',
  'settings.backup.exportFailed': 'Échec de l’export du paquet',
  'settings.backup.importTitle': 'Importer une sauvegarde',
  'settings.backup.importDesc': 'Importe services, projets et skills sans supprimer l’existant',
  'settings.backup.selectFileAria': 'Sélectionner un fichier JSON de sauvegarde',
  'settings.backup.previewing': 'Vérification…',
  'settings.backup.importBtn': 'Importer un paquet',
  'settings.backup.parseFailed': 'Impossible d’analyser le paquet',
  'settings.backup.invalidJsonDesc': 'Veuillez choisir un fichier JSON UTF-8 valide',
  'settings.backup.rootMustBeObject': 'La racine du paquet doit être un objet JSON',
  'settings.backup.previewFailed': 'Échec de la pré-vérification du paquet',
  'settings.backup.refreshPreviewFailed': 'Impossible d’actualiser l’aperçu des différences',
  'settings.backup.importComplete': 'Import du paquet terminé',
  'settings.backup.importCompleteDesc':
    '{services} services et {projects} projets mis à jour (sauvegarde dans {dir})',
  'settings.backup.importCompleteDescWithSkills':
    '{services} services, {projects} projets et {skills} skills mis à jour (sauvegarde dans {dir})',
  'settings.backup.importFailed': 'Échec de l’import du paquet',
  'settings.backup.dialogTitle': 'Confirmer l’import du paquet',
  'settings.backup.dialogDescPrefix': 'Fichier analysé',
  'settings.backup.dialogDescSuffix':
    ' ; un instantané de votre configuration locale sera créé avant l’import.',
  'settings.backup.modeAria': 'Mode de fusion d’import',
  'settings.backup.modeMerge': 'Fusion incrémentale (par défaut)',
  'settings.backup.modeOverwrite': 'Écraser les homonymes',
  'settings.backup.modeMergeDesc':
    'Importe uniquement les éléments absents localement et conserve les existants.',
  'settings.backup.modeOverwriteDesc':
    'Écrase les éléments de même nom sans supprimer les autres configurations locales.',
  'settings.backup.redactedNoticePrefix': 'Contient {count} champs masqués (',
  'settings.backup.redactedNoticeSuffix':
    ') ; renseignez les secrets dans chaque service après import',
  'settings.backup.groupGlobal': 'Services globaux',
  'settings.backup.groupProjects': 'Projets',
  'settings.backup.groupProjectUpstreams': 'Services associés aux projets',
  'settings.backup.importing': 'Import…',
  'settings.backup.confirmImport': 'Confirmer l’import',

  'settings.about.title': 'À propos et mises à jour',
  'settings.about.browserMode': 'Mode navigateur',
  'settings.about.currentVersion': 'Version actuelle',
  'settings.about.browserHint': 'Mode navigateur ; téléchargez l’app bureau depuis Releases',
  'settings.about.checking': 'Recherche de mises à jour…',
  'settings.about.upToDate': 'À jour',
  'settings.about.newVersionFound': 'Nouvelle version v{version} disponible',
  'settings.about.downloading': 'Téléchargement de v{version}…',
  'settings.about.downloadedReady': 'v{version} prêt à installer et redémarrer',
  'settings.about.inAppHint': 'Prend en charge les vérifications et mises à niveau intégrées',
  'settings.about.checkingBtn': 'Vérification…',
  'settings.about.checkUpdateBtn': 'Vérifier les mises à jour',
  'settings.about.goReleasesBtn': 'Ouvrir GitHub Releases',
  'settings.about.availableLabel': 'Mise à jour disponible',
  'settings.about.publishedAt': 'Publié le {date}',
  'settings.about.unsignedHint':
    'Mise à jour automatique indisponible sur cette version ; téléchargez depuis Releases.',
  'settings.about.downloadBtn': 'Télécharger la mise à jour',
  'settings.about.downloadFromReleasesBtn': 'Télécharger sur Releases',
  'settings.about.viewReleaseNotesBtn': 'Voir les notes de version',
  'settings.about.downloadingPackage': 'Téléchargement du paquet v{version}…',
  'settings.about.verifiedReady': 'Mise à jour v{version} téléchargée et signature vérifiée',
  'settings.about.preparingInstall': 'Préparation…',
  'settings.about.installAndRestart': 'Installer et redémarrer',
  'settings.about.downloadFailedFallback':
    'Échec du téléchargement ; vérifiez votre connexion et réessayez',
  'settings.about.redownloadBtn': 'Retélécharger',
  'settings.about.checkFailedFallback': 'Échec de la vérification des mises à jour',
  'settings.about.checkFailedTitle': 'Échec de la vérification',
  'settings.about.downloadFailedTitle': 'Échec du téléchargement',
  'settings.about.installFailedTitle': 'Échec de l’installation',
  'settings.about.openLinkFailedTitle': 'Impossible d’ouvrir le lien externe',
  'settings.about.autoCheckTitle': 'Vérifier automatiquement au démarrage',
  'settings.about.autoCheckEnabledToast': 'Vérification automatique activée',
  'settings.about.autoCheckDisabledToast': 'Vérification automatique désactivée',
  'settings.about.autoCheckFailed': 'Impossible d’enregistrer la vérification automatique',
  'settings.about.openSourceRepo': 'Dépôt open source',
  'settings.about.repoHomeBtn': 'Dépôt',
  'settings.about.installConfirmTitle': 'Installer Zevan v{version} et redémarrer',
  'settings.about.installConfirmDesc':
    'La passerelle MCP locale et tous les processus gérés seront arrêtés proprement avant la mise à jour puis l’app redémarrera.',
  'settings.about.installStoppingGateway': 'Arrêt de la passerelle…',

  'settings.save.savedRestart': 'Paramètres enregistrés (redémarrage requis)',
  'settings.save.savedRestartDesc': 'Adresse d’écoute modifiée ; veuillez redémarrer Zevan',
  'settings.save.saved': 'Paramètres de la passerelle enregistrés',
  'settings.save.failed': 'Échec de l’enregistrement des paramètres',
  'settings.save.syncSuccess': '{count} conversations actives synchronisées',
  'settings.save.syncSuccessOne': '{count} conversation active synchronisée',
  'settings.save.syncFailed': 'Échec de la synchronisation des listes d’outils',
  'settings.save.barSaved': 'Paramètres de fonctionnement enregistrés',
  'settings.save.barSyncing': 'Enregistrement des paramètres…',
  'settings.save.savingBtn': 'Enregistrement…',
  'settings.save.savedBtn': 'Enregistré',
  'settings.save.saveErrorBtn': 'Échec',

  'settings.basic.onDemandToolDiscovery': 'Chargement des outils à la demande',
  'settings.basic.onDemandToolDiscoveryTooltipAria':
    'À propos du chargement des outils à la demande',
  'settings.basic.onDemandToolDiscoveryTooltip':
    'Une fois activé, les services de plus de 8 outils se replient en une seule entrée et chargent les schémas de paramètres à la demande, tandis que les outils épinglés et les services de 8 outils ou moins restent directement accessibles. Claude Code, Codex, Antigravity, Cursor, Qoder, pi, OpenCode, Kiro CLI, Kimi et ZCode recherchent les outils nativement et reçoivent toujours tous les outils quel que soit ce réglage ; ajoutez ?tools=on-demand pour forcer le repliement.',
  'settings.resetFontOnly': 'Police par défaut',

  'settings.skills.versions.groupTitle': 'Historique des versions',
  'settings.skills.versions.retentionLabel': 'Versions max par skill',
  'settings.skills.versions.retentionTooltipAria': 'À propos de la limite par skill',
  'settings.skills.versions.retentionTooltip':
    'Les anciennes versions au-delà de cette limite sont purgées automatiquement et exclues des sauvegardes distantes.',
  'settings.skills.versions.retentionAria': 'Choisir la limite de versions par skill',
  'settings.skills.versions.retentionOption': '{count} versions',
  'settings.skills.versions.usageLabel': 'Stockage de l’historique',
  'settings.skills.versions.loading': 'Calcul de l’espace utilisé…',
  'settings.skills.versions.empty': 'Aucun historique de version',
  'settings.skills.versions.summary': '{versions} versions ({skills} skills), {size} utilisés',
  'settings.skills.versions.orphanSummary': '{size} de cache d’historique',
  'settings.skills.versions.loadFailed': 'Impossible de charger l’espace de l’historique',
  'settings.skills.versions.clearBtn': 'Vider l’historique',
  'settings.skills.versions.clearDialogTitle': 'Vider tout l’historique des versions ?',
  'settings.skills.versions.clearDialogDesc':
    'Supprime définitivement tout l’historique et le cache (irréversible). Les fichiers actuels ne sont pas affectés.',
  'settings.skills.versions.clearConfirmBtn': 'Vider l’historique',
  'settings.skills.versions.clearingBtn': 'Suppression…',
  'settings.skills.versions.clearedToast': '{versions} versions supprimées, {size} libérés',
  'settings.skills.versions.clearFailed': 'Échec de la suppression de l’historique',
};
