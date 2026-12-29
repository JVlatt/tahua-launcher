# Tahua Launcher

Application Windows et macOS pour installer, mettre à jour et désinstaller les plugins FFGL [Tahua](https://github.com/JVlatt/tahua-plugins) dans Resolume Arena / Avenue 7.

- La liste des plugins est dynamique : elle vient du `manifest.json` de la dernière release de tahua-plugins. Un nouveau plugin publié y apparaît sans mettre à jour le launcher.
- Le launcher installe le bon binaire selon l'OS (`.dll` sous Windows, `.bundle` universel sous macOS) dans `Documents/Resolume Arena/Extra Effects` et/ou `Documents/Resolume Avenue/Extra Effects`.
- Chaque téléchargement est vérifié par sha256.
- Les installations sont bloquées tant que Resolume tourne, car il verrouille les plugins chargés.
- Un éditeur crée les sélections de slices utilisées par les plugins Slice et Stage3D.
- Le launcher se met lui-même à jour : un bandeau propose la nouvelle version au démarrage.

## Installer le launcher

Télécharge la dernière version dans les [Releases](https://github.com/JVlatt/tahua-launcher/releases/latest) :

| OS | Fichier |
|---|---|
| Windows 10/11 x64 | `Tahua.Launcher_<version>_x64-setup.exe`. L'installation se fait pour l'utilisateur courant, sans droits administrateur. |
| macOS 10.15+, Intel et Apple Silicon | `Tahua.Launcher_<version>_universal.dmg` |

L'application n'est pas signée par un certificat payant, donc l'OS avertit au **premier lancement** :

- **Windows (SmartScreen)** : « Informations complémentaires », puis « Exécuter quand même ».
- **macOS (Gatekeeper)** : copie l'app dans Applications. Au premier lancement, fais clic droit sur l'app puis **Ouvrir**, et confirme. Si macOS dit que l'app est endommagée :
  ```bash
  xattr -dr com.apple.quarantine "/Applications/Tahua Launcher.app"
  ```

Les mises à jour suivantes du launcher se font depuis l'app.

Les plugins installés par le launcher ne sont pas mis en quarantaine par macOS : aucune commande `xattr` n'est nécessaire pour eux.

## Utilisation

1. Ferme Resolume.
2. Coche la ou les destinations (Arena, Avenue). Seuls les produits détectés sur la machine sont proposés.
3. Clique **Installer**, **Mettre à jour** ou **Désinstaller** sur un plugin. **Tout mettre à jour** ne met à jour que les plugins déjà installés.
4. Relance Resolume.

Un plugin copié à la main, sans le launcher, apparaît comme « version inconnue ». Un clic sur **Mettre à jour** le remplace par la version du catalogue.

## Sélections de slices

L'onglet **Sélections de slices** crée les presets que les plugins Slice et Stage3D proposent dans leur liste Slice Preset. Resolume peut rester ouvert.

1. **Ouvrir…** choisit un fichier Advanced Output (ceux de Resolume sont listés, **Parcourir…** ouvre les autres). Chaque fichier a ses presets : les deux listes en haut choisissent le fichier puis le preset, et **Nouveau preset** en crée un pour le fichier affiché. Le menu **⋯** renomme, duplique, déplace vers un autre fichier ou supprime.
2. Choisis le groupe actif à droite, ou **Slices seules** ; **Nouveau groupe** en crée un. Un groupe compte comme une seule slice pour les plugins. Les touches 1 à 9 choisissent un groupe, 0 les slices seules.
3. Ajoute des slices au groupe actif : clic ou cadre à la souris avec l'outil **Ajouter** (le cadre prend les slices dont le centre est dedans), ou cases de la liste. Une slice n'est que dans un groupe : l'ajouter ailleurs la déplace. Recliquer dessus la retire, l'outil **Retirer** et Alt + cadre aussi.

L'outil **Sélection** choisit d'abord des slices, puis **Grouper** (Ctrl+G) en fait un groupe ; elles peuvent aussi aller dans un groupe existant.

Quand des pièces se superposent, les petites sont dessinées sur les grandes et l'étiquette sous la souris les liste toutes : **Tab** passe à celle du dessous, et le clic prend celle qui est allumée. L'œil d'une ligne de la liste masque ses slices : elles ne se voient plus et ne se cliquent plus, mais restent dans le preset. **Tout afficher** les fait revenir.

La liste au-dessus du dessin choisit le screen affiché. Celle de droite montre ses **familles**, ou toutes ses **slices** une par une, dans l'ordre de l'Advanced Output ; passer la souris sur une ligne montre où elle est. Les pastilles ont la couleur des groupes, et le filtre **Pas prises** montre ce qui n'est pas dans le preset.

**Enregistrer** (Ctrl+S) écrit les presets dans `Documents/Tahua/Slices/selections.xml`, et les plugins suivent. Une `*` signale ce qui n'est pas enregistré. Ctrl+Z annule, Ctrl+Y rétablit. **Relire** recharge le fichier Advanced Output après une modification dans Resolume.

Pour utiliser les presets sur une autre machine, copie ce fichier et les fichiers Advanced Output.

## Développement

Prérequis :
- [Rust](https://rustup.rs) stable ;
- Node.js LTS ;
- sous Windows, les Build Tools C++ (MSVC) et WebView2, présent par défaut sur Windows 10/11 ;
- sous macOS, les outils Xcode en ligne de commande.

```bash
npm install
npm run tauri dev      # lance l'app en mode développement
cd src-tauri && cargo test   # tests unitaires du backend
```

Structure :

```
src-tauri/src/
  manifest.rs   format du manifest.json publié par tahua-plugins (schemaVersion 1)
  targets.rs    dossiers Extra Effects d'Arena / Avenue (Documents réel, même redirigé)
  state.rs      versions installées (installed.json dans le dossier de données de l'app)
  installer.rs  vérification sha256, extraction, remplacement, détection de Resolume
  lib.rs        commandes appelées par l'UI
  selections.rs lecture et écriture des sélections, liste des fichiers Advanced Output
src/main.ts        UI des plugins (TypeScript sans framework), index.html, src/styles.css
src/editor.ts      éditeur de sélections
src/selections.ts  format des sélections (le même que common/slices/SliceSelection.h de tahua-plugins)
```

Pour tester avec un autre catalogue, définis la variable d'environnement `TAHUA_MANIFEST_URL` avant de lancer l'app.

Le manifeste est généré par la CI de tahua-plugins. Un changement incompatible de son format doit incrémenter `schemaVersion`, et le launcher doit être mis à jour en conséquence.

## Publier une version

1. Mets la même version dans `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` et `package.json`. C'est celle de `tauri.conf.json` qui fait foi.
2. Fais le commit, puis le tag :
   ```bash
   git tag v0.1.1
   git push origin v0.1.1
   ```
3. La CI vérifie que le tag correspond à la version, compile les installeurs Windows et macOS universel, puis publie la release avec le `latest.json` lu par la mise à jour automatique.

### Clé de signature des mises à jour

Les mises à jour du launcher sont signées. La clé publique est dans `tauri.conf.json` (`plugins.updater.pubkey`). La clé privée est stockée :
- dans le secret GitHub `TAURI_SIGNING_PRIVATE_KEY` ;
- dans `~/.tauri/tahua-launcher.key` sur la machine où elle a été générée.

**Garde-en une sauvegarde hors de cette machine.** Sans elle, plus aucune mise à jour ne pourra être publiée aux launchers déjà installés.

## Licence

[MIT](LICENSE)
