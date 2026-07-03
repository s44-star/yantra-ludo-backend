// rooms.js — In-memory room management.
// Rooms live in a Map, not a database — game state doesn't need to survive
// a server restart, only the final result does (that goes to Postgres via db.js).

const { freshPlayerState } = require('./gameLogic');

const rooms = new Map(); // roomId -> room object
const ABANDONED_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes, matches spec

function makeRoomId() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

function createRoom(hostPlayerId, hostName, capacity) {
  capacity = (capacity === 3 || capacity === 4) ? capacity : 2;
  const roomId = makeRoomId();
  const room = {
    id: roomId,
    capacity,
    status: 'WAITING', // WAITING | IN_PROGRESS | FINISHED
    players: [{ id: hostPlayerId, name: hostName || 'Player', socketId: null, connected: false }],
    gameState: null,
    turnIndex: 0,
    diceVal: 0,
    sixStreak: 0,
    lastActivity: Date.now(),
    disconnectTimers: {}
  };
  rooms.set(roomId, room);
  return room;
}

function joinRoom(roomId, playerId, playerName) {
  const room = rooms.get(roomId);
  if (!room) return { ok: false, reason: 'room_not_found' };
  if (room.status !== 'WAITING') return { ok: false, reason: 'room_not_joinable' };
  if (room.players.some(p => p.id === playerId)) return { ok: true, room }; // already in room, idempotent — check BEFORE capacity
  if (room.players.length >= room.capacity) return { ok: false, reason: 'room_full' };

  room.players.push({ id: playerId, name: playerName || 'Player', socketId: null, connected: false });
  room.lastActivity = Date.now();
  return { ok: true, room };
}

function findQuickMatch(playerId, playerName) {
  for (const room of rooms.values()) {
    if (room.status === 'WAITING' && room.players.length < room.capacity && !room.players.some(p => p.id === playerId)) {
      return joinRoom(room.id, playerId, playerName);
    }
  }
  // none open — create a fresh 2-player room to wait in
  const room = createRoom(playerId, playerName, 2);
  return { ok: true, room };
}

function startGameIfReady(room) {
  if (room.status !== 'WAITING') return false;
  if (room.players.length < 2) return false;

  const slots = room.capacity === 2 ? [0, 2] : room.capacity === 3 ? [0, 1, 2] : [0, 1, 2, 3];
  room.gameState = {
    players: room.players.map((p, i) => freshPlayerState(slots[i], false))
  };
  room.turnIndex = 0;
  room.diceVal = 0;
  room.sixStreak = 0;
  room.status = 'IN_PROGRESS';
  room.lastActivity = Date.now();
  return true;
}

function getRoom(roomId) {
  return rooms.get(roomId) || null;
}

function touchRoom(roomId) {
  const room = rooms.get(roomId);
  if (room) room.lastActivity = Date.now();
}

function removeRoom(roomId) {
  rooms.delete(roomId);
}

// Memory leak prevention — sweep abandoned rooms periodically.
function sweepAbandonedRooms(onSweep) {
  const now = Date.now();
  for (const [id, room] of rooms.entries()) {
    const allDisconnected = room.players.every(p => !p.connected);
    const idle = (now - room.lastActivity) > ABANDONED_TIMEOUT_MS;
    if (allDisconnected && idle) {
      rooms.delete(id);
      if (onSweep) onSweep(id);
    }
  }
}

function activeRoomCount() {
  return rooms.size;
}

module.exports = {
  createRoom,
  joinRoom,
  findQuickMatch,
  startGameIfReady,
  getRoom,
  touchRoom,
  removeRoom,
  sweepAbandonedRooms,
  activeRoomCount
};
