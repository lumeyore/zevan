<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Le hub local de capacités pour les clients IA**

<p>
  <a href="https://github.com/lumeyore/zevan/releases"><img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#clients-et-plateformes"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#fonctionnement"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · **Français** · [Español](./README.es.md)

Zevan est une application de bureau qui centralise la gestion des services MCP et des skills utilisés par Claude Code, Cursor, Codex et d’autres clients. Chaque service est configuré une seule fois, chaque skill est conservé en un seul exemplaire, et tous peuvent être affectés par projet. Les processus locaux et les conteneurs Docker démarrent à la demande et sont libérés après inactivité.

<p><img src="./images/en/overview-light.png" alt="Vue d’ensemble de Zevan affichant le routage en temps réel entre clients, passerelle et services MCP" width="880" /></p>

</div>

## Pourquoi Zevan

| Avant | Avec Zevan |
| --- | --- |
| Chaque client dispose de sa propre configuration MCP, avec son chemin et son format ; modifier un service oblige à éditer plusieurs fichiers | Une seule configuration à maintenir, tous les clients pointent vers le même point d’entrée |
| Un même skill est copié dans plusieurs dossiers ; modifier une copie laisse les autres obsolètes | Une seule source dans la bibliothèque, installée par lien symbolique dans chaque client : toute modification est synchronisée |
| Les outils de base de données du projet A apparaissent aussi dans les sessions du projet B | Les services sont associés à des projets et l’IA charge les outils du projet courant |
| Les services locaux et conteneurs consomment de la mémoire même sans aucun appel | Zevan gère leur cycle de vie : démarrage à la demande, libération après inactivité |

## Démarrage rapide

1. Téléchargez et lancez l’installeur depuis [GitHub Releases](https://github.com/lumeyore/zevan/releases). La passerelle écoute par défaut sur `http://127.0.0.1:18765/gateway`.
2. Analysez les configurations MCP et skills déjà présents sur la machine, puis sélectionnez les éléments à importer.
3. Ouvrez « Clients », générez un jeton d’entrée pour votre client et cliquez sur « Connexion 1 clic ». Vous pouvez prévisualiser le diff avant écriture ; la configuration d’origine est sauvegardée dans `~/.zevan/backups/client-configs/`.

> [!NOTE]
> Lors de l’import individuel d’un skill local, le dossier d’origine est remplacé par un lien symbolique vers la bibliothèque de skills. En import groupé, cette option est décochée par défaut.

La configuration manuelle reste possible. La plupart des clients acceptent le format ci-dessous ; l’extrait exact pour chaque client se copie depuis « Clients → Voir l’extrait de config » :

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": { "Authorization": "Bearer <votre jeton d'entrée>" }
    }
  }
}
```

### Ligne de commande

L’installeur fournit la commande `zevan`, ajoutable au `PATH` depuis « Paramètres → CLI et IA ». Elle communique avec l’instance Zevan active et produit du JSON avec `--json` pour les scripts et appels par IA.

```bash
# Enregistrer un projet puis ajouter un service réservé à ce projet ; --test vérifie la connexion et annule l’ajout en cas d’échec
zevan project add my-app --root /path/to/my-app
zevan mcp add context7 --url https://mcp.context7.com/mcp --scope project:my-app --test

