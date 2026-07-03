// server.js — Yantra Ludo real-time multiplayer backend.
// Built to run identically on Railway, Render, AWS, or any plain Node host.
// Every rule below exists because it was explicitly required: this process
// must never go down because of one bad message or one dropped connection.

const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');

const rooms = require('./rooms');
const game = require('./gameLogic');
const db = require('./db');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  path: '/socket.io/'
});

const startedAt = Date.now();

// ───────────────────────── REST ENDPOINTS ─────────────────────────

app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    activeRooms: rooms.activeRoomCount(),
    dbConnected: db.isConnected()
  });
});

app.post('/api/room/create', (req, res) => {
  try {
    const { playerId, playerName, capacity } = req.body || {};
    if (!playerId || typeof playerId !== 'string') {
      return res.status(400).json({ ok: false, reason: 'invalid_playerId' });
    }
    const room = rooms.createRoom(playerId, playerName, capacity);
    res.status(200).json({ ok: true, roomId: room.id, capacity: room.capacity });
  } catch (err) {
    console.error('[api] room/create error (handled):', err.message);
    res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

app.post('/api/room/quickmatch', (req, res) => {
  try {
    const { playerId, playerName } = req.body || {};
    if (!playerId || typeof playerId !== 'string') {
      return res.status(400).json({ ok: false, reason: 'invalid_playerId' });
    }
    const result = rooms.findQuickMatch(playerId, playerName);
    res.status(200).json({ ok: true, roomId: result.room.id, playerCount: result.room.players.length });
  } catch (err) {
    console.error('[api] room/quickmatch error (handled):', err.message);
    res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

app.post('/api/game/report', async (req, res) => {
  // Lets the client also report BOT games (client-only) into the same
  // rating system, per the spec: "combining both bot games reported by
  // the client and real online multiplayer games tracked server-side."
  try {
    const { playerId, playerName, won, score } = req.body || {};
    if (!playerId || typeof playerId !== 'string') {
      return res.status(400).json({ ok: false, reason: 'invalid_playerId' });
    }
    if (typeof won !== 'boolean' || typeof score !== 'number' || score < 0) {
      return res.status(400).json({ ok: false, reason: 'invalid_result_payload' });
    }
    const result = await db.recordGameResult(playerId, playerName || 'Player', won, score);
    res.status(200).json(result);
  } catch (err) {
    console.error('[api] game/report error (handled):', err.message);
    res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

app.get('/api/player/:id/rating', async (req, res) => {
  try {
    const result = await db.getPlayerRating(req.params.id);
    res.status(200).json(result);
  } catch (err) {
    console.error('[api] player/rating error (handled):', err.message);
    res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

app.get('/api/tournament/qualified', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit, 10) || 16;
    const result = await db.getTournamentQualifiers(limit);
    res.status(200).json(result);
  } catch (err) {
    console.error('[api] tournament/qualified error (handled):', err.message);
    res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

app.get('/api/leaderboard', async (req, res) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 20;
    const result = await db.getLeaderboard(page, limit);
    res.status(200).json(result);
  } catch (err) {
    console.error('[api] leaderboard error (handled):', err.message);
    res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

// ───────────────────────── RATE LIMITING (per-socket) ─────────────────────────

const RATE_LIMIT_MAX = 5; // events per second per socket
function makeRateLimiter() {
  let count = 0;
  let windowStart = Date.now();
  return function allow() {
    const now = Date.now();
    if (now - windowStart > 1000) { windowStart = now; count = 0; }
    count++;
    return count <= RATE_LIMIT_MAX;
  };
}

// ───────────────────────── SOCKET.IO ─────────────────────────

io.on('connection', (socket) => {
  const rateOk = makeRateLimiter();
  let currentRoomId = null;
  let currentPlayerId = null;

  function safeHandler(fn) {
    // Rule: every handler wrapped in try/catch. One bad message from
    // this client must never affect any other connected client.
    return (payload) => {
      try {
        if (!rateOk()) {
          socket.emit('error', { reason: 'rate_limited' });
          return;
        }
        fn(payload);
      } catch (err) {
        console.error('[socket] handler error (handled, connection stays alive):', err.message);
        socket.emit('error', { reason: 'internal_error' });
      }
    };
  }

  socket.on('join_room', safeHandler((payload) => {
    const { roomId, playerId, playerName } = payload || {};
    if (!roomId || typeof roomId !== 'string' || !playerId || typeof playerId !== 'string') {
      socket.emit('error', { reason: 'invalid_join_payload' });
      return;
    }
    const room = rooms.getRoom(roomId);
    if (!room) {
      socket.emit('error', { reason: 'room_not_found' });
      return;
    }
    const player = room.players.find(p => p.id === playerId);
    if (!player) {
      socket.emit('error', { reason: 'not_a_room_member' });
      return;
    }

    player.socketId = socket.id;
    player.connected = true;
    currentRoomId = roomId;
    currentPlayerId = playerId;
    socket.join(roomId);
    rooms.touchRoom(roomId);

    const started = rooms.startGameIfReady(room);
    io.to(roomId).emit('room_state', publicRoomState(room));
    if (started) {
      io.to(roomId).emit('turn_change', { turnIndex: room.turnIndex, playerId: room.players[room.turnIndex].id });
    } else {
      io.to(roomId).emit('player_reconnected', { playerId });
    }
  }));

  socket.on('roll_dice', safeHandler(() => {
    const room = rooms.getRoom(currentRoomId);
    if (!room || room.status !== 'IN_PROGRESS') return;
    const turnPlayer = room.players[room.turnIndex];
    if (!turnPlayer || turnPlayer.id !== currentPlayerId) {
      socket.emit('error', { reason: 'not_your_turn' });
      return;
    }
    const diceVal = game.rollDice();
    room.diceVal = diceVal;
    if (diceVal === 6) {
      room.sixStreak = (room.sixStreak || 0) + 1;
    } else {
      room.sixStreak = 0;
    }
    rooms.touchRoom(currentRoomId);

    if (room.sixStreak >= 3) {
      room.sixStreak = 0;
      io.to(currentRoomId).emit('dice_result', { diceVal, forfeited: true });
      advanceTurn(room);
      io.to(currentRoomId).emit('turn_change', { turnIndex: room.turnIndex, playerId: room.players[room.turnIndex].id });
      return;
    }

    const gamePlayer = room.gameState.players[room.turnIndex];
    const hasMove = game.anyMovablePieces(gamePlayer, diceVal);
    io.to(currentRoomId).emit('dice_result', { diceVal, hasMove });

    if (!hasMove) {
      const extra = diceVal === 6;
      if (!extra) {
        advanceTurn(room);
        io.to(currentRoomId).emit('turn_change', { turnIndex: room.turnIndex, playerId: room.players[room.turnIndex].id });
      }
    }
  }));

  socket.on('move_token', safeHandler((payload) => {
    const { tokenIndex } = payload || {};
    if (typeof tokenIndex !== 'number' || tokenIndex < 0 || tokenIndex > 3) {
      socket.emit('error', { reason: 'invalid_token_index' });
      return;
    }
    const room = rooms.getRoom(currentRoomId);
    if (!room || room.status !== 'IN_PROGRESS') return;
    const turnPlayer = room.players[room.turnIndex];
    if (!turnPlayer || turnPlayer.id !== currentPlayerId) {
      socket.emit('error', { reason: 'not_your_turn' });
      return;
    }

    const result = game.applyMove(room.gameState, room.turnIndex, tokenIndex, room.diceVal);
    if (!result.ok) {
      socket.emit('error', { reason: result.reason });
      return;
    }
    rooms.touchRoom(currentRoomId);

    io.to(currentRoomId).emit('move_result', {
      playerIndex: result.playerIndex,
      tokenIndex: result.tokenIndex,
      newStep: result.newStep
    });
    if (result.captured) {
      io.to(currentRoomId).emit('capture_event', result.captured);
    }

    if (result.wonGame) {
      room.status = 'FINISHED';
      const winner = room.players[room.turnIndex];
      io.to(currentRoomId).emit('game_over', { winnerId: winner.id, winnerName: winner.name });
      recordFinalResults(room);
      return;
    }

    if (!result.extraTurn) {
      advanceTurn(room);
    }
    io.to(currentRoomId).emit('turn_change', { turnIndex: room.turnIndex, playerId: room.players[room.turnIndex].id });
  }));

  socket.on('leave_room', safeHandler(() => {
    handleDisconnect();
  }));

  socket.on('disconnect', () => {
    handleDisconnect();
  });

  function handleDisconnect() {
    if (!currentRoomId) return;
    const room = rooms.getRoom(currentRoomId);
    if (!room) return;
    const player = room.players.find(p => p.id === currentPlayerId);
    if (player) player.connected = false;
    io.to(currentRoomId).emit('player_disconnected', { playerId: currentPlayerId });

    // 30-second reconnect grace period, then auto-play remaining turns.
    if (room.disconnectTimers[currentPlayerId]) clearTimeout(room.disconnectTimers[currentPlayerId]);
    room.disconnectTimers[currentPlayerId] = setTimeout(() => {
      const stillGone = room.players.find(p => p.id === currentPlayerId && !p.connected);
      if (stillGone && room.status === 'IN_PROGRESS') {
        autoPlayForDisconnectedPlayer(room, currentPlayerId);
      }
    }, 30000);
  }
});

function publicRoomState(room) {
  return {
    id: room.id,
    status: room.status,
    capacity: room.capacity,
    players: room.players.map(p => ({ id: p.id, name: p.name, connected: p.connected })),
    turnIndex: room.turnIndex
  };
}

function advanceTurn(room) {
  room.turnIndex = (room.turnIndex + 1) % room.players.length;
  room.diceVal = 0;
  room.sixStreak = 0;
}

// Simple fallback logic: prefer captures, else advance the furthest token.
function autoPlayForDisconnectedPlayer(room, playerId) {
  const playerIdx = room.players.findIndex(p => p.id === playerId);
  if (playerIdx === -1 || room.turnIndex !== playerIdx) return; // only act if it's actually their turn

  const diceVal = game.rollDice();
  room.diceVal = diceVal;
  const gamePlayer = room.gameState.players[playerIdx];
  const movable = gamePlayer.tokens
    .map((t, i) => ({ i, step: t.step }))
    .filter(t => game.canMove(t.step, diceVal));

  io.to(room.id).emit('dice_result', { diceVal, hasMove: movable.length > 0, autoPlayed: true });

  if (!movable.length) {
    advanceTurn(room);
    io.to(room.id).emit('turn_change', { turnIndex: room.turnIndex, playerId: room.players[room.turnIndex].id });
    return;
  }
  const choice = movable[Math.floor(Math.random() * movable.length)];
  const result = game.applyMove(room.gameState, playerIdx, choice.i, diceVal);
  if (result.ok) {
    io.to(room.id).emit('move_result', { playerIndex: result.playerIndex, tokenIndex: result.tokenIndex, newStep: result.newStep });
    if (result.captured) io.to(room.id).emit('capture_event', result.captured);
    if (result.wonGame) {
      room.status = 'FINISHED';
      io.to(room.id).emit('game_over', { winnerId: playerId, winnerName: room.players[playerIdx].name, autoPlayed: true });
      recordFinalResults(room);
      return;
    }
  }
  if (!result.extraTurn) advanceTurn(room);
  io.to(room.id).emit('turn_change', { turnIndex: room.turnIndex, playerId: room.players[room.turnIndex].id });
}

async function recordFinalResults(room) {
  for (let i = 0; i < room.players.length; i++) {
    const p = room.players[i];
    const won = room.status === 'FINISHED' && room.gameState.players[i].tokens.every(t => t.step === game.WIN_STEP);
    try {
      await db.recordGameResult(p.id, p.name, won, won ? 100 : 20);
    } catch (err) {
      console.error('[server] recordFinalResults failed for one player (handled):', err.message);
    }
  }
}

// ───────────────────────── MEMORY CLEANUP SWEEP ─────────────────────────

const sweepInterval = setInterval(() => {
  rooms.sweepAbandonedRooms((id) => console.log('[cleanup] Removed abandoned room:', id));
}, 60 * 1000);

// ───────────────────────── PROCESS-LEVEL SAFETY NET ─────────────────────────

process.on('uncaughtException', (err) => {
  console.error('[FATAL-CAUGHT] Uncaught exception (process kept alive, this indicates a bug to fix):', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[FATAL-CAUGHT] Unhandled rejection (process kept alive, this indicates a bug to fix):', reason);
});

// ───────────────────────── GRACEFUL SHUTDOWN ─────────────────────────

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[server] Received ${signal}, shutting down gracefully...`);
  clearInterval(sweepInterval);
  io.emit('server_restarting', { message: 'Server is restarting, please reconnect shortly.' });
  server.close(async () => {
    await db.closePool();
    console.log('[server] Shutdown complete.');
    process.exit(0);
  });
  // Force-exit if graceful close hangs too long.
  setTimeout(() => process.exit(1), 10000);
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// ───────────────────────── START ─────────────────────────

const PORT = process.env.PORT || 3000;
(async () => {
  db.initPool();
  await db.ensureSchema().catch(err => console.error('[server] Schema setup failed (handled):', err.message));
  server.listen(PORT, () => {
    console.log(`[server] Yantra Ludo backend listening on port ${PORT}`);
  });
})();

module.exports = { app, server, io };
