# 🎅 Secret Santa

Une petite application web **auto-hébergeable**, **conteneurisée**, prête pour la
production. Elle tire un cadeau équitable pour chaque participant (permutation
sans point fixe, en respectant les exclusions dirigées) puis envoie le résultat
à chacun **par e-mail**.

Les participants n’ont **aucune** interaction avec le site : ils reçoivent
uniquement un mail. Toute la logique vit dans une seule page publique.

---

## Aperçu du flux

```
   Organisateur                       Serveur                        Destinataires
        │                                │                              │
        │  1. saisit participants +      │                              │
        │     exclusions (ou CSV)        │                              │
        │───────────────────────────────▶│                              │
        │                                │                              │
        │  2. « Tirage »                 │  3. permutation aléatoire    │
        │                                │     (crypto.randomInt),      │
        │◀───────────────────────────────│     détecte si impossible    │
        │     drawId (token non devinable)                            │
        │                                │                              │
        │  4. « Voir les résultats »     │  5. liste « X → Y » masquée   │
        │◀───────────────────────────────│     révélée au clic          │
        │                                │                              │
        │  6. « Envoyer » (+ confirmation)│                             │
        │───────────────────────────────▶│  7. 1 mail / participant     │
        │                                │     (SMTP ou dry-run)        │
        │◀───────────────────────────────│─────────────────────────────▶│
        │     compte rendu par personne  │     « ton tirage » (minimal) │
        │     + relancer les échecs      │                              │
        └────────────────────────────────┴──────────────────────────────┘
```

Une fois le formulaire modifié après un tirage, le tirage est **invalidé** : il
faut le relancer avant de pouvoir envoyer (pour ne pas envoyer un résultat
périmé).

---

## Fonctionnalités

- **Une seule page**, sans framework front lourd (HTML + CSS + JS vanilla, sans
  étape de build front).
- **Exclusions dirigées** : « A ne peut pas offrir à B » n’implique pas
  l’inverse. Personne ne s’offre un cadeau à soi-même (règle implicite).
- **Import CSV** (pré-remplit participants et exclusions) + fichier d’exemple
  téléchargeable.
- **Tirage aléatoire** avec un générateur **cryptographique**
  (`node:crypto`), par matching aléatoire + backtracking déterministe : il
  **détecte de façon fiable l’absence de solution** (pas de boucle infinie).
- **Résultats masqués** par défaut (pour ne pas spoiler l’organisateur s’il
  participe), révélés au clic, avec possibilité de relancer le tirage.
- **Envoi e-mail individuel** (minimal, en français, `multipart/alternative`
  HTML + texte brut), **contenu défini par des templates Jinja/Nunjucks**
  personnalisables, compte rendu par personne et **relance uniquement des
  échecs**.
- **Mode `MAIL_DRY_RUN`** : n’envoie rien, journalise seulement (et valide le
  rendu des templates au passage).
- **Sécurité** : anti-relais (le client ne renvoie jamais les attributions),
  anti-CSRF, en-têtes de durcissement, limite de débit, honeypot, mot de passe
  optionnel, cookies `HttpOnly`/`SameSite`.

---

## Installation (3 commandes)