# Rendre le service disponible pour tous les projets, puis lister les services
zevan mcp scope context7 global
zevan mcp list
```

Consultez `zevan guide` pour la liste complète des commandes. Pour laisser l’IA gérer directement vos services et skills, installez le skill intégré `zevan-cli` dans votre client.

## Fonctionnement

Les clients se connectent uniquement à Zevan, qui relaie chaque appel vers le service MCP cible. Un service peut être global ou associé à un ou plusieurs projets ; sans aucune association, il passe en « Non lié » et n’est exposé à aucun client.

**Routage par projet**. Les outils visibles par l’IA dépendent du point d’entrée utilisé par le client :

| Point d’entrée | Outils disponibles | Cas d’usage |
| --- | --- | --- |
| `/gateway` | Uniquement les services globaux au départ. Lorsque l’IA appelle `zevan__use_project` selon le répertoire de travail, les services du projet s’y ajoutent | Usage quotidien : une seule configuration pour tous les projets |
| `/gateway?project=<id>` | Uniquement les services de ce projet, sans les services globaux | Projets nécessitant une isolation stricte |

Le point d’entrée par défaut réduit les outils superflus, mais ne constitue pas un contrôle d’accès : l’IA peut charger n’importe quel projet enregistré.

**Cycle de vie des processus**. Les services `stdio` démarrent à la demande et toute leur arborescence de processus est libérée après inactivité. Les services HTTP/SSE locaux peuvent aussi être gérés par Zevan — exécutables natifs, Python, Node.js, images Docker, conteneurs existants et Docker Compose — avec le même réveil à la demande et mise en veille après inactivité. Le délai d’inactivité par défaut est de 10 minutes.

**Chargement à la demande**. Quand un service expose trop d’outils, cette option replie les services de plus de 8 outils en un seul outil proxy que l’IA déplie au besoin, tout en permettant d’épingler les outils fréquents. Cette option est désactivée par défaut.

## Fonctionnalités principales

### Gestion des services MCP

Chaque outil peut être activé, désactivé, renommé ou doté d’une description personnalisée indépendamment, et la visibilité d’un service peut être restreinte à certains clients. Les outils se testent directement depuis l’interface, avec consultation du flux `stderr` du service en cas d’erreur.

<p align="center"><img src="./images/en/services-tools.png" alt="Liste des services MCP regroupés par Global, Projet et Non lié, avec nombre d’outils, estimation de contexte et mémoire utilisée" width="860" /></p>

### Bibliothèque de skills

Analyse les dossiers de skills des différents clients, repère les homonymes et distingue s’il s’agit du même dossier, d’un contenu identique ou d’un contenu différent. En cas de divergence, vous pouvez comparer les versions avant d’importer celle de votre choix.

Les skills peuvent être installés dans le répertoire partagé `~/.agents/skills`, dans un client donné ou dans un projet précis. Lors d’une installation dans un projet, Zevan met automatiquement à jour `.git/info/exclude` sans toucher aux skills déjà suivis par Git dans le dépôt. Toute édition ou mise à jour dans Zevan conserve l’historique des versions pour comparer et revenir en arrière.

<p align="center"><img src="./images/en/skills-library.png" alt="Vue en cartes de la bibliothèque de skills affichant groupes, étiquettes et état d’installation par client" width="860" /></p>

### Marché en ligne

9 sources intégrées, avec possibilité d’ajouter vos propres sources :

- **Skills** : ModelScope, SkillHub, ClawHub, CocoLoop, Skill0, Vercel, Cloudflare
- **Services MCP** : MCP Registry, ModelScope

Vous pouvez prévisualiser les fichiers d’un skill avant import. Pour les services MCP, le mode de transport et les paramètres de lancement sont préremplis et les champs obligatoires manquants sont signalés.

### Statistiques, journaux et sauvegardes

La Vue d’ensemble comptabilise les appels sur 24 heures, 7 jours et 30 jours, affiche les services, outils et clients les plus sollicités et estime l’empreinte de contexte de chaque service. Chaque appel est journalisé : vous pouvez filtrer les entrées, inspecter les paramètres et résultats masqués ou rejouer l’appel sur place.

Configurations et skills peuvent être sauvegardés vers WebDAV, un stockage compatible S3 ou un dépôt GitHub privé, avec chiffrement local et synchronisation automatique.

<p align="center"><img src="./images/en/overview-stats.png" alt="Page de statistiques affichant le volume d’appels, le top 5 et la répartition du contexte MCP" width="860" /></p>

## Clients et plateformes

Les 16 clients suivants prennent en charge la connexion 1 clic ainsi que l’analyse et l’import des configurations utilisateur et projet :

Claude Code · Codex · Cursor · Antigravity · VS Code · Windsurf · Trae / Trae CN · Gemini CLI · OpenCode · ZCode · Qoder · WorkBuddy · CodeBuddy · Kiro CLI · Kimi Code · Pi

DeepSeek Harness, Cline et Zed fournissent un extrait de configuration à coller manuellement ; DeepSeek Harness prend en outre en charge l’analyse et l’import des configurations projet.

| Plateforme | Architecture | Paquet | Dépendances |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | `-setup.exe`, `-portable.exe` | Runtime WebView2 |
| macOS | Apple Silicon / Intel | `.dmg` | Aucune |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` | WebKitGTK et bibliothèques de zone de notification |

