<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Passerelle MCP locale pour environnements multi-clients IA.**

Centralisez la gestion des services MCP pour Claude Code, Cursor, Codex et d’autres clients, avec isolation par projet, chargement des outils à la demande et mise en veille automatique des processus.

<p>
  <img src="https://img.shields.io/badge/version-v0.2.3-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#sécurité-et-compatibilité"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#sécurité-et-compatibilité"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · **Français** · [Español](./README.es.md)

<a href="#démarrage-rapide">Démarrage rapide</a> · <a href="#fonctionnalités-clés">Fonctionnalités clés</a> · <a href="#aperçu">Aperçu</a> · <a href="#clients-pris-en-charge">Clients pris en charge</a> · <a href="#sécurité-et-compatibilité">Sécurité et compatibilité</a>

<img src="./images/en/overview-light.png" width="880" alt="Vue d’ensemble · Routage en direct et état des services gérés" />

</div>

---

## Quel problème résout Zevan ?

Lorsque plusieurs clients IA tels que Claude Code, Cursor et Codex sont utilisés conjointement, la gestion des configurations MCP se heurte généralement à trois problèmes :

- **Configurations dispersées** : chaque client utilise un chemin de fichier, un format et une structure différents ; tout ajout ou ajustement d’un service amont doit être reporté manuellement dans chaque fichier.
- **Interférence de services hors projet** : la plupart des clients chargent par défaut la même liste MCP utilisateur dans toutes les sessions, exposant des bases de données, documents ou outils internes dédiés à un seul projet dans des espaces de travail sans rapport.
- **Inflation d’outils et processus résidents** : lorsque le nombre de services amont augmente, les définitions complètes de dizaines d’outils sont chargées dans le contexte à chaque tour de conversation, tandis que les sous-processus locaux `stdio` et conteneurs Docker restent résidents en mémoire même sans appel.

Zevan intercale une passerelle MCP locale entre les clients et les services amont, en séparant la connexion des clients, la configuration des services et le cycle de vie des processus.

## Aperçu de l’architecture

Le cœur de Zevan est écrit en Rust et l’application de bureau repose sur Tauri 2. Par défaut, la passerelle expose un point d’entrée MCP HTTP unifié sur la boucle locale `http://127.0.0.1:18765/gateway`. Chaque client IA ne conserve qu’une seule entrée pointant vers Zevan, tandis que l’ensemble des services MCP amont est administré de manière centralisée depuis la console de bureau et prend effet immédiatement à l’enregistrement.

![Architecture de Zevan](./images/en/architecture.png)

## Démarrage rapide

### 1. Installer et lancer