Prérequis : [Docker](https://docs.docker.com/) avec Compose.

```bash
git clone <URL-du-repo> && cd <dossier>
cp .env.example .env        # 1. copie la config
#   2. remplis .env (voir ci-dessous) — au minimum PUBLIC_URL, REPO_URL,
#      et soit un SMTP soit MAIL_DRY_RUN=true
docker compose up -d        # 3. démarre l'app
```

L’app est alors servie sur `http://localhost:${PORT}` (ou derrière ton reverse
proxy). Le healthcheck compose/Docker passe quand le serveur est prêt.

> Pour tester **sans envoyer de mail** : mets `MAIL_DRY_RUN=true` dans `.env`.
> Chaque « envoi » sera journalisé comme `mail simulé pour <email>`.

---

## Configuration (`.env`)

Copie `.env.example` vers `.env` et ajuste. L’app **valide ces valeurs au
démarrage** et refuse de démarrer avec un message explicite si une valeur
obligatoire manque ou est invalide.

| Variable | Défaut | Description |
|---|---|---|
| `PORT` | `3000` | Port d’écoute dans le conteneur (publié sur l’hôte via compose). |
| `PUBLIC_URL` | — | Origine publique (scheme inclus), ex. `https://santa.exemple.fr`. Utilisée pour le CSRF, HSTS et le cookie « secure ». |
| `REPO_URL` | — | Lien du footer (« le git »). |
| `TRUST_PROXY` | `false` | `true` si derrière un reverse proxy (IP réelle via `X-Forwarded-For`). |
| `ACCESS_PASSWORD` | *(vide)* | Mot de passe d’accès. Vide = page ouverte. Si défini, ≥ 6 caractères ; un écran de mot de passe précède le formulaire. |
| `MAX_PARTICIPANTS` | `50` | Nombre maximal de participants par tirage. |
| `DRAW_TTL_MINUTES` | `30` | Durée de conservation d’un tirage en mémoire avant suppression. |
| `RATE_LIMIT_DRAW_PER_MIN` | `10` | Tirages / IP / minute. |
| `RATE_LIMIT_SEND_PER_HOUR` | `5` | Envois / IP / heure. |
| `SMTP_HOST` | — | Hôte SMTP (obligatoire sauf `MAIL_DRY_RUN=true`). |
| `SMTP_PORT` | `587` | Port SMTP. |
| `SMTP_SECURE` | `false` | `true` pour 465 (TLS implicite), `false` pour 587 (STARTTLS). |
| `SMTP_USER` / `SMTP_PASS` | — | Identifiants SMTP (obligatoires sauf dry-run). |
| `MAIL_FROM_NAME` | `Secret Santa` | Nom affiché de l’expéditeur. |
| `MAIL_FROM_ADDRESS` | — | Adresse expéditeur (enveloppe + en-tête). |
| `MAIL_REPLY_TO` | *(vide)* | `Reply-To` (recommandé si l’adresse expéditeur est générique). |
| `MAIL_DRY_RUN` | `false` | `true` = ne se connecte pas à SMTP, journalise seulement. |
| `MAIL_TEMPLATE_DIR` | *(défaut embarqué)* | Dossier des templates de mail (voir « Personnaliser le mail »). |

### Tester sans envoyer de mails

```bash
MAIL_DRY_RUN=true docker compose up -d
```
Le bouton « Envoyer » fonctionne de bout en bout mais n’envoie rien ; le serveur
journalise un `mail simulé pour <email>` par destinataire (jamais le contenu du
tirage). Idéale pour vérifier le tirage, l’interface et le compte rendu.

---

## Format CSV d’import

Colonnes : `name,email,exclusion,exclusion,exclusion,...` — le nombre
d’exclusions est variable par ligne, et **chaque exclusion est l’e-mail** de la
personne exclue.

Exemple (`examples/exemple.csv`) :

```csv
name,email,exclusion,exclusion,exclusion
bob,bob@home.net,,,
jerry,jerry@aol.com,,,
mom,mom@hotmail.org,,,
dad,dad@dad.org,,,
kid,kid@kid.com,mom@hotmail.org,dad@dad.org,bob@home.net
```

Ici `kid` ne peut offrir qu’à `jerry`. L’import **tolère** : une ligne
d’en-tête, un BOM UTF-8, les fins de ligne CRLF, le séparateur `;` en plus de
`,`, les espaces autour des valeurs, les lignes vides et la casse des e-mails.
Il **rejette** avec le numéro de ligne : un e-mail invalide, un e-mail en
double, une exclusion qui référence un e-mail inconnu.

> Le CSV est parsé côté navigateur pour pré-remplir le formulaire ; le serveur
> re-valide ensuite tout au tirage.

---

## Personnaliser le mail

Le contenu des mails n’est **pas** écrit en dur dans le code : il vient de
**templates Jinja** (syntaxe `{{ variable }}`, `{% if %}`, filtres, rendu via
[Nunjucks](https://mozilla.github.io/nunjucks/), compatible Jinja2). Un
template par défaut sobre, en français, est embarqué dans l’image — l’app
fonctionne sans rien monter. Tu peux en fournir un autre.

### Structure du dossier

Un template est un **dossier** contenant jusqu’à trois fichiers :

```
templates/default/
├── subject.txt.j2    # sujet (une seule ligne, sans retour à la ligne)
├── body.txt.j2       # version texte brut
└── body.html.j2      # version HTML (facultatif)
```

Le mail est envoyé en `multipart/alternative` (texte **et** HTML) quand
`body.html.j2` est présent ; s’il est absent, seul le texte est envoyé.

### Variables disponibles

Seules ces cinq variables sont exposées au template. **Un mail ne contient
jamais la liste des participants ni d’autres attributions** : uniquement le
tirage de son destinataire.

| Variable | Contenu |
|---|---|
| `event_name` | nom du Secret Santa |
| `budget` | budget/tarif saisi |
| `giver_name` | nom du destinataire du mail |
| `receiver_name` | nom de la personne à qui il doit offrir |
| `repo_url` | valeur de `REPO_URL` (facultatif à utiliser) |

### Exemple minimal d’un template personnalisé

`my-template/body.txt.j2` (le plus simple possible) :

```jinja
Bonjour {{ giver_name }},
Tu offres un cadeau à {{ receiver_name }}. Budget : {{ budget }}.
```

`my-template/subject.txt.j2` :

```jinja
Ton tirage Secret Santa « {{ event_name }} »
```

Un `my-template/body.html.j2` est facultatif (si absent, pas de version HTML).
Pour un HTML compatible clients mail : mise en page par tableaux, styles
inline, largeur ~600 px, aucune image ni police externe.

### Activer son propre template

Laisse `MAIL_TEMPLATE_DIR` vide (ou pointant vers le défaut) pour l’image. Pour
utiliser le tien, monte le dossier **en lecture seule** dans le conteneur et
change la variable :

```yaml
# docker-compose.yml (production) — décommenter :
    volumes:
      - ./my-template:/app/custom-template:ro
```

```env
# .env
MAIL_TEMPLATE_DIR=/app/custom-template
```

Le conteneur reste `read_only: true` ; le volume est monté `:ro`.

### Validation et sécurité des templates

- **Au démarrage**, chaque template est chargé, compilé et rendu une fois avec
  des données factices. Une erreur (fichier manquant, syntaxe Jinja invalide,
  variable inconnue) **empêche l’app de démarrer**, avec un message indiquant le
  fichier et la ligne.
- **Mode strict** : une variable inconnue est une **erreur**, pas une chaîne
  vide.
- Le **sujet** est nettoyé avant d’être un en-tête : tout retour à la ligne est
  supprimé (anti-injection d’en-tête) et sa longueur est bornée.
- **Autoescape** activé pour le HTML (un nom contenant `<script>` est échappé),
  désactivé pour texte/sujet (pas d’HTML, on ne veut pas d’`&amp;`).
- **Pas de `include`/`extends`/`import`** : un template doit rester autonome,
  seul le dossier `MAIL_TEMPLATE_DIR` est lu ; aucun accès au système de
  fichiers, aux imports ni à du code arbitraire depuis un template.
- Le template ne vient que de **l’opérateur** de l’instance : **aucune saisie
  web** ne peut fournir ou modifier un template.
- En `MAIL_DRY_RUN`, le rendu des templates est validé pour chaque destinataire
  (sans afficher le contenu rendu dans les logs).

---

## Algorithme de tirage

Chaque participant donne à exactement un autre et reçoit d’exactement un autre
(une permutation sans point fixe) en respectant les exclusions dirigées.
Implémentation en deux phases, toujours déterministe quant à la terminaison :

1. **Matching aléatoire** (RNG cryptographique) : on attribue à chaque
   donneur un destinataire parmi ceux encore « libres » ; si on est bloqué, on
   recule. Rapide dans les cas courants.
2. **Backtracking exhaustif** si la phase aléatoire n’y parvient pas : il
   explore l’espace entier, **prouve l’absence de solution**, et est borné par
   un timeout-garde-fou. Aucun « réessayer 1000 fois », aucune boucle infinie.

Un échange réciproque (A↔B) est autorisé sauf exclusion explicite. Des tests
unitaires couvrent : cas simple, le CSV d’exemple (`kid → jerry` systématique),
cas impossible, 3 participants, 50 participants avec exclusions, et la
vérification de l’absence de point fixe + du respect des exclusions sur de
nombreux tirages.

---

## Sécurité

La page est publique et envoie des e-mails : elle est durcie contre les abus
courants.

- **Anti-relais** : le tirage est conservé **uniquement côté serveur, en
  mémoire**, sous un identifiant aléatoire non devinable (32 octets), avec un
  TTL court, et **supprimé après un envoi complet**. Le client renvoie jamais la
  liste des attributions — seulement un `drawId` et, pour la relance, un
  sous-ensemble d’adresses qui doivent appartenir au tirage. La page ne peut
  donc pas servir de relais de spam arbitraire.
- **Templates de mail durcis** : le contenu des mails vient de templates
  Jinja/Nunjucks fournis par l’opérateur (pas par le formulaire), chargés et
  compilés **au démarrage** avec rendu de validation ; mode strict sur les
  variables (une variable inconnue = l’app refuse de démarrer), autoescape HTML,
  pas de `include`/`extends`/`import`, sujet nettoyé (CR/LF supprimés, longueur
  bornée) pour bloquer l’injection d’en-tête. Seul le tirage du destinataire est
  exposé au template — jamais la liste des participants.
- **Aucun stockage durable** : un redémarrage fait tout disparaître.
- **Ne pas logger les attributions** : les journaux ne contiennent que des
  événements techniques (et, en dry-run, l’adresse du destinataire, pas le
  contenu du tirage).
- **Anti-CSRF** : vérification stricte de l’en-tête `Origin` (doit correspondre
  à l’origine de `PUBLIC_URL`) sur les requêtes qui modifient l’état.
- **En-têtes de durcissement** : CSP stricte, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Permissions-Policy`,
  HSTS, `Cross-Origin-Resource-Policy/Opener-Policy`.
- **Cookies** : session `HttpOnly` + `SameSite=Strict` (+ `Secure` en HTTPS).
- **Limites** : nombre de participants (`MAX_PARTICIPANTS`), taille du body
  (200 Ko), limites de débit par IP (tirage & envoi), tentative de mot de
  passe limitée.
- **Honeypot** anti-bot (champ `website` caché) ; pas de captcha tiers.
- **Validation stricte côté serveur** de tous les champs (on ne se fie jamais au
  front).
- **`TRUST_PROXY`** : récupération de l’IP réelle derrière un reverse proxy.
- **Aucune ressource externe** : pas de CDN, pas de Google Fonts, pas
  d’analytics — tout est servi par l’app.

### Exposition publique & reverse proxy HTTPS

Si tu exposes l’instance à Internet, pense à :

- définir `ACCESS_PASSWORD` (un mot de passe fort) ;
- passer derrière un **reverse proxy TLS** (Traefik, Caddy, nginx) et mettre
  `TRUST_PROXY=true` ;
- mettre `PUBLIC_URL` sur l’URL publique `https://…` ;
- le Dockerfile et le compose fournissent un **exemple de labels Traefik** en
  commentaire (`docker-compose.yml`) ;
- garder le port publié uniquement pour un déploiement local.

---

## Développement local

Sans conteneur (Node ≥ 22) :

```bash
npm install
cp .env.example .env      # ajuste si besoin
MAIL_DRY_RUN=true npm run dev   # tsx watch src/server.ts
```

Scripts disponibles :

| Commande | Effet |
|---|---|
| `npm run dev` | Serveur en mode dev (watch, tsx). |
| `npm run build` | Compile le TypeScript (tsup) vers `dist/`. |
| `npm start` | Lance la version compilée (`node dist/server.js`). |
| `npm test` | Exécute les tests (vitest). |
| `npm run lint` | ESLint. |
| `npm run typecheck` | Vérification TypeScript. |

Conteneur local (build local + dry-run forcé) :

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build
```

---

## Conteneurisation & CI/CD

- **`Dockerfile`** multi-stage (base `node:22` alpine épinglée), image finale
  minimale : dépendances de prod uniquement, utilisateur non-root, `HEALTHCHECK`,
  `NODE_ENV=production`.
- **`docker-compose.yml`** production, lançable tel quel : image GHCR,
  `env_file`, `read_only` + `tmpfs`, `cap_drop: ALL`,
  `no-new-privileges`, limites de ressources, rotation de logs, healthcheck,
  exemple Traefik en commentaire.
- **`docker-compose.dev.yml`** : build local avec `MAIL_DRY_RUN=true`.
- **`.github/workflows/ci.yml`** : sur push/PR — install, lint, typecheck, tests,
  build.
- **`.github/workflows/docker.yml`** : sur push `main` et tags `v*` — build et
  push **multi-arch** (`linux/amd64`, `linux/arm64`) vers **GHCR**
  (`ghcr.io/…`), tags `latest`/`sha-…`/semver, cache GHA, via `GITHUB_TOKEN`
  (permissions `packages: write`). Sur PR : build seulement, **pas de push**.

---

## Choix (décisions prises, documentées ici)

- **Stack** : Node 22 + TypeScript + **Fastify** (plutôt qu’Express, plus
  léger, hooks pour les en-têtes/CSRF), `nodemailer`, `zod`, tests **vitest**,
  bundler **tsup**. Pas de base de données.
- **CSV** : parsé côté navigateur pour pré-remplir le formulaire ; le serveur
  re-valide au tirage (principe « ne pas se fier au front »). Le fichier
  d’exemple vit dans `examples/` et est servi en téléchargement (une seule
  source de vérité, aussi utilisée par les tests).
- **Session / anti-CSRF** : cookie `HttpOnly` + `SameSite=Strict` + vérification
  de `Origin`. Pas de token CSRF séparé : `SameSite=Strict` + `Origin` suffisent
  pour une page mono-origine et simplifient le tout.
- **Anti-relais** : le corps des mails est construit uniquement à partir du
  tirage stocké côté serveur ; le client ne fournit que `drawId` (+ sous-ensemble
  d’adresses validées) — jamais les attributions.
- **Templates de mail** : le contenu n’est pas codé mais vient de templates
  Jinja/Nunjucks (`MAIL_TEMPLATE_DIR`), embarqués par défaut et validés au
  démarrage (compilation + rendu factice, mode strict, anti-`include`,
  autoescape HTML, sujet nettoyé). Le template est lisible uniquement par
  l’opérateur, jamais modifiable depuis le web.
- **Port compose** : host = container = `$PORT` (pour que `ports` et `env_file`
  restent cohérents quel que soit le port choisi).

---

## License

[MIT](./LICENSE) — © nderousseaux.
