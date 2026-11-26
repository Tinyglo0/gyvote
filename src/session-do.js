import { DurableObject } from 'cloudflare:workers';
import {
  SESSION_TTL_MS,
  archiveAndResetSession,
  deleteSessionCascade,
  getHistory,
  getHistoryCount,
  getSessionByCode,
  getTally,
  hasVoterVoted,
  insertVote,
  remainingSeconds,
  toPublicSession,
  updateSessionLock,
  updateSessionStatus,
} from './db.js';
import {
  isValidHostSecret,
  isValidVoterId,
  normalizeCode,
  utf8ByteLength,
} from './security.js';

const MAX_MESSAGE_BYTES = 10_000; // 10 Ko max par message
const TALLY_PUSH_INTERVAL_MS = 200;
const UNAUTH_TIMEOUT_MS = 15_000;

export class SessionDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.tallyTimer = null;
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        'CREATE TABLE IF NOT EXISTS allowed_voters (voter_id TEXT PRIMARY KEY)'
      );
    });
  }

  isVoterAllowed(voterId) {
    const rows = this.ctx.storage.sql
      .exec('SELECT 1 FROM allowed_voters WHERE voter_id = ? LIMIT 1', voterId)
      .toArray();
    return rows.length > 0;
  }

  allowVoter(voterId) {
    this.ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO allowed_voters (voter_id) VALUES (?)',
      voterId
    );
  }

  getAttachment(ws) {
    try {
      const att = ws.deserializeAttachment();
      if (att && typeof att === 'object') {
        return {
          authenticated: Boolean(att.authenticated),
          role: att.role || null,
          voterId: att.voterId || null,
          code: att.code || null,
          connectedAt: Number(att.connectedAt || 0),
        };
      }
    } catch {
      // Fallback par défaut
    }
    return {
      authenticated: false,
      role: null,
      voterId: null,
      code: null,
      connectedAt: 0,
    };
  }

  getOnlineVoterCount(excludeWs = null) {
    let count = 0;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs || ws.readyState !== WebSocket.OPEN) continue;
      const att = this.getAttachment(ws);
      if (att.authenticated && att.role === 'voter') {
        count++;
      }
    }
    return count;
  }

  safeSend(ws, payload) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    } catch {
      // Ignorer les erreurs d'envoi sur un socket fermé
    }
  }

  sendAck(ws, id, data) {
    if (id !== undefined && id !== null) {
      this.safeSend(ws, { ack: id, data });
    }
  }

  broadcast(event, data, filterFn) {
    const sockets = this.ctx.getWebSockets();
    const serialized = JSON.stringify({ event, data });
    for (const ws of sockets) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (!filterFn(this.getAttachment(ws))) continue;
      try {
        ws.send(serialized);
      } catch {
        // Ignorer les erreurs d'envoi sur un socket fermé
      }
    }
  }

  broadcastToHosts(event, data) {
    this.broadcast(event, data, (att) => att.authenticated && att.role === 'host');
  }

  broadcastToVoters(event, data) {
    this.broadcast(event, data, (att) => att.authenticated && att.role === 'voter');
  }

  broadcastToAuthenticated(event, data) {
    this.broadcast(event, data, (att) => att.authenticated);
  }

  scheduleTallyUpdate(sessionId) {
    if (this.tallyTimer) return;
    this.tallyTimer = setTimeout(async () => {
      this.tallyTimer = null;
      try {
        const { counts, total } = await getTally(this.env.DB, sessionId);
        this.broadcastToHosts('results:update', { counts, total });
      } catch (err) {
        console.error('scheduleTallyUpdate', err);
      }
    }, TALLY_PUSH_INTERVAL_MS);
  }

  cancelTallyUpdate() {
    if (this.tallyTimer) {
      clearTimeout(this.tallyTimer);
      this.tallyTimer = null;
    }
  }

  async ensureExpiryAlarm(code, createdAtIso) {
    const storedCode = await this.ctx.storage.get('sessionCode');
    if (storedCode !== code) {
      await this.ctx.storage.put('sessionCode', code);
    }
    const existingAlarm = await this.ctx.storage.getAlarm();
    if (existingAlarm === null && createdAtIso) {
      const expiresAt = new Date(createdAtIso).getTime() + SESSION_TTL_MS;
      await this.ctx.storage.setAlarm(expiresAt);
    }
  }

  async cleanupAndCloseAll(reason) {
    this.cancelTallyUpdate();
    this.broadcastToAuthenticated('session-closed', { reason });
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(1000, reason);
      } catch {
        // Ignorer
      }
    }
    try {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    } catch {
      // Ignorer
    }
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/internal/init') {
      try {
        const body = await request.json();
        const code = normalizeCode(body?.code);
        if (!code || !body?.createdAt) {
          return Response.json({ ok: false }, { status: 400 });
        }
        await this.ensureExpiryAlarm(code, body.createdAt);
        return Response.json({ ok: true });
      } catch {
        return Response.json({ ok: false }, { status: 400 });
      }
    }

    if (request.method === 'POST' && url.pathname === '/internal/check-voter') {
      try {
        const body = await request.json();
        const code = normalizeCode(body?.code);
        const voterId = body?.voterId;
        if (!code) {
          return Response.json({ ok: false, error: 'Session introuvable' });
        }
        if (!isValidVoterId(voterId)) {
          return Response.json({ ok: false, error: 'Identifiant votant invalide' });
        }
        const session = await getSessionByCode(this.env.DB, code);
        if (!session) {
          return Response.json({ ok: false, error: 'Session introuvable' });
        }
        if (session.is_locked && !this.isVoterAllowed(voterId)) {
          const voted = await hasVoterVoted(this.env.DB, session.id, voterId);
          if (!voted) {
            return Response.json({
              ok: false,
              locked: true,
              error: 'Cette session est verrouillée. De nouveaux participants ne peuvent plus la rejoindre.',
            });
          }
        }
        return Response.json({ ok: true });
      } catch (err) {
        console.error('check-voter', err);
        return Response.json({ ok: false, error: 'Erreur serveur' }, { status: 500 });
      }
    }

    if (request.method === 'POST' && url.pathname === '/internal/expire') {
      try {
        const body = await request.json().catch(() => ({}));
        if (body?.sessionId) {
          await deleteSessionCascade(this.env.DB, body.sessionId);
        }
        await this.cleanupAndCloseAll('expired');
        return Response.json({ ok: true });
      } catch (err) {
        console.error('internal/expire', err);
        return Response.json({ ok: false }, { status: 500 });
      }
    }

    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const segments = url.pathname.split('/').filter(Boolean);
      const code = normalizeCode(segments[1]);
      if (!code) {
        return new Response('Invalid session code', { status: 400 });
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({
        authenticated: false,
        role: null,
        voterId: null,
        code,
        connectedAt: Date.now(),
      });

      setTimeout(() => {
        try {
          const att = this.getAttachment(server);
          if (!att.authenticated && server.readyState === WebSocket.OPEN) {
            server.close(4001, 'Authentication timeout');
          }
        } catch {
          // Ignorer
        }
      }, UNAUTH_TIMEOUT_MS);

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('Not found', { status: 404 });
  }

  async withHost(ws, id, data, fn) {
    try {
      const att = this.getAttachment(ws);
      if (!data.code || !data.hostSecret) {
        return this.sendAck(ws, id, { ok: false, error: 'Non autorisé' });
      }
      if (!att.authenticated || att.role !== 'host' || normalizeCode(data.code) !== att.code) {
        return this.sendAck(ws, id, { ok: false, error: 'Non autorisé' });
      }
      const session = await getSessionByCode(this.env.DB, att.code);
      if (!session || !isValidHostSecret(session.host_secret, data.hostSecret)) {
        return this.sendAck(ws, id, { ok: false, error: 'Non autorisé' });
      }
      return await fn(session);
    } catch (err) {
      console.error('withHost', err);
      return this.sendAck(ws, id, { ok: false, error: 'Erreur serveur' });
    }
  }

  async webSocketMessage(ws, message) {
    let msgId = null;
    try {
      if (typeof message !== 'string') {
        ws.close(1003, 'Text messages only');
        return;
      }
      if (utf8ByteLength(message) > MAX_MESSAGE_BYTES) {
        ws.close(1009, 'Message too large');
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(message);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object') return;

      msgId = parsed.id ?? null;
      const event = parsed.event;
      const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
      const att = this.getAttachment(ws);

      if (!att.authenticated && att.connectedAt && Date.now() - att.connectedAt > UNAUTH_TIMEOUT_MS) {
        ws.close(4001, 'Authentication timeout');
        return;
      }

      switch (event) {
        case 'join-as-host': {
          const requestedCode = normalizeCode(data.code);
          if (!requestedCode || requestedCode !== att.code) {
            return this.sendAck(ws, msgId, { ok: false, error: 'Lien invalide ou expiré' });
          }
          const session = await getSessionByCode(this.env.DB, att.code);
          if (!session || !isValidHostSecret(session.host_secret, data.hostSecret)) {
            return this.sendAck(ws, msgId, { ok: false, error: 'Lien invalide ou expiré' });
          }

          const wasVoter = att.authenticated && att.role === 'voter';
          ws.serializeAttachment({
            authenticated: true,
            role: 'host',
            voterId: null,
            code: session.code,
            connectedAt: att.connectedAt,
          });

          if (wasVoter) {
            this.broadcastToHosts('presence-updated', {
              onlineCount: this.getOnlineVoterCount(),
            });
          }

          await this.ensureExpiryAlarm(session.code, session.created_at);
          const [{ counts, total }, history] = await Promise.all([
            getTally(this.env.DB, session.id),
            getHistory(this.env.DB, session.id),
          ]);

          return this.sendAck(ws, msgId, {
            ok: true,
            session: toPublicSession(session),
            counts,
            total,
            history,
            onlineCount: this.getOnlineVoterCount(),
            remainingSeconds: remainingSeconds(session),
          });
        }

        case 'join-as-voter': {
          const { voterId } = data;
          if (!isValidVoterId(voterId)) {
            return this.sendAck(ws, msgId, { ok: false, error: 'Identifiant votant invalide' });
          }
          if (normalizeCode(data.code) !== att.code) {
            return this.sendAck(ws, msgId, { ok: false, error: 'Session introuvable' });
          }
          if (att.voterId && att.voterId !== voterId) {
            return this.sendAck(ws, msgId, {
              ok: false,
              error: 'Identifiant votant incohérent pour cette connexion',
            });
          }

          const session = await getSessionByCode(this.env.DB, att.code);
          if (!session) {
            return this.sendAck(ws, msgId, { ok: false, error: 'Session introuvable' });
          }

          const isAlreadyAllowed = this.isVoterAllowed(voterId);
          if (session.is_locked && !isAlreadyAllowed) {
            const voted = await hasVoterVoted(this.env.DB, session.id, voterId);
            if (!voted) {
              return this.sendAck(ws, msgId, {
                ok: false,
                locked: true,
                error: 'Cette session est verrouillée. De nouveaux participants ne peuvent plus la rejoindre.',
              });
            }
          }

          this.allowVoter(voterId);
          ws.serializeAttachment({
            authenticated: true,
            role: 'voter',
            voterId,
            code: session.code,
            connectedAt: att.connectedAt,
          });

          await this.ensureExpiryAlarm(session.code, session.created_at);

          const [hasVoted, historyCount, tally] = await Promise.all([
            hasVoterVoted(this.env.DB, session.id, voterId),
            getHistoryCount(this.env.DB, session.id),
            session.status === 'results'
              ? getTally(this.env.DB, session.id)
              : Promise.resolve({ counts: { pour: 0, contre: 0, abstention: 0 }, total: 0 }),
          ]);

          this.broadcastToHosts('presence-updated', {
            onlineCount: this.getOnlineVoterCount(),
          });

          return this.sendAck(ws, msgId, {
            ok: true,
            session: toPublicSession(session),
            hasVoted,
            counts: tally.counts,
            total: tally.total,
            itemNumber: historyCount + 1,
            remainingSeconds: remainingSeconds(session),
          });
        }

        case 'cast-vote': {
          const { voterId, choice } = data;
          if (!isValidVoterId(voterId)) {
            return this.sendAck(ws, msgId, { ok: false, error: 'Identifiant votant invalide' });
          }
          if (!att.authenticated || att.role !== 'voter' || att.voterId !== voterId) {
            return this.sendAck(ws, msgId, {
              ok: false,
              error: 'Connexion de vote non autorisée pour cet identifiant',
            });
          }
          if (!['pour', 'contre', 'abstention'].includes(choice)) {
            return this.sendAck(ws, msgId, { ok: false, error: 'Choix invalide' });
          }
          if (normalizeCode(data.code) !== att.code) {
            return this.sendAck(ws, msgId, { ok: false, error: 'Session introuvable' });
          }

          const session = await getSessionByCode(this.env.DB, att.code);
          if (!session) {
            return this.sendAck(ws, msgId, { ok: false, error: 'Session introuvable' });
          }
          if (session.is_locked && !this.isVoterAllowed(voterId)) {
            return this.sendAck(ws, msgId, {
              ok: false,
              locked: true,
              error: 'Cette session est verrouillée. De nouveaux participants ne peuvent plus la rejoindre.',
            });
          }
          if (!['voting', 'prolonged'].includes(session.status)) {
            return this.sendAck(ws, msgId, { ok: false, error: "Le vote n'est pas ouvert" });
          }
          if (session.status === 'voting' && session.voting_ends_at) {
            const deadlineMs = new Date(session.voting_ends_at).getTime();
            // Tolérance de 1,5s pour la latence réseau
            if (Date.now() > deadlineMs + 1500) {
              return this.sendAck(ws, msgId, {
                ok: false,
                error: 'Le temps imparti pour ce vote est écoulé',
              });
            }
          }

          const { alreadyVoted } = await insertVote(this.env.DB, session.id, voterId, choice);
          if (!alreadyVoted) {
            this.scheduleTallyUpdate(session.id);
          }
          return this.sendAck(ws, msgId, { ok: true, alreadyVoted });
        }

        case 'start-voting':
          return await this.withHost(ws, msgId, data, async (session) => {
            const secondsVal = Number(data.seconds) > 0 ? Number(data.seconds) : 15;
            const endsAtIso = new Date(Date.now() + secondsVal * 1000).toISOString();
            await updateSessionStatus(this.env.DB, session.id, 'voting', endsAtIso);
            this.broadcastToAuthenticated('session-updated', {
              status: 'voting',
              seconds: secondsVal,
            });
            return this.sendAck(ws, msgId, { ok: true });
          });

        case 'prolong-voting':
          return await this.withHost(ws, msgId, data, async (session) => {
            await updateSessionStatus(this.env.DB, session.id, 'prolonged', null);
            this.broadcastToAuthenticated('session-updated', { status: 'prolonged' });
            return this.sendAck(ws, msgId, { ok: true });
          });

        case 'stop-voting':
          return await this.withHost(ws, msgId, data, async (session) => {
            await updateSessionStatus(this.env.DB, session.id, 'stopped', null);
            this.broadcastToAuthenticated('session-updated', { status: 'stopped' });
            return this.sendAck(ws, msgId, { ok: true });
          });

        case 'show-results':
          return await this.withHost(ws, msgId, data, async (session) => {
            await updateSessionStatus(
              this.env.DB,
              session.id,
              'results',
              session.voting_ends_at ?? null
            );
            const { counts, total } = await getTally(this.env.DB, session.id);
            this.broadcastToAuthenticated('session-updated', {
              status: 'results',
              counts,
              total,
            });
            return this.sendAck(ws, msgId, { ok: true });
          });

        case 'new-item':
          return await this.withHost(ws, msgId, data, async (session) => {
            this.cancelTallyUpdate();
            const { counts, total } = await getTally(this.env.DB, session.id);
            await archiveAndResetSession(this.env.DB, session, counts, total);
            const history = await getHistory(this.env.DB, session.id);

            // L'hôte reçoit l'historique complet pour son affichage et l'export PDF
            this.broadcastToHosts('session-updated', {
              status: 'idle',
              reset: true,
              history,
            });
            // Les votants reçoivent uniquement le nouveau numéro de vote sans divulgation des résultats passés non publiés
            this.broadcastToVoters('session-updated', {
              status: 'idle',
              reset: true,
              itemNumber: history.length + 1,
            });
            return this.sendAck(ws, msgId, { ok: true });
          });

        case 'toggle-lock-session':
          return await this.withHost(ws, msgId, data, async (session) => {
            const nextLocked =
              data.locked !== undefined ? Boolean(data.locked) : !Boolean(session.is_locked);
            await updateSessionLock(this.env.DB, session.id, nextLocked);
            this.broadcastToHosts('session-lock-updated', { is_locked: nextLocked });
            return this.sendAck(ws, msgId, { ok: true, is_locked: nextLocked });
          });

        case 'close-session':
          return await this.withHost(ws, msgId, data, async (session) => {
            this.cancelTallyUpdate();
            await deleteSessionCascade(this.env.DB, session.id);
            this.sendAck(ws, msgId, { ok: true });
            await this.cleanupAndCloseAll('closed');
          });

        default:
          return this.sendAck(ws, msgId, { ok: false, error: 'Événement inconnu' });
      }
    } catch (err) {
      console.error('webSocketMessage', err);
      this.sendAck(ws, msgId, { ok: false, error: 'Erreur serveur' });
    }
  }

  async webSocketClose(ws) {
    const att = this.getAttachment(ws);
    if (att.authenticated && att.role === 'voter') {
      this.broadcastToHosts('presence-updated', {
        onlineCount: this.getOnlineVoterCount(ws),
      });
    }
  }

  async webSocketError(ws) {
    const att = this.getAttachment(ws);
    if (att.authenticated && att.role === 'voter') {
      this.broadcastToHosts('presence-updated', {
        onlineCount: this.getOnlineVoterCount(ws),
      });
    }
  }

  async alarm() {
    try {
      const code = await this.ctx.storage.get('sessionCode');
      if (code) {
        const row = await this.env.DB
          .prepare('SELECT id, created_at FROM sessions WHERE code = ?')
          .bind(code)
          .first();
        if (row) {
          const expiresAt = new Date(row.created_at).getTime() + SESSION_TTL_MS;
          if (Date.now() < expiresAt) {
            await this.ctx.storage.setAlarm(expiresAt);
            return;
          }
          await deleteSessionCascade(this.env.DB, row.id);
        }
      }
      await this.cleanupAndCloseAll('expired');
    } catch (err) {
      console.error('SessionDurableObject alarm', err);
    }
  }
}