Téléchargez le paquet correspondant à votre plateforme depuis [GitHub Releases](https://github.com/lumeyore/zevan/releases) et lancez-le : installeur NSIS et version portable autonome pour Windows x64 / ARM64, `.dmg` Apple Silicon / Intel pour macOS, et `.deb`, `.rpm` ainsi qu’`.AppImage` autonome pour Linux x64 / ARM64. Au démarrage, la passerelle écoute par défaut sur `http://127.0.0.1:18765/gateway`.

### 2. Analyser et importer les configurations existantes

Ouvrez « Importer config » et cliquez sur « Lancer l’analyse ». Zevan identifie en lecture seule les configurations utilisateur et projet des clients locaux pris en charge sans modifier aucun fichier source. Les services définis en double sur plusieurs clients sont automatiquement fusionnés avec mise en évidence des champs divergents ; il suffit ensuite de cocher les éléments souhaités pour les importer. Les clients sans MCP externe configuré ou connectés uniquement à Zevan sont regroupés dans la barre de filtre sous « N autres clients sans élément à importer », avec infobulle listant chaque client pour vérifier la couverture de l’analyse.

### 3. Générer un jeton et connecter les clients

Ouvrez « Accès clients », générez un jeton d’entrée dédié pour le client cible, puis cliquez sur « Connexion 1 clic ». Avant toute écriture, Zevan affiche le diff complet, fusionne l’entrée `zevan` dans le format natif du client et sauvegarde automatiquement la configuration d’origine dans `~/.zevan/backups/client-configs/`. En cas de besoin, vous pouvez comparer les versions et restaurer en un clic depuis « Instantanés ».

Pour une configuration manuelle, copiez l’extrait prêt à l’emploi dans « Accès clients → Voir l’extrait de config ». Les différences de structure propres à chaque client sont adaptées automatiquement par Zevan ; voici un exemple JSON standard :

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": {
        "Authorization": "Bearer <votre-jeton-dentree>"
      }
    }
  }
}
```

### Compiler depuis les sources et mode CLI

La compilation depuis les sources requiert Rust `1.98.1`, Node.js 22+ et pnpm 12. Avant de lancer l’application de bureau ou l’interface intégrée `/ui/`, compilez d’abord les ressources statiques du frontend :

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

Pour exécuter la passerelle en ligne de commande sans interface graphique, lancez `cargo run -p zevan-core --bin zevan`. Un répertoire de données distinct peut être spécifié via `--data-dir <répertoire>` ou la variable d’environnement `ZEVAN_HOME`. Les prérequis complets et les règles de contribution figurent dans [CONTRIBUTING.md](./CONTRIBUTING.md).

## Fonctionnalités clés

### Gestion centralisée et isolation par projet

Tous les services amont sont enregistrés dans `~/.zevan/global.json`, sans dupliquer de copies de configuration par projet. Chaque service possède une seule portée : **Global**, **Projets sélectionnés** ou **Non lié**, et peut être associé simultanément à plusieurs projets partageant la même configuration et la même instance d’exécution. Retirer un service d’un projet ou supprimer un projet conserve toujours le service lui-même ; lorsque le dernier projet associé est retiré, le service bascule automatiquement en « Non lié » en attente, sans jamais être exposé en Global.

La couche d’accès propose deux points d’entrée : `/gateway` monte automatiquement les services du projet correspondant au répertoire de travail courant, tandis que `/gateway?project=<id>` assure une isolation stricte en n’exposant que les services associés au projet cible, sans services globaux, tout en bloquant les identifiants de projet non enregistrés.

### Chargement des outils à la demande

Lorsque plusieurs services amont sont connectés, une même session regroupe souvent des dizaines de définitions d’outils dont l’injection complète occupe durablement le contexte à chaque tour. Lors d’une nouvelle installation, « Chargement des outils à la demande » est désactivé par défaut afin d’exposer directement tous les outils natifs. Vous pouvez l’activer dans « Paramètres → Fonctionnement » pour l’appliquer par service MCP : les services comptant `8` outils ou moins restent exposés directement en outils natifs, tandis que ceux dépassant `8` outils sont repliés dans un seul outil proxy du même nom dont la description liste tous les noms d’outils visibles et leur usage ; le modèle ne charge le schéma complet des paramètres d’un outil qu’au moment voulu.

Les clients dotés d’une recherche d’outils intégrée — Claude Code, Codex, Antigravity, Cursor, Qoder, pi, OpenCode, Kiro CLI, Kimi et ZCode — reçoivent toujours tous les outils natifs quel que soit l’état de ce réglage. Les autres clients (tels que Windsurf, Trae, Gemini CLI, VS Code, CodeBuddy, WorkBuddy, Cline, Zed ou des clients personnalisés) suivent l’option globale ; pour déroger au réglage sur un client ou une session de débogage précise, ajoutez `?tools=on-demand` à l’URL de la passerelle afin de forcer le repliement par service, ou `?tools=all` pour forcer l’exposition complète des outils natifs. Pour les services repliés, vous pouvez aussi épingler en un clic les outils fréquents à partir des appels des 30 derniers jours afin qu’ils restent directement visibles pour l’IA (avec aperçu en direct du contexte), ou les épingler ligne par ligne au niveau global et par projet.

### Gestion des processus locaux et de Docker

Pour les services amont locaux `stdio`, Zevan démarre le sous-processus à la demande au premier appel, prend en charge la réutilisation globale, par projet ou par session, et nettoie automatiquement l’ensemble de l’arbre de processus après inactivité ou fin de session.

Pour les services HTTP/SSE écoutant sur un port local, Zevan propose également un mode d’exécution « Géré » couvrant les binaires locaux, Python, Node.js, les images Docker, les conteneurs existants et les piles Docker Compose. Les services gérés se réveillent automatiquement au premier appel et passent en veille après inactivité pour redescendre à `0 MB`. Le panneau latéral « Mémoire » affiche en temps réel la consommation en `MB` du cœur de Zevan et de chaque processus ou conteneur actif, avec mise en veille individuelle ou globale via « Tout suspendre ».

### Contrôles courants et observabilité

- **Sonde automatique au premier appel** : inutile de tester manuellement chaque service ajouté ou importé ; dès qu’une première requête client vise un service non sondé, Zevan effectue la sonde automatiquement et met son catalogue d’outils en cache local.
- **Protection du cache de préfixe** : la mise en veille et le réveil d’un service ne modifient pas la liste d’outils vue par le client. Lorsque « Protection du cache de préfixe » est activée, les modifications de configuration effectuées en cours de conversation sont différées jusqu’à la session suivante ; un clic sur « Synchroniser » permet de les pousser immédiatement.
- **Personnalisation et test par outil** : dans « Services MCP » et « Projets », vous pouvez activer ou désactiver chaque outil individuellement, désactiver en un clic les outils sans appel récent via « Désactiver inutilisés », et redéfinir l’alias ou la description d’un outil globalement ou par client sans altérer le service amont. La liste intègre un « Test d’outil » direct acceptant des paramètres JSON sans polluer le journal d’appels.
- **Routage en direct, journaux masqués et interface multilingue** : « Vue d’ensemble » et la fiche de chaque projet affichent une topologie de routage en direct indiquant le flux d’appels clients et l’état des services. « Journal d’appels » permet de filtrer par projet, client, service et statut, d’inspecter les entrées et sorties masquées automatiquement et de rejouer une requête sur place. L’application de bureau, la zone de notification et les dialogues natifs prennent en charge 8 langues ainsi que « Suivre le système », commutables instantanément depuis « Paramètres » ou la palette `Ctrl+K` / `⌘K`.

## Aperçu

### Services MCP

<p align="center"><img src="./images/en/services-tools.png" width="860" alt="Services MCP : regroupement par portée unique, étiquettes couleur multi-projets, estimation en tokens et appels sur 7 jours par outil" /><br /><sub>Regroupement par portée unique, étiquettes couleur multi-projets, estimation en tokens et appels sur 7 jours par outil</sub></p>

### Projets

<p align="center"><img src="./images/en/projects-detail.png" width="860" alt="Projets : isolation par espace de travail et services partagés entre plusieurs projets" /><br /><sub>Isolation par espace de travail et services partagés entre plusieurs projets</sub></p>

### Accès clients

<p align="center"><img src="./images/en/clients-access.png" width="860" alt="Accès clients : jetons dédiés par client, couleurs de route, état en ligne et connexion en un clic" /><br /><sub>Jetons dédiés par client, couleurs de route, état en ligne et connexion en un clic</sub></p>

### Journal d’appels

<p align="center"><img src="./images/en/logs-list.png" width="860" alt="Journal d’appels : filtrage multicritère affichant le chargement à la demande intégré et la latence des services amont" /><br /><sub>Journal filtrable multicritère affichant les appels de chargement à la demande intégré et la latence des services amont</sub></p>

### Paramètres de fonctionnement

<p align="center"><img src="./images/en/settings-runtime.png" width="860" alt="Paramètres de fonctionnement : chargement des outils à la demande, protection du cache de préfixe et masquage automatique des charges utiles" /><br /><sub>Chargement des outils à la demande, protection du cache de préfixe et masquage automatique des charges utiles</sub></p>

## Clients pris en charge

Zevan intègre l’adaptation de configuration pour 19 clients IA courants, dont 16 prennent en charge la connexion par fusion en un clic ainsi que l’analyse et l’importation en lecture seule aux niveaux utilisateur et projet :

| Client | Connexion 1 clic | Analyse et import de config |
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
| DeepSeek Harness | Extrait uniquement | Niveau projet uniquement |
| Cline | Extrait uniquement | — |
| Zed | Extrait uniquement | — |

Les chemins de configuration, formats et conventions de champs propres à chaque client sont adaptés automatiquement par Zevan, sans intervention manuelle. La page « Accès clients » fournit également un extrait de règle globale prêt à copier dans `AGENTS.md` ou `CLAUDE.md` afin de guider de manière fiable l’appel de `zevan__use_project` et `zevan__call_tool` selon le répertoire actif.

## Sécurité et compatibilité

### Frontières de sécurité

| Risque | Traitement |
| --- | --- |
| **Élévation de privilèges des jetons** | Les jetons d’entrée n’accèdent qu’à `/gateway` ; les endpoints d’administration `/api/v1/*` requièrent un jeton d’administration distinct, transmis uniquement par en-tête HTTP et absent des paramètres d’URL comme des journaux. |
| **Requêtes non locales et inter-origines** | La passerelle écoute exclusivement sur la boucle locale `127.0.0.1`, et toutes les requêtes sont contrôlées via `Host` et `Origin`. |
| **Débordement inter-projets et inter-clients** | `/gateway` monte les outils projet selon le répertoire courant, `/gateway?project=<id>` isole strictement un projet unique et rejette tout identifiant non enregistré ; chaque service amont dispose d’une liste blanche client réglable sur « Tous » ou « Sélectionnés ». |
| **Fuite d’identifiants et pollution d’affichage** | Les charges utiles d’appel, les journaux d’exécution et les paquets exportés par défaut masquent automatiquement les identifiants ; les champs purement visuels comme les notes et couleurs de route n’entrent jamais dans les réponses MCP. |

La configuration locale, la base SQLite `zevan.db`, les instantanés et les journaux sont stockés par défaut dans `~/.zevan/`, emplacement modifiable via la variable d’environnement `ZEVAN_HOME`. Avant toute désinstallation, restaurez vos configurations clients en un clic dans « Instantanés », puis supprimez le répertoire de données.

### Plateformes et protocoles

| Plateforme | Architectures | Formats de distribution | Remarques |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | Installeur NSIS (`-setup.exe`), exécutable portable (`-portable.exe`) | L’application de bureau requiert le runtime système WebView2 |
| macOS | Apple Silicon / Intel | `.dmg` | WebKit natif, avec mises à jour intégrées vérifiées par signature |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` autonome | L’application de bureau requiert WebKitGTK et les bibliothèques système de zone de notification |

La passerelle expose vers l’extérieur un point d’entrée MCP purement HTTP compatible avec MCP `2025-03-26` et `2026-07-28` ; côté amont, elle prend en charge `stdio`, Streamable HTTP et HTTP+SSE historique. Les paramètres de `/gateway`, la sémantique des méta-outils intégrés, les champs de `config.json` / `global.json` et les options CLI de `zevan` constituent des interfaces stables, dont l’évolution s’effectue via des migrations automatiques documentées dans [CHANGELOG.md](../CHANGELOG.md) ; `/api/v1/*` est réservé à l’interface d’administration intégrée et peut évoluer selon les versions.

Zevan est conçu comme une passerelle MCP locale mono-utilisateur ; le déploiement distant sur réseau local ou Internet, les comptes multi-locataires, le proxying de protocoles non MCP et une place de marché de services MCP ne sont pas pris en charge.

## Contribuer

Signalez les bugs et suggestions dans [GitHub Issues](https://github.com/lumeyore/zevan/issues) en retirant les jetons et chemins locaux avant de joindre des journaux ou configurations ; pour toute vulnérabilité de sécurité, suivez la divulgation confidentielle décrite dans [SECURITY.md](../SECURITY.md). Pour contribuer au code ou à la documentation, consultez [CONTRIBUTING.md](./CONTRIBUTING.md), et retrouvez l’historique des versions dans [CHANGELOG.md](../CHANGELOG.md).

Ce projet est distribué sous licence [MIT](../LICENSE) ; les mentions de licences des composants tiers figurent dans [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
