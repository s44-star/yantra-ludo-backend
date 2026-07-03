// gameLogic.js — Server-authoritative Ludo rules.
// Mirrors the tested client engine (boardPos/cellXY math) so server and
// client never disagree about where a token actually is.

const START_IDX = [0, 13, 26, 39];       // per-slot entry point on the 52-cell loop
const SAFE_IDX = [0, 13, 26, 39];         // colored start squares only (Yantra Ludo intensity rule)
const HOME_ENTRY_STEP = 51;               // step at which a token leaves the loop for its home run
const WIN_STEP = 56;                      // step at which a token reaches center (win)

function freshPlayerState(slot, isBot) {
  return {
    slot,
    isBot: !!isBot,
    tokens: [
      { step: -1, immune: false },
      { step: -1, immune: false },
      { step: -1, immune: false },
      { step: -1, immune: false }
    ]
  };
}

function boardPos(slot, step) {
  if (step <= 50) return (START_IDX[slot] + step) % 52;
  if (step <= 55) return 100 + (step - 51); // home run cell index
  return 200; // finished / center
}

function canMove(tokenStep, diceVal) {
  if (diceVal <= 0 || diceVal > 6) return false;
  if (tokenStep === WIN_STEP) return false; // already home
  if (tokenStep === -1) return diceVal === 6; // needs a 6 to leave yard
  return (tokenStep + diceVal) <= WIN_STEP; // can't overshoot center
}

function anyMovablePieces(player, diceVal) {
  return player.tokens.some(t => canMove(t.step, diceVal));
}

// Applies a validated move. Returns a result describing what happened,
// so the socket layer can broadcast a clean, honest event.
function applyMove(gameState, playerIndex, tokenIndex, diceVal) {
  const player = gameState.players[playerIndex];
  const token = player.tokens[tokenIndex];

  if (!canMove(token.step, diceVal)) {
    return { ok: false, reason: 'illegal_move' };
  }

  if (token.step === -1 && diceVal === 6) {
    token.step = 0;
    token.immune = false;
  } else {
    token.step += diceVal;
  }

  let captured = null;
  const bp = boardPos(player.slot, token.step);
  if (bp < 52 && bp >= 0 && !SAFE_IDX.includes(bp)) {
    for (let pi = 0; pi < gameState.players.length; pi++) {
      if (pi === playerIndex) continue;
      const opp = gameState.players[pi];
      for (let ti = 0; ti < opp.tokens.length; ti++) {
        const ot = opp.tokens[ti];
        if (ot.step >= 0 && ot.step <= 50 && !ot.immune && boardPos(opp.slot, ot.step) === bp) {
          ot.step = -1;
          captured = { playerIndex: pi, tokenIndex: ti };
        }
      }
    }
  }

  const reachedHome = token.step === WIN_STEP;
  const extraTurn = diceVal === 6 || !!captured || reachedHome;
  const wonGame = player.tokens.every(t => t.step === WIN_STEP);

  return {
    ok: true,
    playerIndex,
    tokenIndex,
    newStep: token.step,
    boardPos: bp,
    captured,
    reachedHome,
    extraTurn,
    wonGame
  };
}

function rollDice() {
  // Server-side RNG — the only trusted source of dice values.
  return 1 + Math.floor(Math.random() * 6);
}

module.exports = {
  START_IDX,
  SAFE_IDX,
  WIN_STEP,
  freshPlayerState,
  boardPos,
  canMove,
  anyMovablePieces,
  applyMove,
  rollDice
};
