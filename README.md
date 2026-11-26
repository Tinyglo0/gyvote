# vote-cdm - Application de Vote en Temps Réel

`vote-cdm` est une application web légère de vote interactif et en temps réel, conçue pour animer des séances, assemblées ou réunions.
Elle offre une interface d'administration pour piloter les votes (avec export PDF généré côté client via Typst WASM) et une interface simple pour les participants.

L'application fonctionne sur **Cloudflare Workers**, avec **Cloudflare D1** (SQLite) pour la persistance des sessions/votes/historiques et un **Durable Object** par session (API WebSocket Hibernation + SQLite embarqué) pour le temps réel.

---

## Développement local

Prérequis : Node.js v20+ et `wrangler` (installé globalement ou via `npx wrangler`).

```bash
# 1. Appliquer la migration D1 en local
npm run db:migrate:local

# 2. Démarrer le serveur de développement local (Worker + D1 + Durable Object + Assets)
npm run dev
```

L'application est ensuite accessible sur `http://localhost:8787`.

---

## Création de la base D1 et déploiement sur Cloudflare

1. **Créer la base de données D1 sur votre compte Cloudflare** :
   ```bash
   wrangler d1 create vote-cdm
   ```
2. **Renseigner le `database_id`** retourné par la commande dans [`wrangler.jsonc`](wrangler.jsonc) à la place de `00000000-0000-0000-0000-000000000000`.
3. **Appliquer la migration sur la base distante** :
   ```bash
   npm run db:migrate:remote
   ```
4. **Déployer le Worker et ses assets statiques** :
   ```bash
   npm run deploy
   ```

> **Note sur l'expiration des sessions** : chaque session est automatiquement supprimée **48 heures** après sa création via l'alarme du Durable Object (`alarm()`), complétée par un Cron Trigger horaire (`0 * * * *`) en filet de sécurité.

---

## Structure

- `wrangler.jsonc` — configuration Cloudflare Workers, Static Assets, D1, Durable Objects et Cron
- `migrations/0001_init.sql` — schéma D1 (`sessions`, `votes`, `history`)
- `src/worker.js` — point d'entrée Worker (`/api/*`, `/ws/:code`, route courte `/:code`, `scheduled`)
- `src/session-do.js` — `SessionDurableObject` (WebSocket Hibernation, présence, verrouillage, alarme 48h)
- `src/db.js` — requêtes préparées D1 et transactions `db.batch`
- `src/security.js` — en-têtes HTTP, Fetch Metadata, validation `Origin` WebSocket, `timingSafeEqual`
- `public/` — `index/host/vote.html`, `app.js` (`VoteSocket`), `style.css`, `_headers`, `vendor/qrcode.min.js`, `typ/` (templates Typst)
