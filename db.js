// db.js — Postgres connection pool + ratings/tournament queries.
// Uses DATABASE_URL env var so this works identically on Railway, Render,
// AWS RDS, or anywhere else that provides a standard Postgres connection string.

const { Pool } = require('pg');

let pool = null;

function initPool() {
  if (!process.env.DATABASE_URL) {
    console.warn('[db] DATABASE_URL not set — ratings/tournament features disabled, game will still run.');
    return null;
  }
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false },
    max: 10, // connection pool cap — prevents pool exhaustion from crashing the process
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  });

  pool.on('error', (err) => {
    // A dropped idle connection must NEVER crash the whole process.
    console.error('[db] Unexpected pool error (handled, not fatal):', err.message);
  });

  return pool;
}

async function ensureSchema() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS player_ratings (
      player_id TEXT PRIMARY KEY,
      player_name TEXT NOT NULL,
      games_played INTEGER DEFAULT 0,
      wins INTEGER DEFAULT 0,
      rating_score NUMERIC DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS game_results (
      id BIGSERIAL PRIMARY KEY,
      player_id TEXT NOT NULL,
      won BOOLEAN NOT NULL,
      score NUMERIC DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
}

async function recordGameResult(playerId, playerName, won, score) {
  if (!pool) return { ok: false, reason: 'db_not_configured' };
  try {
    await pool.query(
      `INSERT INTO game_results (player_id, won, score) VALUES ($1, $2, $3)`,
      [playerId, won, score]
    );
    // Recompute rolling rating from last 20 games for this player.
    const { rows } = await pool.query(
      `SELECT won, score FROM game_results WHERE player_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [playerId]
    );
    const gamesPlayed = rows.length;
    const wins = rows.filter(r => r.won).length;
    const avgScore = gamesPlayed ? rows.reduce((s, r) => s + Number(r.score), 0) / gamesPlayed : 0;
    const ratingScore = (wins / Math.max(1, gamesPlayed)) * 100 + avgScore * 0.1;

    await pool.query(
      `INSERT INTO player_ratings (player_id, player_name, games_played, wins, rating_score, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (player_id) DO UPDATE SET
         player_name = EXCLUDED.player_name,
         games_played = EXCLUDED.games_played,
         wins = EXCLUDED.wins,
         rating_score = EXCLUDED.rating_score,
         updated_at = now()`,
      [playerId, playerName, gamesPlayed, wins, ratingScore]
    );
    return { ok: true, ratingScore, gamesPlayed, wins };
  } catch (err) {
    console.error('[db] recordGameResult failed (handled):', err.message);
    return { ok: false, reason: 'db_error' };
  }
}

async function getPlayerRating(playerId) {
  if (!pool) return { ok: false, reason: 'db_not_configured' };
  try {
    const { rows } = await pool.query(
      `SELECT player_id, player_name, games_played, wins, rating_score FROM player_ratings WHERE player_id = $1`,
      [playerId]
    );
    if (!rows.length) return { ok: true, ratingScore: 0, gamesPlayed: 0, wins: 0 };
    return { ok: true, ...rows[0] };
  } catch (err) {
    console.error('[db] getPlayerRating failed (handled):', err.message);
    return { ok: false, reason: 'db_error' };
  }
}

async function getTournamentQualifiers(limit) {
  if (!pool) return { ok: false, reason: 'db_not_configured' };
  const cappedLimit = Math.min(32, Math.max(1, limit || 16));
  try {
    const { rows } = await pool.query(
      `SELECT player_id, player_name, games_played, wins, rating_score
       FROM player_ratings
       WHERE games_played >= 3
       ORDER BY rating_score DESC
       LIMIT $1`,
      [cappedLimit]
    );
    return { ok: true, qualifiers: rows };
  } catch (err) {
    console.error('[db] getTournamentQualifiers failed (handled):', err.message);
    return { ok: false, reason: 'db_error' };
  }
}

async function getLeaderboard(page, limit) {
  if (!pool) return { ok: false, reason: 'db_not_configured' };
  const safeLimit = Math.min(50, Math.max(1, limit || 20));
  const safePage = Math.max(1, page || 1);
  const offset = (safePage - 1) * safeLimit;
  try {
    const { rows } = await pool.query(
      `SELECT player_id, player_name, games_played, wins, rating_score
       FROM player_ratings
       ORDER BY rating_score DESC
       LIMIT $1 OFFSET $2`,
      [safeLimit, offset]
    );
    return { ok: true, page: safePage, limit: safeLimit, results: rows };
  } catch (err) {
    console.error('[db] getLeaderboard failed (handled):', err.message);
    return { ok: false, reason: 'db_error' };
  }
}

function isConnected() {
  return !!pool;
}

async function closePool() {
  if (pool) await pool.end();
}

module.exports = {
  initPool,
  ensureSchema,
  recordGameResult,
  getPlayerRating,
  getTournamentQualifiers,
  getLeaderboard,
  isConnected,
  closePool
};
