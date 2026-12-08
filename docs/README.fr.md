<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**Passerelle MCP de bureau pour environnements multi-agents.**

Centralisez les services MCP répartis entre Claude Code, Cursor, Codex et d’autres clients : configurez une seule fois, partagez partout.

<p>
  <img src="https://img.shields.io/badge/version-v0.2.1-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#compatibilité"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#compatibilité"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · **Français** · [Español](./README.es.md)

<a href="#aperçu">Aperçu</a> · <a href="#installation">Installation</a> · <a href="#clients-pris-en-charge">Clients pris en charge</a> · <a href="#sécurité">Sécurité</a> · <a href="#compatibilité">Compatibilité</a>

<img src="./images/en/overview-light.png" alt="Vue d’ensemble · Routage en direct et services gérés" />

</div>

---

## Quel problème résout Zevan ?

Chaque agent IA conserve sa propre configuration MCP : dès qu’un service est ajouté ou ajusté, il faut reproduire la même modification dans chaque client. Par ailleurs, la plupart des agents partagent par défaut leur configuration MCP entre toutes les sessions, chargeant des outils dédiés à un projet dans d’autres sessions et encombrant la fenêtre de contexte.

Zevan fournit une passerelle MCP locale unifiée. Chaque client ne se connecte qu’une seule fois à la passerelle, tandis que tous les services amont sont administrés au même endroit et partagés entre clients. La passerelle isole les services par projet actif et route automatiquement les outils nécessaires, en empêchant les outils hors périmètre d’entrer dans les autres sessions.

![Architecture de Zevan](./images/en/architecture.png)

## Pourquoi Zevan

