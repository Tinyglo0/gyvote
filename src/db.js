import { generateCode, normalizeCode } from './security.js';

export const SESSION_TTL_MS = 48 * 60 * 60 * 1000;

function cutoffIso() {
  return new Date(Date.now() - SESSION_TTL_MS).toISOString();
}

export function toPublicSession(session) {
  if (!session) return null;
  return {
    id: session.id,
    code: session.code,
    status: session.status,
    is_locked: Boolean(session.is_locked),
    created_at: session.created_at,
    voting_ends_at: session.voting_ends_at,
  };
}

export function remainingSeconds(session) {
  if (session.status !== 'voting' || !session.voting_ends_at) return null;
  const ms = new Date(session.voting_ends_at).getTime() - Date.now();
  return Math.max(0, Math.round(ms / 1000));
}

export async function getSessionByCode(db, code) {
  const clean = normalizeCode(code);
  if (!clean) return null;
  return await db
    .prepare('SELECT * FROM sessions WHERE code = ? AND created_at >= ?')
    .bind(clean, cutoffIso())
    .first();
}

export async function createSession(db) {
  const id = crypto.randomUUID();
  const hostSecret = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const cutoff = cutoffIso();

  let code = null;
  for (let i = 0; i < 5; i++) {
    const candidate = generateCode();
    const existing = await db
      .prepare('SELECT id, created_at FROM sessions WHERE code = ?')
      .bind(candidate)
      .first();
    if (!existing) {
      code = candidate;
      break;
    }
    if (existing.created_at < cutoff) {
      await deleteSessionCascade(db, existing.id);
      code = candidate;
      break;
    }
  }

  if (!code) {
    throw new Error('Impossible de générer un code de session unique');
  }

  await db
    .prepare(
      `INSERT INTO sessions (id, code, status, host_secret, is_locked, created_at)
       VALUES (?, ?, 'idle', ?, 0, ?)`
    )
    .bind(id, code, hostSecret, createdAt)
    .run();

  return { id, code, hostSecret, createdAt };
}

export async function getTally(db, sessionId) {
  const { results } = await db
    .prepare('SELECT choice, COUNT(*) AS count FROM votes WHERE session_id = ? GROUP BY choice')
    .bind(sessionId)
    .all();

  const counts = { pour: 0, contre: 0, abstention: 0 };
  for (const row of results || []) {
    if (counts[row.choice] !== undefined) {
      counts[row.choice] = Number(row.count);
    }
  }
  const total = counts.pour + counts.contre + counts.abstention;
  return { counts, total };
}

export async function getHistory(db, sessionId) {
  const { results } = await db
    .prepare(
      'SELECT numero, pour, contre, abstention, total FROM history WHERE session_id = ? ORDER BY numero ASC'
    )
    .bind(sessionId)
    .all();

  return (results || []).map((r) => ({
    numero: Number(r.numero),
    pour: Number(r.pour),
    contre: Number(r.contre),
    abstention: Number(r.abstention),
    total: Number(r.total),
  }));
}

export async function getHistoryCount(db, sessionId) {
  const row = await db
    .prepare('SELECT COUNT(*) AS count FROM history WHERE session_id = ?')
    .bind(sessionId)
    .first();
  return Number(row?.count || 0);
}

export async function hasVoterVoted(db, sessionId, voterId) {
  const row = await db
    .prepare('SELECT id FROM votes WHERE session_id = ? AND voter_id = ? LIMIT 1')
    .bind(sessionId, voterId)
    .first();
  return Boolean(row);
}

export async function insertVote(db, sessionId, voterId, choice) {
  const res = await db
    .prepare('INSERT OR IGNORE INTO votes (session_id, voter_id, choice) VALUES (?, ?, ?)')
    .bind(sessionId, voterId, choice)
    .run();
  return { alreadyVoted: (res.meta?.changes ?? 0) === 0 };
}

export async function updateSessionStatus(db, sessionId, status, votingEndsAtIso = null) {
  await db
    .prepare('UPDATE sessions SET status = ?, voting_ends_at = ? WHERE id = ?')
    .bind(status, votingEndsAtIso, sessionId)
    .run();
}

export async function updateSessionLock(db, sessionId, isLocked) {
  await db
    .prepare('UPDATE sessions SET is_locked = ? WHERE id = ?')
    .bind(isLocked ? 1 : 0, sessionId)
    .run();
}

export async function archiveAndResetSession(db, session, counts, total) {
  const stmts = [];
  if (total > 0 || session.status === 'results') {
    stmts.push(
      db
        .prepare(
          `INSERT INTO history (session_id, numero, pour, contre, abstention, total)
           SELECT ?, COALESCE(MAX(numero), 0) + 1, ?, ?, ?, ?
           FROM history WHERE session_id = ?`
        )
        .bind(session.id, counts.pour, counts.contre, counts.abstention, total, session.id)
    );
  }
  stmts.push(db.prepare('DELETE FROM votes WHERE session_id = ?').bind(session.id));
  stmts.push(
    db
      .prepare(`UPDATE sessions SET status = 'idle', voting_ends_at = NULL WHERE id = ?`)
      .bind(session.id)
  );
  await db.batch(stmts);
}

export async function deleteSessionCascade(db, sessionId) {
  await db.batch([
    db.prepare('DELETE FROM votes WHERE session_id = ?').bind(sessionId),
    db.prepare('DELETE FROM history WHERE session_id = ?').bind(sessionId),
    db.prepare('DELETE FROM sessions WHERE id = ?').bind(sessionId),
  ]);
}

export async function listExpiredSessions(db) {
  const { results } = await db
    .prepare('SELECT id, code FROM sessions WHERE created_at < ?')
    .bind(cutoffIso())
    .all();
  return results || [];
}
