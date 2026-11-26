import { createSession, deleteSessionCascade, listExpiredSessions } from './db.js';
import {
  isAllowedFetchMetadata,
  isAllowedWsOrigin,
  isValidVoterId,
  jsonResponse,
  normalizeCode,
  withSecurityHeaders,
} from './security.js';
import { SessionDurableObject } from './session-do.js';

export { SessionDurableObject };

const FETCH_METADATA_VARY = {
  Vary: 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site',
};

function getSessionStub(env, cleanCode) {
  const id = env.SESSION_DO.idFromName(cleanCode);
  return env.SESSION_DO.get(id);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    // --- Création d'une session (D1 + initialisation de l'alarme DO 48h) ---
    if (request.method === 'POST' && pathname === '/api/sessions') {
      if (!isAllowedFetchMetadata(request)) {
        return jsonResponse(
          { ok: false, error: 'Origine non autorisée' },
          403,
          FETCH_METADATA_VARY
        );
      }
      try {
        const session = await createSession(env.DB);
        const stub = getSessionStub(env, session.code);
        await stub.fetch('https://do.internal/internal/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code: session.code,
            createdAt: session.createdAt,
          }),
        });
        return jsonResponse(
          { ok: true, code: session.code, hostSecret: session.hostSecret },
          200,
          FETCH_METADATA_VARY
        );
      } catch (err) {
        console.error('POST /api/sessions', err);
        return jsonResponse(
          { ok: false, error: 'Erreur lors de la création de la session' },
          500,
          FETCH_METADATA_VARY
        );
      }
    }

    // --- Vérification d'accès participant depuis la page d'accueil ---
    const checkMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/check$/);
    if (request.method === 'POST' && checkMatch) {
      if (!isAllowedFetchMetadata(request)) {
        return jsonResponse(
          { ok: false, error: 'Origine non autorisée' },
          403,
          FETCH_METADATA_VARY
        );
      }
      const cleanCode = normalizeCode(decodeURIComponent(checkMatch[1]));
      if (!cleanCode) {
        return jsonResponse(
          { ok: false, error: 'Session introuvable' },
          200,
          FETCH_METADATA_VARY
        );
      }
      let body = {};
      try {
        body = await request.json();
      } catch {
        body = {};
      }
      const voterId = body?.voterId;
      if (!isValidVoterId(voterId)) {
        return jsonResponse(
          { ok: false, error: 'Identifiant votant invalide' },
          200,
          FETCH_METADATA_VARY
        );
      }
      try {
        const stub = getSessionStub(env, cleanCode);
        const doRes = await stub.fetch('https://do.internal/internal/check-voter', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: cleanCode, voterId }),
        });
        const data = await doRes.json();
        return jsonResponse(data, 200, FETCH_METADATA_VARY);
      } catch (err) {
        console.error('POST /api/sessions/:code/check', err);
        return jsonResponse(
          { ok: false, error: 'Erreur serveur' },
          500,
          FETCH_METADATA_VARY
        );
      }
    }

    // --- Connexion WebSocket temps réel vers le Durable Object de la session ---
    const wsMatch = pathname.match(/^\/ws\/([^/]+)$/);
    if (request.method === 'GET' && wsMatch) {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return withSecurityHeaders(new Response('Expected WebSocket', { status: 426 }));
      }
      if (!isAllowedWsOrigin(request)) {
        return withSecurityHeaders(new Response('Origin not allowed', { status: 403 }));
      }
      const cleanCode = normalizeCode(decodeURIComponent(wsMatch[1]));
      if (!cleanCode) {
        return withSecurityHeaders(new Response('Invalid session code', { status: 400 }));
      }
      const stub = getSessionStub(env, cleanCode);
      return stub.fetch(request);
    }

    // --- Lien court /CODE -> bulletin de vote ---
    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      /^\/([A-Z0-9]{4,10})$/i.test(pathname)
    ) {
      const voteUrl = new URL('/vote.html', request.url);
      const assetRes = await env.ASSETS.fetch(
        new Request(voteUrl, {
          method: request.method,
          headers: request.headers,
        })
      );
      return withSecurityHeaders(assetRes);
    }

    // --- Assets statiques ---
    const assetRes = await env.ASSETS.fetch(request);
    return withSecurityHeaders(assetRes);
  },

  async scheduled(_controller, env) {
    try {
      const expired = await listExpiredSessions(env.DB);
      for (const s of expired) {
        try {
          const stub = getSessionStub(env, s.code);
          await stub.fetch('https://do.internal/internal/expire', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sessionId: s.id }),
          });
        } catch (err) {
          console.error('scheduled DO expire', s.code, err);
          await deleteSessionCascade(env.DB, s.id);
        }
      }
    } catch (err) {
      console.error('scheduled cleanupExpiredSessions', err);
    }
  },
};
