<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Passerelle MCP locale et bibliothèque de compétences pour les clients IA.**

Partagez vos serveurs MCP et vos compétences entre Claude Code, Cursor et Codex. Choisissez les outils disponibles pour chaque projet.

<p>
  <img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version">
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

Lorsque plusieurs clients IA tels que Claude Code, Cursor et Codex sont utilisés ensemble, trois problèmes reviennent régulièrement :

- **Configurations dispersées** : chaque client utilise un chemin, un format et une structure différents ; toute modification d’un service amont doit être reportée dans chaque fichier, et les dossiers de compétences locaux divergent rapidement.
- **Interférence de services hors projet** : la plupart des clients chargent par défaut la même liste MCP utilisateur dans toutes les sessions, exposant des bases de données, documents ou outils internes dédiés à un seul projet dans d’autres espaces de travail.
- **Inflation d’outils et processus résidents** : lorsque le nombre de services amont augmente, les définitions complètes de dizaines d’outils sont chargées dans le contexte à chaque tour, tandis que les sous-processus locaux `stdio` et conteneurs Docker restent résidents en mémoire même sans appel.

Zevan place une passerelle MCP locale et une bibliothèque centrale de compétences entre les clients et les ressources amont, en séparant la connexion des clients, la configuration des services et compétences, et le cycle de vie des processus.

## Aperçu de l’architecture

Le cœur de Zevan est écrit en Rust et l’application de bureau repose sur Tauri 2. Par défaut, la passerelle expose un point d’entrée MCP HTTP unifié sur la boucle locale `http://127.0.0.1:18765/gateway`. Chaque client IA ne conserve qu’une seule entrée pointant vers Zevan, tandis que l’ensemble des services MCP amont est administré de manière centralisée et prend effet immédiatement. Les compétences sont conservées dans une bibliothèque centrale et installées dans les clients, le dossier partagé (`~/.agents/skills`) ou les projets via des liens symboliques ou des copies indépendantes.

![Architecture de Zevan](./images/en/architecture.png)

## Démarrage rapide

### 1. Installer et lancer

