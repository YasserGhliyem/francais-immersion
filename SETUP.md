# 🚀 Guide d'installation & déploiement — Immersion FR (5 min)

L'application fonctionne **tout de suite en local** (mode `localStorage`, sans aucun compte).
Quand tu es prêt pour la **synchronisation PC + Téléphone** et les **rappels Telegram automatiques**, suis ces 5 étapes simples.

---

## 0. Tester en local sur ton PC (10 secondes)

Ouvre un terminal dans le dossier `02-francais-immersion` et lance :

```powershell
python -m http.server 8000 -d app
```

Puis ouvre : **http://localhost:8000** dans ton navigateur.
*(Tu peux déjà tester le player YouTube, le timer, le mode écoute externe, la bibliothèque et le Mode Imtihan / Jokers en mode local !)*

---

## 1. Configurer Supabase (Base de données + Sync + Screenshots privés)

1. Va sur **[supabase.com](https://supabase.com)** → **Start your project** (100 % gratuit).
2. Crée un projet (ex : `immersion-fr`, région proche comme `Europe (Paris)` ou `Frankfurt`).
3. Dans le menu de gauche, ouvre **SQL Editor** → **New query** :
   - Copie tout le contenu du fichier [`supabase/schema.sql`](supabase/schema.sql).
   - Colle-le et clique sur **Run** (tu dois voir `Success`).
   - Cela crée automatiquement les 6 tables, la vue `day_totals`, le RLS strict et le bucket privé `exam-proofs`.
4. Crée ton unique compte personnel (pour sécuriser tes données et tes screenshots) :
   - Menu de gauche → **Authentication** → **Users** → **Add user** → **Create new user**.
   - Entre ton **email** + un **mot de passe**, coche **Auto Confirm User**, puis **Create user**.
   - *(Recommandé : dans Authentication → Providers → Email, tu peux désactiver « Allow new users to sign up » pour que personne d'autre ne puisse créer de compte.)*
5. Récupère tes clés API dans **Project Settings** (icône ⚙️) → **API Keys** (ou **API**) :
   - **Project URL** : `https://xxxx.supabase.co` *(⚠️ URL racine uniquement — **sans** `/rest/v1/`)*
   - **Clé publique** : `Publishable key` (`sb_publishable_...`) ou ancienne clé `anon` (sécurisée par RLS — faite pour le frontend)
   - **Clé secrète** : `Secret key` (`sb_secret_...`) ou ancienne clé `service_role` (⚠️ **SECRÈTE** — uniquement pour GitHub Secrets, jamais dans le code !)
6. Ouvre [`app/js/config.js`](app/js/config.js) et colle uniquement `SUPABASE_URL` (sans `/rest/v1/`) et ta clé publique dans `SUPABASE_ANON_KEY` :
   ```js
   SUPABASE_URL: "https://TON-PROJET.supabase.co",
   SUPABASE_ANON_KEY: "sb_publishable_...",
   ```

---

## 2. Créer ton Bot Telegram (2 minutes)

1. Ouvre Telegram et cherche **`@BotFather`**.
2. Envoie `/newbot`, choisis un nom (ex : `Coach Immersion FR`) et un username finissant par `bot` (ex : `yasser_immersion_bot`).
3. `@BotFather` te donne un **Token** (`123456789:AAH...`) → garde-le pour l'étape 4 (`TELEGRAM_BOT_TOKEN`).
4. **Important :** ouvre ton nouveau bot sur Telegram et clique sur **Démarrer** (`/start`).
5. Pour récupérer ton **`TELEGRAM_CHAT_ID`** :
   - Ouvre cette URL dans ton navigateur (en remplaçant `<TOKEN>` par ton token) :
     ```text
     https://api.telegram.org/bot<TOKEN>/getUpdates
     ```
   - Cherche `"chat":{"id": 123456789, ...}` → ce nombre est ton `TELEGRAM_CHAT_ID`.

---

## 3. Déployer la PWA gratuitement sur GitHub Pages

1. Crée un nouveau dépôt sur **[github.com](https://github.com)** (ex : `francais-immersion` — **Public** pour GitHub Pages gratuit, ou Privé si tu as GitHub Pro/Student Pack).
   > 💡 Aucune donnée personnelle ni clé secrète n'est dans le dépôt : `SUPABASE_ANON_KEY` est publique par design et tout est verrouillé par ton compte + RLS.
2. Initialise Git et pousse ton projet :
   ```powershell
   git init -b main
   git add .
   git commit -m "feat: Immersion FR V1"
   git remote add origin https://github.com/TON-PSEUDO/francais-immersion.git
   git push -u origin main
   ```
3. Active GitHub Pages :
   - Sur GitHub → **Settings** → **Pages** → **Build and deployment** → **Source** : choisis **GitHub Actions**.
   - Le workflow `.github/workflows/deploy-pages.yml` déploie automatiquement le dossier `app/`.
   - Ton lien final sera : `https://TON-PSEUDO.github.io/francais-immersion/`

---

## 4. Activer les Rappels Telegram Automatiques (GitHub Secrets)

Sur GitHub → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**, ajoute ces **5 secrets** :

| Nom du secret | Valeur |
|---|---|
| `SUPABASE_URL` | `https://TON-PROJET.supabase.co` *(sans `/rest/v1/`)* |
| `SUPABASE_SERVICE_ROLE_KEY` | Ta clé secrète `sb_secret_...` (ou ancienne `service_role`) |
| `TELEGRAM_BOT_TOKEN` | Le token donné par `@BotFather` |
| `TELEGRAM_CHAT_ID` | Ton ID numérique de chat Telegram |
| `APP_URL` | `https://TON-PSEUDO.github.io/francais-immersion/` |

*(Optionnel : si tu avais plusieurs utilisateurs dans Supabase, ajoute `SUPABASE_USER_ID`. Avec 1 seul compte, le script te trouve automatiquement !)*

### Tester ton Bot tout de suite :
1. Sur GitHub → onglet **Actions** → **Rappels Telegram (Immersion FR)**.
2. Clique sur **Run workflow** → choisis `slot: soir` → **Run workflow**.
3. En ~15 secondes, tu reçois ton premier message Darija/Français sur Telegram avec le bouton **🎬 Bda l-hissa daba** !

> 🕒 **Horaires automatiques (heure du Maroc `Africa/Casablanca`, GMT+0) :** ~`12:03`, ~`18:33`, ~`23:03` (minutes hors-pic + 2e essai de secours ~35 min après pour absorber les retards GitHub Actions, sans jamais envoyer de doublon). Dès que tu valides ta journée (30 min, ou 10 min en Mode Imtihan/Joker), les rappels suivants s'arrêtent tout seuls.

---

## 5. Installer l'app sur ton téléphone & PC (PWA)

- **Android (Chrome) :** Ouvre ton lien GitHub Pages → menu `⋮` → **Installer l'application** (ou « Ajouter à l'écran d'accueil »).
- **iPhone (Safari) :** Ouvre le lien → bouton **Partager** (`□↑`) → **Sur l'écran d'accueil**.
- **PC (Chrome / Edge) :** Clique sur l'icône d'installation dans la barre d'adresse → l'app s'ouvre comme une vraie application bureau !

### Migrer tes données locales vers le Cloud (si tu as déjà testé en local)
1. En mode local : **Réglages** → **⬇ Exporter (JSON)**.
2. Connecte-toi en mode Cloud → **Réglages** → **⬆ Importer** → sélectionne le fichier JSON.

---

## 🔄 Actualiser le catalogue Google Sheet

- **Automatique :** Le workflow `.github/workflows/refresh-catalog.yml` met à jour `app/data/catalog.json` tous les dimanches (nouvelles vidéos YouTube RSS + nouveautés du Google Sheet).
- **Manuel en local :**
  ```powershell
  python scripts/import_sheet.py
  ```
