# Directives de Développement et Invariants de Sécurité — vote-cdm

Ce document définit les standards d'architecture, les frontières de confiance et les invariants de sécurité stricts que tout agent IA ou développeur doit respecter lors de l'ajout de fonctionnalités ou de la maintenance de ce dépôt.

---

## 1. Vue d'Ensemble de la Pile et Rôles

- **Plateforme Edge** : Cloudflare Workers (`src/worker.js`) + Workers Static Assets (`public/`, incluant `public/typ/`).
- **Temps réel** : Durable Object (`SessionDurableObject` dans `src/session-do.js`, une instance par code de session) utilisant l'API **WebSocket Hibernation** et un stockage SQLite embarqué (`new_sqlite_classes`).
- **Base de données** : Cloudflare D1 (`src/db.js`, SQLite managé avec requêtes préparées `db.prepare(...).bind(...)` et transactions `db.batch(...)`).
- **Client** : HTML5 / CSS3 / JavaScript natif (vanilla, sans bundler ni framework, `VoteSocket` natif dans `public/app.js`).
- **Composition PDF** : Typst compilé via WebAssembly dans le navigateur de l'organisateur (`public/host.js`).
- **Principaux et frontières de confiance** :
  1. *Visiteur anonyme* : Accès public à la page d'accueil et formulaire de saisie de code.
  2. *Votant* : Identifié par un identifiant persistant `voterId` stocké dans `localStorage`, rattaché à son WebSocket actif via `serializeAttachment()`.
  3. *Organisateur (Hôte)* : Détenteur du jeton de capacité `hostSecret` lui conférant le contrôle exclusif de la séance.

---

## 2. Invariants de Sécurité Obligatoires

### A. Durable Object et WebSocket (`src/session-do.js`, `src/security.js`)
1. **Protection contre le crash et limitation de taille (DoS)** :
   - Le traitement `webSocketMessage` doit obligatoirement être encapsulé dans un bloc `try / catch`.
   - Rejeter tout message non textuel ou dépassant `10 000` octets UTF-8 (`utf8ByteLength`).
   - Toujours normaliser la charge utile reçue :
     ```js
     const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
     ```
2. **Comparaison en temps constant de `hostSecret`** :
   - Ne jamais comparer `hostSecret` avec `==` ou `===`.
   - Utiliser obligatoirement `isValidHostSecret(session.host_secret, hostSecret)` reposant sur `crypto.subtle.timingSafeEqual` sur des tampons UTF-8 de même longueur.
3. **Authentification au premier message et expiration des sockets non authentifiés** :
   - Chaque WebSocket démarre non authentifié (`authenticated: false`, `role: null`, `voterId: null`).
   - Fermer automatiquement tout socket restant non authentifié après `UNAUTH_TIMEOUT_MS` (15 s).
4. **Contrôle d'échéance côté serveur (`voting_ends_at`)** :
   - Lors de l'enregistrement d'un vote (`cast-vote`), vérifier côté serveur que si `session.status === 'voting'` et `session.voting_ends_at` est défini, `Date.now() <= deadlineMs + 1500` (marge de tolérance réseau).
5. **Liaison du votant au socket actif** :
   - L'identifiant `voterId` doit être enregistré dans l'attachement WebSocket (`ws.serializeAttachment(...)`) dès `join-as-voter`.
   - Tout événement `cast-vote` doit valider `att.authenticated && att.role === 'voter' && att.voterId === voterId`.
6. **Isolation stricte des données et des rôles** :
   - Les résultats intermédiaires en direct (`results:update`) et l'historique complet des scrutins non publiés sont réservés aux sockets authentifiés `role === 'host'` (`broadcastToHosts`).
   - Les votants (`broadcastToVoters`) ne doivent recevoir que les résultats explicitement publiés par l'organisateur (`show-results`) et le numéro du vote courant (`itemNumber`).
   - La liste `allowed_voters` est persistée dans le SQLite interne du Durable Object pour survivre à l'hibernation.

### B. Sécurité Côté Client DOM (`public/`)
1. **Élimination des XSS DOM** :
   - Ne jamais injecter de variables issues de l'URL (`window.location.search`, `pathname`), du stockage local ou des messages WebSocket directement dans un puits HTML (`element.innerHTML`, `outerHTML`).
   - Utiliser `textContent`, `document.createElement()` ou `replaceChildren()`.
2. **Protection du secret organisateur (`hostSecret`) et du code session (`code`)** :
   - À la création de session ou à l'ouverture de `host.html`, stocker le code et le secret dans `sessionStorage` (`host_active_code` et `host_secret_${code}`) et effacer immédiatement les paramètres `?s=` et `?t=` via `window.history.replaceState`.
3. **Génération d'identifiants sécurisés** :
   - Utiliser `crypto.randomUUID()` ou `crypto.getRandomValues()` pour générer des identifiants votants et codes de session. Ne jamais utiliser `Math.random()` pour la sécurité ou l'entropie.
4. **Dépendances tierces (Typst & CDN)** :
   - Toujours épingler une version exacte et immuable sur les imports dynamiques distants (ex. `@myriaddreamin/typst.ts@0.7.0`).

### C. En-têtes HTTP, Fetch Metadata et Filtrage d'Origine (`src/worker.js`, `src/security.js`, `public/_headers`)
1. **En-têtes de sécurité obligatoires** :
   - Maintenir les en-têtes défensifs sur toutes les routes Worker (`withSecurityHeaders`) et statiques (`public/_headers`) :
     - `X-Frame-Options: DENY`
     - `Content-Security-Policy: frame-ancestors 'none'; base-uri 'self'; object-src 'none'`
     - `Referrer-Policy: no-referrer`
     - `X-Content-Type-Options: nosniff`
     - `Cross-Origin-Opener-Policy: same-origin-allow-popups`
     - `Cross-Origin-Resource-Policy: same-origin`
     - `Permissions-Policy: camera=(), geolocation=(), microphone=()`
2. **Filtrage d'origine WebSocket et Fetch Metadata** :
   - Sur `/ws/:code`, valider strictement l'en-tête `Origin` (`isAllowedWsOrigin`) : rejeter avec HTTP `403` si l'en-tête est absent ou ne correspond pas à l'origine du Worker.
   - Sur `/api/*`, valider `Sec-Fetch-Site` (`isAllowedFetchMetadata`) avec `Vary: Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site`.

### D. Base de Données Cloudflare D1 (`src/db.js`, `migrations/0001_init.sql`)
1. **Requêtes paramétrées obligatoires** :
   - Toujours utiliser les requêtes préparées D1 : `db.prepare('SELECT ... WHERE id = ?').bind(val)`.
   - Ne jamais concaténer de chaînes dans une requête SQL.
2. **Intégrité et atomicité** :
   - Respecter les contraintes `UNIQUE (session_id, voter_id)` et `UNIQUE (session_id, numero)`.
   - Utiliser `db.batch([...])` pour les opérations multi-tables (`archiveAndResetSession`, `deleteSessionCascade`).

### E. Scripts Système et Déploiement (`scripts/`)
1. **Zéro injection shell** :
   - Ne jamais utiliser `child_process.execSync` avec une chaîne de commande concaténée.
   - Utiliser exclusivement `execFileSync(binary, [args...])` sans invoquer de sous-shell `/bin/sh`.

---

## 3. Workflow Git et Règles d'Engagement

1. **Aucun commit automatique** :
   - Ne jamais exécuter `git commit` ou modifier l'historique Git de sa propre initiative.
   - Attendre systématiquement la consigne explicite et formelle de l'utilisateur avant de valider un commit.