<details>
<summary><b>Paramètres de la passerelle et compatibilité</b></summary>

- **Protocole** : la passerelle est compatible avec MCP `2025-03-26` et `2026-07-28`, et connecte les services `stdio`, Streamable HTTP et HTTP+SSE historique.
- **Chargement à la demande** : ajoutez `?tools=on-demand` au point d’entrée pour forcer le repli, ou `?tools=all` pour tout déplier. Claude Code, Codex, Antigravity, Cursor, Qoder, Pi, OpenCode, Kiro CLI, Kimi Code et ZCode disposent de leur propre recherche d’outils et reçoivent toujours tous les outils, sauf si `?tools=on-demand` est explicitement passé.
- **Modifications en cours de session** : lorsque « Protection du cache de préfixe » est activée, les changements de liste d’outils prennent effet dans les nouvelles sessions ou via un clic manuel sur « Synchroniser ».
- **Répertoire de données** : `~/.zevan/` par défaut, modifiable via `ZEVAN_HOME`. Les mises à niveau migrent les données automatiquement ; une ancienne version ouvre les données plus récentes en lecture seule.
- **Interfaces stables** : paramètres de `/gateway`, méta-outils, champs de `config.json` et `global.json`, et arguments de la CLI `zevan`. `/api/v1/*` est réservé à l’interface intégrée et peut évoluer.

</details>

<details>
<summary><b>Sécurité et confidentialité</b></summary>

- **Réseau** : la passerelle écoute uniquement sur `127.0.0.1` et vérifie les en-têtes `Host` et `Origin` de chaque requête. La navigation sur le marché, les sauvegardes distantes et les appels vers des services MCP distants contactent les adresses externes correspondantes.
- **Jetons** : un jeton d’entrée n’accède qu’à `/gateway`. L’API d’administration utilise un jeton distinct transmis uniquement par en-tête HTTP, jamais présent dans les URL ni dans les journaux.
- **Isolation de projet** : `/gateway?project=<id>` rejette tout identifiant de projet non enregistré. Chaque service peut aussi restreindre les clients autorisés.
- **Masquage** : les journaux d’appels, journaux d’exécution et archives exportées par défaut masquent automatiquement les identifiants.
- **Chiffrement des sauvegardes** : `Argon2id + AES-256-GCM` en option, chiffré localement avant l’envoi.
- **Désinstallation** : restaurez d’abord les configurations clients depuis « Instantanés », vérifiez les liens symboliques vers la bibliothèque de skills et les fichiers à conserver, puis supprimez `~/.zevan/`.

</details>

## Développement

Zevan est développé avec Rust et Tauri 2. La compilation depuis les sources nécessite Rust `1.98.1`, Node.js 22+ et pnpm 12 :

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop

# Lancer uniquement la passerelle, sans l’interface de bureau
cargo run -p zevan-core --bin zevan-gateway -- --data-dir <répertoire>
```

Avant de soumettre du code, consultez [CONTRIBUTING.md](./CONTRIBUTING.md). Signalez bugs et suggestions sur [GitHub Issues](https://github.com/lumeyore/zevan/issues) en retirant jetons et chemins locaux avant de joindre des journaux ou configurations. Pour toute faille de sécurité, suivez la procédure confidentielle de [SECURITY.md](../SECURITY.md). L’historique des versions figure dans [CHANGELOG.md](../CHANGELOG.md).

## Licence

[MIT](../LICENSE). Les licences des composants tiers figurent dans [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