- **Une seule configuration amont à maintenir.** Tous les services amont s’ajoutent, se modifient et s’activent depuis la console de bureau ; chaque client ne conserve qu’une seule entrée vers la passerelle locale, et chaque enregistrement prend effet immédiatement.
- **Chargement à la demande par projet.** Le point d’entrée par défaut expose initialement les outils globaux (`Global`) et l’index des projets enregistrés, puis monte les outils dédiés d’un projet une fois dans son espace de travail afin que les outils non pertinents n’entrent pas dans le contexte du modèle.
- **Démarrage à la demande et nettoyage automatique des processus.** Les services amont locaux `stdio` ne lancent leur sous-processus qu’au premier appel, prennent en charge le partage global, par projet ou par session, et nettoient l’arbre de processus après inactivité ou fin de session.
- **Exécution locale en mode Géré : réveil à la demande, mise en veille automatique.** Les services HTTP/SSE fournis par un binaire local, Python, Node.js ou Docker (image gérée, conteneur existant, pile Compose) peuvent aussi être pilotés en mode `Géré` : ils démarrent au premier appel (`Actif`), passent `En veille` après inactivité pour libérer la RAM, et le panneau latéral « Mémoire » agrège l’empreinte de Zevan et des services actifs avec mise en veille individuelle ou globale.
- **Connexion 1 clic pour les agents courants avec instantanés d’historique.** Zevan fusionne l’entrée `zevan` selon le format de chaque client, sauvegarde automatiquement la configuration d’origine avant écriture et permet de comparer et restaurer en un clic depuis « Instantanés ». → [Clients pris en charge](#clients-pris-en-charge)
- **Jetons par client et contrôle de visibilité.** Générez un jeton d’accès propre à chaque client afin d’identifier les sources dans la topologie et les journaux, tout en limitant chaque service amont à « Tous » ou à des clients « Sélectionnés ». → [Sécurité](#sécurité)
- **Visualisation en direct du routage d’outils.** La Vue d’ensemble et la page Projets affichent par liens dynamiques quels clients atteignent quels services globaux ou projet, quel outil s’exécute et l’état de chaque service (`Prêt`, `Non connecté`, `Hors ligne`, `Désactivé`).
- **Natif en Rust, léger en permanence.** Le cœur de la passerelle est écrit en Rust et l’application de bureau repose sur Tauri 2, avec une consommation mémoire réduite même en arrière-plan.
- **Préservation du cache de préfixe du modèle.** La mise en veille et le réveil d’un service ne modifient pas la liste d’outils vue par les clients. Avec « Protection du cache de préfixe » activée, les changements effectués en cours de conversation n’entrent en vigueur qu’à la session suivante, limitant les invalidations de cache.

## Aperçu

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-light.png" alt="Vue d’ensemble · Routage en direct et services gérés" /><br />
      <sub>Vue d’ensemble · Routage en direct et services gérés</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-dark.png" alt="Vue d’ensemble · Thème sombre" /><br />
      <sub>Vue d’ensemble · Thème sombre</sub>
    </td>
  </tr>
</table>

<details>
<summary>Afficher plus de captures d’écran</summary>

#### Superpositions de la Vue d’ensemble

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-context.png" alt="Répartition des tokens du contexte : résident global et projet à la demande" /><br />
      <sub>Répartition des tokens du contexte : résident global et projet à la demande</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-resource.png" alt="Détail du panneau Mémoire et mise en veille globale en un clic" /><br />
      <sub>Détail du panneau Mémoire et mise en veille globale en un clic</sub>
    </td>
  </tr>
</table>

#### Services MCP

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/services-tools.png" alt="Estimation des tokens par outil, appels sur 7 jours et désactivation des outils inutilisés" /><br />
      <sub>Estimation des tokens par outil, appels sur 7 jours et désactivation des outils inutilisés</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/services-managed.png" alt="Gestion Docker Compose et politique de mise en veille à la demande" /><br />
      <sub>Gestion Docker Compose et politique de mise en veille à la demande</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/services-add-managed.png" alt="Ajout d’un service et configuration de processus local ou conteneur géré" width="50%" /><br />
      <sub>Ajout d’un service et configuration de processus local ou conteneur géré</sub>
    </td>
  </tr>
</table>

#### Projets

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/projects-list.png" alt="Cartes multi-projets et état des sessions actives" /><br />
      <sub>Cartes multi-projets et état des sessions actives</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/projects-detail.png" alt="Services dédiés au projet et point d’entrée isolé" /><br />
      <sub>Services dédiés au projet et point d’entrée isolé</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/projects-routing.png" alt="Routage en direct par projet et isolation inter-projets" width="50%" /><br />
      <sub>Routage en direct par projet et isolation inter-projets</sub>
    </td>
  </tr>
</table>

#### Accès clients et instantanés

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/clients-access.png" alt="Jetons multi-clients, couleurs de route et portée de visibilité" /><br />
      <sub>Jetons multi-clients, couleurs de route et portée de visibilité</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/clients-setup-diff.png" alt="Prévisualisation de la connexion 1 clic et diff complet" /><br />
      <sub>Prévisualisation de la connexion 1 clic et diff complet</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/clients-snapshots.png" alt="Comparaison des instantanés de configuration et restauration en un clic" width="50%" /><br />
      <sub>Comparaison des instantanés de configuration et restauration en un clic</sub>
    </td>
  </tr>
</table>

#### Importer config

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/import-supported.png" alt="Détection automatique de 19 clients IA populaires" /><br />
      <sub>Détection automatique de 19 clients IA populaires</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/import-scan-diff.png" alt="Analyse en lecture seule, déduplication et diff multi-clients" /><br />
      <sub>Analyse en lecture seule, déduplication et diff multi-clients</sub>
    </td>
  </tr>
</table>

#### Journal d’appels

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/logs-list.png" alt="Filtrage multidimensionnel et flux d’appels en temps réel" /><br />
      <sub>Filtrage multidimensionnel et flux d’appels en temps réel</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/logs-inspector.png" alt="Inspecteur détaillé masqué et rejeu sur place" /><br />
      <sub>Inspecteur détaillé masqué et rejeu sur place</sub>
    </td>
  </tr>
</table>

#### Paramètres et accès rapide

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/settings-runtime.png" alt="Fonctionnement, masquage automatique et protection du cache de préfixe" /><br />
      <sub>Fonctionnement, masquage automatique et protection du cache de préfixe</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/command-palette-dark.png" alt="Palette globale de navigation rapide Ctrl+K" /><br />
      <sub>Palette globale de navigation rapide Ctrl+K</sub>
    </td>
  </tr>
</table>

</details>

## Clients pris en charge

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

Les différences de schéma sont générées automatiquement selon chaque client ; Antigravity et Windsurf utilisent `serverUrl`.

## Autres fonctionnalités

| Fonctionnalité | Description |
| --- | --- |
| **Test de connexion et essai d’outils** | Vérifiez la connectivité et récupérez la liste des outils avant d’enregistrer ; testez directement un outil avec des paramètres JSON sans impacter les journaux ni les statistiques. |
| **Journal d’appels et audit** | Filtrez l’historique par client, service ou statut, examinez la latence, les erreurs ainsi que les entrées/sorties masquées, et rejouez l’appel sur place. |
| **Sondes distantes et revérification hors ligne** | Surveille automatiquement l’état des services distants globaux et des projets actifs ; les services `Hors ligne` sont réessayés périodiquement en arrière-plan ou revérifiés manuellement en un clic. |
| **Règles de routage à la demande** | La page « Accès clients » fournit un extrait de règle prêt à coller dans `AGENTS.md` ou `CLAUDE.md` pour déclencher de manière fiable `zevan__use_project` et `zevan__call_tool`. |
| **Migration de configuration et mises à jour intégrées** | Exportez un paquet de configuration masqué avec aperçu des différences avant import ; l’application de bureau détecte automatiquement les nouvelles versions, vérifie leur signature et met à jour directement. |
| **Estimation des tokens et personnalisation d’outils** | Estime l’empreinte en tokens de chaque service et outil ; utilisez « Personnaliser » pour redéfinir l’alias ou la description d’un outil par défaut ou par client sans modifier le service amont. |
| **Protection du cache de préfixe** | Une fois activée, suspend la diffusion des changements de liste d’outils en cours de conversation pour réduire les invalidations du cache de préfixe du modèle, avec synchronisation manuelle à la demande. |
| **Interface multilingue** | Prend en charge 8 langues (anglais, chinois simplifié et traditionnel, japonais, coréen, allemand, français, espagnol) ainsi que « Suivre le système » ; changement instantané sans rechargement depuis « Paramètres » ou `Ctrl+K`, couvrant la console, le menu de la zone de notification, les dialogues natifs et le diagnostic de conflit de port. |

## Installation

Téléchargez le paquet correspondant à votre plateforme depuis [GitHub Releases](https://github.com/lumeyore/zevan/releases) et lancez-le : installeur NSIS et version portable autonome (x64 / ARM64) pour Windows, `.dmg` (Apple Silicon / Intel) pour macOS, et paquets `.deb`, `.rpm` ainsi qu’`.AppImage` autonome (x64 / ARM64) pour Linux. Par défaut, la passerelle écoute sur `http://127.0.0.1:18765/gateway`. Au premier lancement, analysez vos configurations locales dans « Importer config » ou ajoutez vos services dans « Services MCP », puis générez un jeton dans « Accès clients » et cliquez sur « Connexion 1 clic ».

Pour une configuration manuelle, copiez l’extrait adapté depuis « Accès clients → Voir l’extrait de config ». Voici un exemple JSON générique ; pour Antigravity et Windsurf, remplacez `url` par `serverUrl` :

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

### Compiler depuis les sources

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

Les prérequis d’environnement, le mode CLI, les contrôles de validation et le processus de contribution sont détaillés dans [docs/CONTRIBUTING.md](./CONTRIBUTING.md).

## Sécurité

| Risque | Protection assurée par Zevan |
| --- | --- |
| **Élévation de privilèges des jetons** | Les jetons d’entrée n’accèdent qu’à `/gateway` ; les endpoints d’administration `/api/v1/*` n’acceptent que le jeton d’administration distinct transmis uniquement par en-tête HTTP. |
| **Accès distant et requêtes inter-origines** | La passerelle écoute strictement sur la boucle locale `127.0.0.1`, et chaque requête est vérifiée par les contrôles `Host` et `Origin`. |
| **Fuite d’outils entre projets** | `/gateway` charge les outils de projet à la demande selon l’espace de travail ; `/gateway?project=<id>` expose uniquement les services dédiés du projet ciblé et rejette tout projet non enregistré. |
| **Exposition de secrets dans les journaux et exports** | Les charges utiles d’appel, journaux d’exécution et exports par défaut masquent automatiquement les identifiants ; les champs purement visuels (notes, couleurs) n’entrent jamais dans les réponses MCP. |

La configuration locale, la base `zevan.db`, les instantanés et les journaux sont stockés par défaut dans `~/.zevan/` (modifiable via la variable d’environnement `ZEVAN_HOME`). Avant de désinstaller l’application, restaurez vos configurations clients depuis « Instantanés », puis supprimez simplement ce répertoire.

## Compatibilité

| Plateforme | Architectures | Formats de distribution | Remarques |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | Installeur NSIS (`-setup.exe`), exécutable portable (`-portable.exe`) | L’application de bureau repose sur le runtime système WebView2 |
| macOS | Apple Silicon / Intel | `.dmg` | WebKit natif, prend en charge les mises à jour signées intégrées |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` autonome | L’application de bureau requiert WebKitGTK et les bibliothèques système de barre d’état |

- La passerelle n’expose vers les clients qu’un point d’entrée MCP purement HTTP, compatible avec MCP `2025-03-26` et `2026-07-28` ; côté amont, elle prend en charge `stdio`, Streamable HTTP et HTTP+SSE historique.
- **Niveaux de stabilité des interfaces** : le point d’entrée `/gateway` et ses paramètres de requête, les noms et sémantiques des méta-outils intégrés (`zevan__use_project` et `zevan__call_tool`), les champs de schéma de `config.json` et `global.json` ainsi que les options CLI de `zevan` constituent des interfaces stables, dont les évolutions passent par des migrations versionnées documentées dans le CHANGELOG. L’API `/api/v1` est interne à la console intégrée et peut évoluer entre versions.

## Licence

Signalez les bugs et suggestions dans [GitHub Issues](https://github.com/lumeyore/zevan/issues) ; pour toute vulnérabilité de sécurité, suivez la procédure confidentielle décrite dans [SECURITY.md](../SECURITY.md).

Distribué sous licence [MIT](../LICENSE) ; les mentions de licences des composants tiers open source figurent dans [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