Téléchargez le paquet correspondant à votre plateforme depuis [GitHub Releases](https://github.com/lumeyore/zevan/releases) et lancez-le : installeur NSIS et version portable autonome pour Windows x64 / ARM64, `.dmg` Apple Silicon / Intel pour macOS, et `.deb`, `.rpm` ainsi qu’`.AppImage` autonome pour Linux x64 / ARM64. Au démarrage, la passerelle écoute par défaut sur `http://127.0.0.1:18765/gateway`.

### 2. Analyser et importer les configurations existantes

Ouvrez « Services MCP → Découverte locale » et cliquez sur « Lancer l’analyse ». Zevan lit en lecture seule les configurations utilisateur et projet des clients locaux pris en charge sans modifier les fichiers source. Les services dupliqués sont fusionnés automatiquement avec mise en évidence des différences. Les clients sans MCP externe ou connectés uniquement à Zevan sont regroupés sous « N autres clients sans élément à importer ».

### 3. Générer un jeton et connecter les clients

Ouvrez « Accès clients », générez un jeton d’entrée dédié, puis cliquez sur « Connexion 1 clic ». Avant toute écriture, Zevan affiche le diff complet, fusionne l’entrée `zevan` dans le format natif du client et sauvegarde l’original dans `~/.zevan/backups/client-configs/`. Vous pouvez comparer et restaurer depuis « Instantanés ».

Pour une configuration manuelle, copiez l’extrait adapté depuis « Accès clients → Voir l’extrait de config » ; voici un exemple JSON standard :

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

### 4. Importer et installer des compétences

Ouvrez « Compétences → Compétences locales » pour analyser vos dossiers existants, regrouper les doublons et les importer dans la bibliothèque centrale, ou parcourez le « Marché des compétences » pour prévisualiser les fichiers avant import. Depuis « Compétences → Bibliothèque », installez-les dans `~/.agents/skills`, certains clients ou des projets.

### Compiler depuis les sources et mode CLI

La compilation depuis les sources requiert Rust `1.98.1`, Node.js 22+ et pnpm 12. Compilez les ressources statiques du frontend avant de lancer l’application de bureau ou l’interface intégrée `/ui/` :

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

Pour exécuter la passerelle sans interface graphique, lancez `cargo run -p zevan-core --bin zevan-gateway` (`-- --data-dir <répertoire>` ou `ZEVAN_HOME` en option). L’outil CLI léger `zevan` s’exécute avec `cargo run -p zevan-cli -- --help` et peut être ajouté au `PATH` depuis « Paramètres → CLI & IA » ou l’installeur Windows. Voir [CONTRIBUTING.md](./CONTRIBUTING.md) pour les règles de contribution.

## Fonctionnalités clés

### Gestion centralisée et isolation par projet

Tous les services amont sont enregistrés dans `~/.zevan/global.json`, sans dupliquer de copies par projet. Chaque service possède une seule portée : **Global**, **Projets sélectionnés** ou **Non lié**, et peut être associé à plusieurs projets partageant la même configuration et instance d’exécution. Retirer un service d’un projet ou supprimer un projet conserve toujours le service ; lorsque le dernier projet associé est retiré, il bascule automatiquement en « Non lié ».

La couche d’accès propose deux points d’entrée : `/gateway` monte automatiquement les services du projet correspondant au répertoire courant, tandis que `/gateway?project=<id>` isole strictement le projet cible, exclut les services globaux et bloque les identifiants inconnus.

### Chargement des outils à la demande

Lors d’une nouvelle installation, « Chargement des outils à la demande » est désactivé par défaut afin d’exposer directement tous les outils natifs. Vous pouvez l’activer dans « Paramètres → Passerelle MCP » par service : les services comptant `8` outils ou moins restent exposés directement, tandis que les autres sont repliés dans un seul outil proxy du même nom dont la description liste tous les outils visibles et leur usage ; le schéma complet est chargé uniquement à l’appel.

Les clients dotés d’une recherche d’outils intégrée — Claude Code, Codex, Antigravity, Cursor, Qoder, pi, OpenCode, Kiro CLI, Kimi et ZCode — reçoivent toujours tous les outils natifs. Les autres suivent le réglage global ; `?tools=on-demand` ou `?tools=all` surcharge le comportement par client. Vous pouvez également épingler les outils fréquents à partir des 30 derniers jours ou ligne par ligne.

### Gestion des compétences

- **Bibliothèque centrale et analyse locale** : détectez les dossiers existants, regroupez les copies identiques ou divergentes et importez-les vers le répertoire partagé (`~/.agents/skills`).
- **Liens symboliques et installation par projet** : partagez une source unique via lien symbolique ou installez des copies indépendantes avec détection d’écart et synchronisation manuelle. Les installations projet gérées maintiennent automatiquement `.git/info/exclude`.
- **Historique de versions et édition sûre** : éditeur intégré avec détection des modifications concurrentes, notes locales, étiquettes colorées par hachage, snapshots par compétence, diffs et restauration.

### Marchés MCP et compétences

Parcourez 9 sources intégrées — 7 pour les compétences (ModelScope, SkillHub, ClawHub, CocoLoop, Skill0, Vercel, Cloudflare) et 2 pour les serveurs MCP (MCP Registry, ModelScope) — ainsi que vos propres URL de catalogue. Les sources filtrables affichent des catégories par icônes et les statistiques de téléchargement, d’étoiles ou de vues. Les compétences se prévisualisent en lecture seule sans écriture disque avant import, et les entrées MCP normalisent les commandes tout en signalant les champs requis.

### Statistiques d’appels et routage en direct

**Vue d’ensemble** réunit deux onglets : **Routage en direct** visualise connexions clients, états des services et flux d’appels, tandis que **Statistiques d’appels** affiche les courbes `24 h`, `7 j` et `30 j`, le Top 5 par service, outil et client et un anneau de répartition du contexte MCP. **Journal d’appels** offre filtrage multicritère, masquage automatique et rejeu sur place.

### Gestion des processus locaux et de Docker

Pour les services locaux `stdio`, Zevan démarre le sous-processus au premier appel, prend en charge la réutilisation globale, par projet ou par session et nettoie tout l’arbre de processus après inactivité ou fin de session.

Pour les services HTTP/SSE locaux, le mode « Géré » couvre binaires locaux, Python, Node.js, images Docker, conteneurs existants et piles Docker Compose. Les services gérés se réveillent au premier appel et passent en veille pour redescendre à `0 MB`. Le panneau latéral « Mémoire » suit la consommation en `MB` avec mise en veille individuelle ou globale.

### CLI `zevan` et sauvegarde distante chiffrée

- **CLI `zevan` et intégration PATH** : pilotez passerelle, services MCP et compétences depuis le terminal grâce à la CLI `zevan` incluse, enregistrez-la dans le `PATH` via « Paramètres → CLI & IA » ou l’installeur Windows, et installez ou synchronisez la compétence intégrée `zevan-cli`.
- **Sauvegarde distante chiffrée** : sauvegardez services, projets et compétences vers WebDAV, un stockage compatible S3 ou un dépôt privé GitHub avec chiffrement de bout en bout optionnel, sauvegarde automatique sur modification, planification et limites de taille.

### Contrôles courants et interface

- **Sonde automatique au premier appel** : les services ajoutés ou importés sont sondés et mis en cache automatiquement dès le premier appel client.
- **Protection du cache de préfixe** : veille et réveil ne modifient pas la liste d’outils ; les changements en cours de conversation attendent la session suivante ou s’appliquent via « Synchroniser ».
- **Personnalisation et test par outil** : activez ou désactivez chaque outil, désactivez les inutilisés en un clic, redéfinissez alias et descriptions et testez un outil sans polluer le journal.
- **Quatre palettes et interface multilingue** : quatre styles indépendants du mode clair/sombre (**Minimal Mono** par défaut, **Teal**, **Bleu océan**, **Indigo**) et 8 langues plus « Suivre le système ».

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

Ce tableau concerne la configuration MCP. Les cibles d’installation des compétences dépendent des options de la bibliothèque. Zevan intègre l’adaptation de configuration pour 19 clients IA, dont 16 prennent en charge la connexion en un clic ainsi que l’analyse et l’importation en lecture seule aux niveaux utilisateur et projet :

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

Les chemins, formats et conventions de champs propres à chaque client sont gérés automatiquement. « Accès clients » fournit aussi un extrait de règle globale prêt à copier dans `AGENTS.md` ou `CLAUDE.md`.

## Sécurité et compatibilité

### Frontières de sécurité

| Risque | Traitement |
| --- | --- |
| **Élévation de privilèges des jetons** | Les jetons d’entrée n’accèdent qu’à `/gateway` ; les endpoints d’administration `/api/v1/*` requièrent un jeton d’administration distinct, transmis uniquement par en-tête HTTP et absent des paramètres d’URL comme des journaux. |
| **Requêtes non locales et inter-origines** | La passerelle écoute exclusivement sur la boucle locale `127.0.0.1`, et toutes les requêtes sont contrôlées via `Host` et `Origin`. |
| **Débordement inter-projets et inter-clients** | `/gateway` monte les outils projet selon le répertoire courant, `/gateway?project=<id>` isole strictement un projet unique et rejette tout identifiant non enregistré ; chaque service amont dispose d’une liste blanche client. |
| **Fuite d’identifiants et pollution d’affichage** | Les charges utiles d’appel, les journaux et les exports par défaut masquent automatiquement les identifiants ; les champs purement visuels n’entrent jamais dans les réponses MCP. |

La configuration locale, la base SQLite `zevan.db`, les instantanés, l’historique des compétences et les journaux sont stockés par défaut dans `~/.zevan/`, modifiable via `ZEVAN_HOME`. Avant toute désinstallation, restaurez vos configurations clients, vérifiez les liens symboliques pointant vers la bibliothèque et les fichiers à conserver, puis supprimez le répertoire de données.

### Plateformes et protocoles

| Plateforme | Architectures | Formats de distribution | Remarques |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | Installeur NSIS (`-setup.exe`), exécutable portable (`-portable.exe`) | L’application de bureau requiert le runtime système WebView2 |
| macOS | Apple Silicon / Intel | `.dmg` | WebKit natif, avec mises à jour intégrées vérifiées par signature |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` autonome | L’application de bureau requiert WebKitGTK et les bibliothèques système de zone de notification |

La passerelle expose un point d’entrée MCP purement HTTP compatible avec MCP `2025-03-26` et `2026-07-28` ; côté amont, elle prend en charge `stdio`, Streamable HTTP et HTTP+SSE historique. Les paramètres de `/gateway`, la sémantique des méta-outils intégrés, les champs de `config.json` / `global.json` et les options CLI de `zevan` constituent des interfaces stables documentées dans [CHANGELOG.md](../CHANGELOG.md) ; `/api/v1/*` est réservé à l’interface d’administration intégrée.

Zevan fonctionne en local pour une seule personne. Le marché interroge le catalogue sélectionné, la sauvegarde distante envoie les instantanés vers la destination configurée et les serveurs distants reçoivent les appels qui leur sont destinés. La passerelle n’est accessible ni sur le réseau local ni sur Internet.

## Contribuer

Signalez les bugs et suggestions dans [GitHub Issues](https://github.com/lumeyore/zevan/issues) en retirant les jetons et chemins locaux avant de joindre des journaux ou configurations ; pour toute vulnérabilité de sécurité, suivez [SECURITY.md](../SECURITY.md). Pour contribuer, consultez [CONTRIBUTING.md](./CONTRIBUTING.md), et retrouvez l’historique dans [CHANGELOG.md](../CHANGELOG.md).

Ce projet est distribué sous licence [MIT](../LICENSE) ; les mentions de licences des composants tiers figurent dans [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
