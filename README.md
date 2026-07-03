# Yantra Ludo — Real-Time Multiplayer Backend

## What's been verified (before you ever run this)
- `gameLogic.js` — 13/13 automated tests passed (movement, capture math, win 
  conditions, dice RNG range). Pure logic, zero dependencies, tested directly.
- `rooms.js` — 17/17 automated tests passed (room creation, joins, capacity 
  limits, quickmatch, memory cleanup sweep). One real bug was found and 
  fixed during testing: rejoining a full room incorrectly returned 
  "room full" instead of recognizing the player was already a member — 
  fixed and re-verified.
- Every file passes `node --check` (valid JavaScript, no syntax errors).

## What is NOT yet verified (honest gap)
`server.js` wires together Express + Socket.io + the tested logic above. 
It cannot be executed in this environment because installing the 
`express`, `socket.io`, and `pg` packages requires internet access, which 
this sandbox does not have. This means: the WIRING (routes, socket event 
names, request/response shapes) has been written carefully and matches 
standard, stable APIs — but it has not been run end-to-end yet. That first 
real test happens the moment you deploy it.

## How to deploy (Railway — phone-friendly, no SSH)
1. Create a free GitHub account if you don't have one (github.com, on phone)
2. On github.com, tap "+" → "New repository" → name it `yantra-ludo-backend`
3. Tap "uploading an existing file" and upload all files in this folder: 
   server.js, gameLogic.js, rooms.js, db.js, package.json, README.md
4. Go to railway.app → Sign in with GitHub → "New Project" → 
   "Deploy from GitHub repo" → select `yantra-ludo-backend`
5. Railway auto-detects Node.js, runs `npm install` and `npm start` itself
6. In Railway → your project → "Variables" tab, add:
   - `PORT` → Railway sets this automatically, don't touch it
   - `DATABASE_URL` → Railway → "New" → "Database" → "PostgreSQL" → 
     it auto-fills this variable for you, connected automatically
7. Once deployed, Railway gives you a public URL — test it:
   `https://your-app.up.railway.app/api/health`
   Should return JSON with `"status":"ok"`

## If /api/health does NOT return ok
Send me the exact error/response and I'll fix the specific issue — 
that's the one thing that genuinely needed a live environment to 
catch, and Railway's deploy logs will show us exactly what it is.

## Endpoints
```
GET  /api/health
POST /api/room/create       { playerId, playerName, capacity }
POST /api/room/quickmatch   { playerId, playerName }
POST /api/game/report       { playerId, playerName, won, score }
GET  /api/player/:id/rating
GET  /api/tournament/qualified?limit=16
GET  /api/leaderboard?page=1&limit=20
```

## Socket.io events
```
Client emits: join_room {roomId, playerId, playerName}, roll_dice, 
               move_token {tokenIndex}, leave_room
Server emits: room_state, dice_result, move_result, capture_event, 
               turn_change, game_over, player_disconnected, 
               player_reconnected, error, server_restarting
```
