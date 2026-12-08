import type { UpstreamsFormMessages } from '@/locales/types';

export const frUpstreamsForm: UpstreamsFormMessages = {
  'upstreamsForm.paste.urlWithHeadersOne': '{transport} détecté · {count} en-tête',
  'upstreamsForm.paste.urlWithHeadersOther': '{transport} détecté · {count} en-têtes',
  'upstreamsForm.paste.urlSimple': 'URL {transport} détectée',
  'upstreamsForm.paste.urlWithName': '{transport} détecté · {name}',
  'upstreamsForm.paste.jsonWithName': 'Configuration MCP détectée · {name} ({transport})',
  'upstreamsForm.paste.jsonGeneric': 'Configuration JSON {transport} détectée',
  'upstreamsForm.paste.jsonMulti': '{count} services détectés ; {name} prérempli',
  'upstreamsForm.paste.cmdBase': 'STDIO détecté · {command}',
  'upstreamsForm.paste.cmdArgsOne': '{count} argument',
  'upstreamsForm.paste.cmdArgsOther': '{count} arguments',
  'upstreamsForm.paste.cmdEnvOne': '{count} variable d’env.',
  'upstreamsForm.paste.cmdEnvOther': '{count} variables d’env.',
  'upstreamsForm.paste.listSep': ', ',
  'upstreamsForm.paste.formJsonFilled': 'Configuration JSON MCP analysée et remplie',
  'upstreamsForm.paste.unrecognizedTitle': 'Contenu du presse-papiers non reconnu',
  'upstreamsForm.paste.unrecognizedDesc':
    'Prend en charge mcpServers JSON, commandes STDIO ou URL de service',

  'upstreamsForm.cmd.singleLine': 'Une ligne',
  'upstreamsForm.cmd.multiLine': 'Multiligne',
  'upstreamsForm.cmd.lockedMultilineTip':
    'Les arguments contiennent des retours à la ligne ; le mode multiligne reste verrouillé',
  'upstreamsForm.cmd.chipCmdTip': 'Commande : {command} (cliquer pour éditer sur plusieurs lignes)',
  'upstreamsForm.cmd.chipArgTip': '{arg} (cliquer pour éditer sur plusieurs lignes)',
  'upstreamsForm.cmd.removeArgAria': 'Retirer l’argument {arg}',
  'upstreamsForm.cmd.emptyStringLabel': 'chaîne vide',
  'upstreamsForm.cmd.executableLabel': 'Commande exécutable',
  'upstreamsForm.cmd.argsPerLineLabel': 'Arguments (un par ligne)',

  'upstreamsForm.kv.missingKey': 'Une entrée n’a pas de clé ; complétez-la ou supprimez la ligne',
  'upstreamsForm.kv.keyHasSpaces': 'La clé « {key} » ne peut pas contenir d’espaces',
  'upstreamsForm.kv.duplicateKey': 'Clé en double « {key} »',
  'upstreamsForm.kv.splitFilledOne': '{count} entrée {label} remplie',
  'upstreamsForm.kv.splitFilledOther': '{count} entrées {label} découpées et remplies',
  'upstreamsForm.kv.pasteInvalid':
    'Aucune entrée {label} valide dans le presse-papiers (KEY=VAL ou objet JSON)',
  'upstreamsForm.kv.pastedOne': '{count} entrée {label} remplie',
  'upstreamsForm.kv.pastedOther': '{count} entrées {label} remplies',
  'upstreamsForm.kv.maskBtn': 'Masquer',
  'upstreamsForm.kv.plaintextBtn': 'Clair',
  'upstreamsForm.kv.pasteBtn': 'Coller',
  'upstreamsForm.kv.keyInputAria': 'Clé {label} {index}',
  'upstreamsForm.kv.valueInputAria': 'Valeur {label} {index}',
  'upstreamsForm.kv.maskedValueTip':
    'Cliquez sur « Clair » ci-dessus pour afficher ou modifier les valeurs sensibles',
  'upstreamsForm.kv.deleteRowAria': 'Supprimer la ligne {index} de {label}',

  'upstreamsForm.json.placeholder':
    'Collez un JSON mcpServers ou un service nu, ou cliquez sur « Exemples ▾ » ci-dessus',
  'upstreamsForm.json.pasteHint': 'veuillez coller directement avec Ctrl+V',
  'upstreamsForm.json.multiPrompt':
    '{count} services détectés ; sélectionnez-en 1 à importer dans cette configuration :',
  'upstreamsForm.json.multiGroupAria': 'Choisir un service à importer',
  'upstreamsForm.json.fieldTip':
    'Compatible mcpServers, objet nommé ou command/url nu ; synchronisation temps réel avec le formulaire',
  'upstreamsForm.json.maskPreview': 'Aperçu masqué',
  'upstreamsForm.json.editPlaintext': 'Modifier en clair',
  'upstreamsForm.json.copiedRedacted': 'JSON masqué copié',
  'upstreamsForm.json.copiedPlain': 'Configuration JSON copiée',
  'upstreamsForm.json.examplesBtn': 'Exemples',
  'upstreamsForm.json.exampleStdio': 'Exemple STDIO',
  'upstreamsForm.json.exampleHttp': 'Exemple HTTP',
  'upstreamsForm.json.maskedErrorBanner':
    'La configuration comporte des erreurs ; cliquez sur « Modifier en clair » pour corriger.',
  'upstreamsForm.json.maskedReadonlyNote':
    'Identifiants masqués (lecture seule) ; cliquez sur « Modifier en clair » pour éditer',
  'upstreamsForm.json.recognizedService': 'Détecté en tant que service {transport}',
  'upstreamsForm.json.editKeyIgnored':
    'En mode édition, le nom principal reste « {name} » ; clé JSON « {rawName} » ignorée',
  'upstreamsForm.json.redactPreviewFailed': 'Échec de l’aperçu masqué',
  'upstreamsForm.json.redactPreviewLoading': 'Génération de l’aperçu masqué…',
  'upstreamsForm.json.slugRequired': 'Veuillez saisir un nom de service',
  'upstreamsForm.json.slugLength': 'Le nom du service doit contenir entre 1 et 16 caractères',
  'upstreamsForm.json.slugEdgeHyphen':
    'Le nom du service ne peut pas commencer ni finir par un tiret',
  'upstreamsForm.json.slugChars': 'Le nom du service n’accepte que minuscules, chiffres et tirets',
  'upstreamsForm.json.slugReserved': 'Le nom réservé zevan ne peut pas être utilisé',
  'upstreamsForm.json.iconMustBeString': 'Le champ « icon » doit être une chaîne',
  'upstreamsForm.json.iconLength': 'Le champ « icon » doit contenir entre 1 et 32 caractères',
  'upstreamsForm.json.iconEdgeHyphen':
    'Le champ « icon » ne peut pas commencer ni finir par un tiret',
  'upstreamsForm.json.iconChars': 'Le champ « icon » n’accepte que minuscules, chiffres et tirets',
  'upstreamsForm.json.fieldMustBeObject': 'Le champ « {field} » doit être un objet JSON',
  'upstreamsForm.json.fieldEntryMustBeString':
    'La valeur de « {field}.{key} » doit être une chaîne',
  'upstreamsForm.json.fieldMustBeStringArray':
    'Le champ « {field} » doit être un tableau de chaînes',
  'upstreamsForm.json.fieldItemMustBeString': 'Le champ « {field}[{index}] » doit être une chaîne',
  'upstreamsForm.json.fieldMustBeString': 'Le champ « {field} » doit être une chaîne',
  'upstreamsForm.json.fieldMustBeBoolean': 'Le champ « {field} » doit être un booléen',
  'upstreamsForm.json.fieldMustBePositive':
    'Le champ « {field} » doit être un nombre supérieur à 0',
  'upstreamsForm.json.fieldMustBeNonNegative':
    'Le champ « {field} » doit être un nombre positif ou nul',
  'upstreamsForm.json.fieldEnumMustBeString': 'Le champ « {field} » doit être une chaîne ({hint})',
  'upstreamsForm.json.fieldEnumInvalid': 'Valeur « {value} » invalide pour « {field} » ({hint})',
  'upstreamsForm.json.unsupportedTransport':
    'Transport « {type} » non pris en charge ; seuls stdio, http et sse sont acceptés',
  'upstreamsForm.json.bothCommandAndUrl':
    'Impossible de combiner command et url ; choisissez un seul transport',
  'upstreamsForm.json.missingEndpoint':
    'Champ obligatoire manquant : command pour STDIO, url pour HTTP/SSE',
  'upstreamsForm.json.invalidShare':
    'Valeur « {value} » invalide pour « share » ; attendu session, project ou global',
  'upstreamsForm.json.timeoutMustBePositive': 'Le délai doit être un nombre supérieur à 0',
  'upstreamsForm.json.toolsMustBeObject':
    'Le champ « tools » doit être un objet contenant allow / deny',
  'upstreamsForm.json.agentsMustBeObject':
    'Le champ « agents » doit être un objet contenant le tableau only',
  'upstreamsForm.json.sleepPolicyHint': 'on_demand, always_on ou manual',
  'upstreamsForm.json.managedRuntimeHint': 'binary, python, node ou docker',
  'upstreamsForm.json.dockerModeHint': 'managed, attach ou compose',
  'upstreamsForm.json.stdioNeedsCommand': 'Un service STDIO requiert un champ « command » non vide',
  'upstreamsForm.json.remoteNeedsUrl': 'Un service {transport} requiert un champ « url » non vide',
  'upstreamsForm.json.urlSchemeError':
    'L’« url » du service doit commencer par http:// ou https://',
  'upstreamsForm.json.invalidFormat': 'Format invalide',
  'upstreamsForm.json.rootMustBeObject': 'La racine doit être un objet JSON',
  'upstreamsForm.json.wrapperMustBeObject': 'Le champ « {wrapper} » doit être un objet JSON',
  'upstreamsForm.json.wrapperEmpty': '« {wrapper} » ne contient aucune configuration de service',
  'upstreamsForm.json.entryMustBeObject':
    'La configuration du service « {key} » doit être un objet JSON',
  'upstreamsForm.json.emptyObject':
    'Objet JSON vide ; renseignez command (STDIO) ou url (HTTP/SSE)',
  'upstreamsForm.json.missingEndpointAlt':
    'Champ obligatoire manquant : command pour STDIO, url pour HTTP/SSE',

  'upstreamsForm.fields.sleep5m': '5 min',
  'upstreamsForm.fields.sleep10mDefault': '10 min (Défaut)',
  'upstreamsForm.fields.sleep30m': '30 min',
  'upstreamsForm.fields.sleepCustom': 'Personnalisé…',
  'upstreamsForm.fields.sleepManual': 'Démarrage/arrêt manuel',
  'upstreamsForm.fields.runtimeBinary': 'Binaire local',
  'upstreamsForm.fields.idleMinutesError':
    'Le délai de veille doit être un entier entre 1 et 1440 (vide = 10 min par défaut)',
  'upstreamsForm.fields.urlRequired': 'Veuillez saisir l’URL du service',
  'upstreamsForm.fields.urlSchemeError':
    'L’URL doit commencer par http://, https:// ou un modèle de variable d’environnement',
  'upstreamsForm.fields.tooltipAria': 'À propos de {label}',
  'upstreamsForm.fields.transportLabel': 'Protocole',
  'upstreamsForm.fields.transportTip':
    'STDIO : processus CLI local ; Streamable HTTP : HTTP local ou distant ; SSE : flux hérité',
  'upstreamsForm.fields.customIdleMinutesAria': 'Délai de veille personnalisé en minutes',
  'upstreamsForm.fields.minuteCompact': 'min',
  'upstreamsForm.fields.minuteFull': 'min',

  'upstreamsForm.model.summaryTimeout': 'Délai {sec}s',
  'upstreamsForm.model.summaryShareAuto': 'Partage auto',
  'upstreamsForm.model.summaryCustomCwd': 'Répertoire personnalisé',
  'upstreamsForm.model.summaryToolFilter': 'Filtre d’outils',
  'upstreamsForm.model.summaryStartTimeout': 'Démarrage {sec}s',
  'upstreamsForm.model.summaryAutoRestart': 'Redémarrage auto',
  'upstreamsForm.model.summaryNoAutoRestart': 'Sans redémarrage auto',
  'upstreamsForm.model.summaryReadyProbe': 'Sonde de disponibilité',
  'upstreamsForm.model.summaryHasDesc': 'Avec notes',
  'upstreamsForm.model.errManagedCommand': 'Veuillez saisir la commande de démarrage gérée',
  'upstreamsForm.model.errDockerContainer': 'Veuillez saisir le nom ou l’ID du conteneur',
  'upstreamsForm.model.errComposeFiles': 'Indiquez au moins un chemin de fichier Compose',
  'upstreamsForm.model.errDockerImage': 'Veuillez saisir le nom de l’image Docker',
  'upstreamsForm.model.errCommand': 'Veuillez saisir la commande de démarrage',
  'upstreamsForm.model.errReadyUrl':
    'L’URL de disponibilité doit commencer par http://, https:// ou un modèle de variable',
  'upstreamsForm.model.errSelectOneMulti':
    'Ce panneau configure un seul service MCP ; sélectionnez-en 1 ci-dessus',
  'upstreamsForm.model.errJsonEmpty': 'Veuillez saisir ou coller une configuration JSON MCP',

  'upstreamsForm.form.displayAlias': 'Nom affiché',
  'upstreamsForm.form.displayAliasTip':
    'Libellé convivial pour l’interface ; ne modifie pas le préfixe des outils',
  'upstreamsForm.form.collapseAliasAria': 'Masquer le nom affiché',
  'upstreamsForm.form.displayAliasPlaceholder': 'Facultatif, ex. Recherche de docs',
  'upstreamsForm.form.commandLabel': 'Commande de démarrage',
  'upstreamsForm.form.commandTip':
    'Découpe automatiquement une commande ou un JSON mcpServers collé ; préserve les guillemets',
  'upstreamsForm.form.envLabel': 'Variables d’environnement',
  'upstreamsForm.form.envTip': `Prend en charge .env (KEY=VAL) multiligne ou JSON ; les références \${env:VAR} restent en clair`,
  'upstreamsForm.form.addEnvBtn': 'Ajouter une variable',
  'upstreamsForm.form.idleSleepLabel': 'Veille automatique',
  'upstreamsForm.form.stdioIdleTip':
    'STDIO est géré localement par Zevan : arrête les processus inactifs et réveille à l’appel',
  'upstreamsForm.form.managedByZevanBadge': 'Géré localement par Zevan',
  'upstreamsForm.form.urlLabel': 'URL du service',
  'upstreamsForm.form.urlTip': 'Collez un JSON mcpServers standard pour remplir automatiquement',
  'upstreamsForm.form.headersTip': `Prend en charge Key: Value multiligne ou JSON ; les références \${env:VAR} restent en clair`,
  'upstreamsForm.form.addHeaderBtn': 'Ajouter un en-tête',
  'upstreamsForm.form.visibilityLabel': 'Visibilité client',
  'upstreamsForm.form.visibilityTip':
    'Isole outils et appels par identité client (Client du jeton > Nom du jeton > clientInfo)',
  'upstreamsForm.form.advancedTitle': 'Paramètres avancés',
  'upstreamsForm.form.shareScopeLabel': 'Portée de partage',
  'upstreamsForm.form.shareScopeTip': 'Auto / Par session / Par projet / Partagé globalement',
  'upstreamsForm.form.timeoutSecLabel': 'Délai (sec)',
  'upstreamsForm.form.timeoutSecTip': 'Attente maximale pour le démarrage ou le handshake MCP',
  'upstreamsForm.form.cwdLabel': 'Répertoire de travail',
  'upstreamsForm.form.cwdStdioTip': `Répertoire du processus ; prend en charge \${projectRoot} et \${project}`,
  'upstreamsForm.form.cwdManagedTip': `Prend en charge \${projectRoot} et \${serviceDataDir}`,
  'upstreamsForm.form.descLabel': 'Notes d’usage',
  'upstreamsForm.form.descTip':
    'Résumé bref des capacités ; affiché en priorité lors du routage projet automatique',
  'upstreamsForm.form.descPlaceholder': 'Facultatif : résumé en une ligne',
  'upstreamsForm.form.allowListLabel': 'Liste d’autorisation',
  'upstreamsForm.form.allowListTip': 'Prend en charge les jokers * ; vide autorise tout',
  'upstreamsForm.form.allowListPlaceholder': 'Vide pour tout autoriser',
  'upstreamsForm.form.denyListLabel': 'Liste d’exclusion',
  'upstreamsForm.form.denyListTip': 'Prend en charge * ; prioritaire sur la liste d’autorisation',
  'upstreamsForm.form.managedParamsTitle': 'Paramètres d’exécution gérée',
  'upstreamsForm.form.copiedVarToast': 'Variable {var} copiée',
  'upstreamsForm.form.copyDataDirTip':
    'Cliquer pour copier la variable du répertoire de données du service',
  'upstreamsForm.form.dockerNetworkLabel': 'Mode réseau conteneur',
  'upstreamsForm.form.dockerNetworkTip':
    'Correspond à Docker HostConfig.NetworkMode ; vide utilise le réseau par défaut',
  'upstreamsForm.form.dockerNetworkPlaceholder': 'Facultatif, ex. bridge / host / my-net',
  'upstreamsForm.form.dockerCmdLabel': 'Arguments de démarrage (Cmd)',
  'upstreamsForm.form.dockerCmdTip':
    'Un argument par ligne ; remplace le Cmd par défaut après le nom d’image',
  'upstreamsForm.form.composeServicesLabel': 'Services Compose',
  'upstreamsForm.form.composeServicesTip':
    'Vide contrôle toute la pile ; indiquez des noms pour cibler certains services',
  'upstreamsForm.form.composeServicesPlaceholder':
    'Facultatif, séparés par espaces/virgules ; vide = tous',
  'upstreamsForm.form.readyUrlLabel': 'URL de disponibilité',
  'upstreamsForm.form.readyUrlTip':
    'Utilise l’URL du service par défaut ; renseignez un endpoint de santé dédié si disponible',
  'upstreamsForm.form.readyUrlPlaceholder': 'Facultatif, ex. http://127.0.0.1:8080/health',
  'upstreamsForm.form.startTimeoutLabel': 'Délai démarrage (sec)',
  'upstreamsForm.form.startTimeoutTip': 'Plage 1–600, défaut 30',
  'upstreamsForm.form.stopGraceLabel': 'Grâce arrêt (sec)',
  'upstreamsForm.form.stopGraceTip': 'Plage 1–120, défaut 5',
  'upstreamsForm.form.autoRestartAria': 'Basculer le redémarrage automatique',
  'upstreamsForm.form.autoRestartLabel': 'Redémarrage auto sur erreur',
  'upstreamsForm.form.maxRestartsPrefix': 'Max',
  'upstreamsForm.form.maxRestartsSuffix': 'fois',
  'upstreamsForm.form.enableServiceLabel': 'Activer ce service',
  'upstreamsForm.form.enableServiceTip':
    'La désactivation arrête et masque tous les outils tout en conservant la configuration',

  'upstreamsForm.managed.dockerModeManaged': 'Image gérée',
  'upstreamsForm.managed.dockerModeAttach': 'Conteneur existant',
  'upstreamsForm.managed.dockerModeCompose': 'Pile Compose',
  'upstreamsForm.managed.toggleLabel': 'Processus / Conteneur géré par Zevan',
  'upstreamsForm.managed.toggleTip':
    'Lance et supervise automatiquement un processus ou conteneur local ; laissez désactivé pour un service distant',
  'upstreamsForm.managed.toggleAria': 'Processus ou conteneur géré par Zevan',
  'upstreamsForm.managed.runtimeLabel': 'Environnement',
  'upstreamsForm.managed.idleTip':
    'Arrête le processus inactif ; Toujours actif démarre avec la passerelle',
  'upstreamsForm.managed.commandTip':
    'Saisissez ou collez une commande complète pour découper les arguments',
  'upstreamsForm.managed.dockerAccessLabel': 'Mode conteneur',
  'upstreamsForm.managed.dockerAccessTip':
    'Image gérée : crée un conteneur ; Conteneur existant : start/stop uniquement ; Pile Compose : up -d / stop multi-conteneurs (volumes conservés).',
  'upstreamsForm.managed.dockerAccessAria': 'Mode conteneur Docker',
  'upstreamsForm.managed.dockerImageLabel': 'Image Docker',
  'upstreamsForm.managed.dockerContainerNameLabel': 'Nom du conteneur',
  'upstreamsForm.managed.dockerContainerNameTip':
    'Vide génère un nom fixe d’après le nom du service',
  'upstreamsForm.managed.dockerContainerNamePlaceholder': 'Facultatif ; auto si vide',
  'upstreamsForm.managed.dockerPortsLabel': 'Mappage de ports',
  'upstreamsForm.managed.dockerPortsTip': 'Un par ligne ; liaison sur 127.0.0.1 recommandée',
  'upstreamsForm.managed.dockerVolumesLabel': 'Montage de volumes',
  'upstreamsForm.managed.dockerVolumesTip': `Prend en charge \${serviceDataDir}:/data et \${projectRoot}:/workspace`,
  'upstreamsForm.managed.attachContainerLabel': 'Nom ou ID du conteneur existant',
  'upstreamsForm.managed.composeFilesLabel': 'Fichiers Compose',
  'upstreamsForm.managed.composeFilesTip':
    'Un chemin compose.yml par ligne ; les fichiers s’appliquent dans l’ordre',
  'upstreamsForm.managed.pickFilesBtn': 'Parcourir',
  'upstreamsForm.managed.composeProjectLabel': 'Nom du projet',
  'upstreamsForm.managed.composeProjectTip':
    'Correspond à docker compose -p ; utilise le nom du fichier ou du dossier si vide',
  'upstreamsForm.managed.composeProjectPlaceholder': 'Détection auto',
  'upstreamsForm.managed.composeEnvFileLabel': 'Fichier env (.env)',
  'upstreamsForm.managed.composeEnvFileTip':
    'Correspond à --env-file ; utilise le .env voisin par défaut',
  'upstreamsForm.managed.composeEnvFilePlaceholder': 'Facultatif ; .env par défaut',
  'upstreamsForm.managed.attachEnvNote':
    'Un conteneur existant n’exécute que start / stop ; ses variables sont gérées par le conteneur',
  'upstreamsForm.managed.composeEnvNote':
    'La veille exécute compose stop sans supprimer conteneurs ni volumes ; variables gérées par Compose et .env',
  'upstreamsForm.managed.envLabel': 'Variables d’env. gérées',
  'upstreamsForm.managed.envTip': `Injectées dans le processus ou conteneur géré ; prend en charge .env/JSON, \${serviceDataDir} et \${env:VAR}`,
  'upstreamsForm.managed.preflightHeader': 'Vérification préalable & aperçu de commande',
  'upstreamsForm.managed.preflightChecking': 'Vérification…',
  'upstreamsForm.managed.preflightBtn': 'Vérifier',
  'upstreamsForm.managed.preflightOk': 'Environnement et paramètres de lancement prêts',
  'upstreamsForm.managed.preflightFailedDefault': 'Échec de la vérification préalable',
  'upstreamsForm.managed.portBusy': 'Port {port} occupé',
  'upstreamsForm.managed.portFree': 'Port {port} libre',
  'upstreamsForm.managed.launchCommandLabel': 'Commande de lancement',
  'upstreamsForm.managed.copiedCommandToast': 'Commande de lancement copiée',
  'upstreamsForm.managed.sleepBehavior': 'Action de veille : {command}',
  'upstreamsForm.managed.dataDir': 'Répertoire de données : {dir}',

  'upstreamsForm.sheet.editAria': 'Modifier le service {name}',
  'upstreamsForm.sheet.configModeAria': 'Mode de configuration MCP',
  'upstreamsForm.sheet.tabForm': 'Formulaire',
  'upstreamsForm.sheet.tabJson': 'JSON',
  'upstreamsForm.sheet.smartPaste': 'Collage malin',
  'upstreamsForm.sheet.scopeLabel': 'Portée',
  'upstreamsForm.sheet.scopeTip':
    'Global est toujours visible ; un service projet est monté par dossier via /gateway ou URL dédiée',
  'upstreamsForm.sheet.serviceNameLabel': 'Nom du service',
  'upstreamsForm.sheet.serviceNameTipJson':
    'Préfixe d’outil (nom__outil), 1–16 minuscules, chiffres ou tirets ; vide reprend le nom JSON',
  'upstreamsForm.sheet.serviceNameTipForm':
    'Préfixe d’outil (nom__outil), 1–16 minuscules, chiffres ou tirets',
  'upstreamsForm.sheet.deleteServiceBtn': 'Supprimer',
  'upstreamsForm.sheet.saveFailedBtn': 'Échec',
  'upstreamsForm.sheet.dirtyDotTip': 'Modifications non enregistrées',
  'upstreamsForm.sheet.saveConfigBtn': 'Enregistrer',
  'upstreamsForm.sheet.discardTitle': 'Abandonner les modifications ?',
  'upstreamsForm.sheet.discardDesc': 'La fermeture annulera vos modifications en cours.',
  'upstreamsForm.sheet.keepEditingBtn': 'Continuer',
  'upstreamsForm.sheet.discardConfirmBtn': 'Abandonner',
  'upstreamsForm.sheet.deleteTitle': 'Supprimer {name}',
  'upstreamsForm.sheet.deleteDesc':
    'Les instances actives seront arrêtées et l’ancienne configuration sera sauvegardée.',
  'upstreamsForm.sheet.deleteConfirmBtn': 'Supprimer',
  'upstreamsForm.sheet.deletingBtn': 'Suppression…',

  'upstreamsForm.actions.preflightPassedToast': 'Vérification préalable réussie',
  'upstreamsForm.actions.preflightFailedToast': 'Vérification préalable échouée',
  'upstreamsForm.actions.preflightCheckHint': 'Vérifiez la commande de démarrage et le port',
  'upstreamsForm.actions.preflightReqFailed': 'Échec de la requête de vérification',
  'upstreamsForm.actions.handshakePassed': 'Handshake réussi ({duration})',
  'upstreamsForm.actions.detectedToolsOne': '{count} outil détecté',
  'upstreamsForm.actions.detectedToolsOther': '{count} outils détectés',
  'upstreamsForm.actions.testFailed': 'Échec du test de connexion',
  'upstreamsForm.actions.testReqError': 'Erreur du test de connexion',
  'upstreamsForm.actions.savedProbing':
    'Enregistré ; découverte du catalogue d’outils en arrière-plan…',
  'upstreamsForm.actions.savedToast': 'Configuration enregistrée',
  'upstreamsForm.actions.saveFailedToast': 'Échec de l’enregistrement',
  'upstreamsForm.actions.deletedToast': 'Service {name} supprimé',
  'upstreamsForm.actions.deleteFailedToast': 'Échec de la suppression',
};
