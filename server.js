'use strict';
/**
 * とらのリバーシ オンラインたいせん用 WebSocket サーバー v0.1
 * 第1段階：プライベート部屋だけの最小版
 * 仕様：~/workspace/tora-reversi/オンライン設計書_v0.1.md
 *
 * 起動：node server.js （PORT / ROOM_TTL_MS / RECONNECT_GRACE_MS は環境変数で変更可）
 * 通信：JSON 形式の WebSocket メッセージ。プロトコルは README.md を見ること。
 */
const http = require('http');
const { randomUUID } = require('crypto');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT || 3000);
// 部屋の有効期限（待機中のみ。対戦中は解散しない）。既定10分。
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_MS || 10 * 60 * 1000);
// 再接続の猶予。既定15秒。
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS || 15 * 1000);
const TIME_LIMITS = [30, 60, 90, 120];
const PHRASES = ['よろしく！', 'ありがとう！', 'すごい！', 'もういちど！', 'がんばるね！', 'たのしいね！', 'おつかれさま！', 'また あそぼう！'];

/* ===== リバーシのルール（サーバー側で独立して実装） ===== */
const EMPTY = 0, BLACK = 1, WHITE = 2;
const DIRS = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
function opponent(color) { return color === BLACK ? WHITE : BLACK; }
function initialBoard() {
  const b = new Array(64).fill(EMPTY);
  b[27] = WHITE; b[28] = BLACK; b[35] = BLACK; b[36] = WHITE;
  return b;
}
function inBoard(r, c) { return r >= 0 && r < 8 && c >= 0 && c < 8; }
function flipsFor(board, idx, color) {
  if (board[idx] !== EMPTY) return [];
  const r = Math.floor(idx / 8), c = idx % 8, opp = opponent(color);
  const all = [];
  for (const [dr, dc] of DIRS) {
    const line = [];
    let nr = r + dr, nc = c + dc;
    while (inBoard(nr, nc) && board[nr * 8 + nc] === opp) {
      line.push(nr * 8 + nc); nr += dr; nc += dc;
    }
    if (line.length && inBoard(nr, nc) && board[nr * 8 + nc] === color) all.push(...line);
  }
  return all;
}
function legalMoves(board, color) {
  const moves = [];
  for (let i = 0; i < 64; i++) {
    if (board[i] === EMPTY) {
      const f = flipsFor(board, i, color);
      if (f.length) moves.push({ idx: i, flips: f });
    }
  }
  return moves;
}
function applyMove(board, move, color) {
  const next = board.slice();
  next[move.idx] = color;
  for (const i of move.flips) next[i] = color;
  return next;
}
function countStones(board) {
  let black = 0, white = 0;
  for (const v of board) { if (v === BLACK) black++; else if (v === WHITE) white++; }
  return { black, white, empty: 64 - black - white };
}

/* ===== 状態 ===== */
// rooms: code -> room
const rooms = new Map();
// clientsById: clientId -> client（再接続のために残す）
const clientsById = new Map();
// ws -> client
const clientsByWs = new Map();

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}
function send(ws, obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch (e) { /* 送れなければ無視 */ }
  }
}
function otherSeat(seat) { return seat === 'host' ? 'guest' : 'host'; }
function seatWs(room, seat) { return seat === 'host' ? room.hostWs : room.guestWs; }
function seatClientId(room, seat) { return seat === 'host' ? room.host : room.guest; }
function seatColor(room, seat) { return seat === room.blackSeat ? BLACK : WHITE; }
function colorSeat(room, color) { return color === BLACK ? room.blackSeat : otherSeat(room.blackSeat); }

function roomSnapshot(room) {
  return {
    code: room.code,
    name: room.name,
    isPrivate: room.isPrivate,
    state: room.state,
    seats: { host: !!room.host, guest: !!room.guest },
    connected: { host: !!(room.hostWs && room.hostWs.readyState === WebSocket.OPEN), guest: !!(room.guestWs && room.guestWs.readyState === WebSocket.OPEN) },
    rules: room.rules,
    ready: Array.from(room.ready),
    blackSeat: room.blackSeat,
    spectators: room.spectators.size,
    // 待機部屋の有効期限（クライアントが残り時間を表示する用）
    expiresAt: room.createdAt + ROOM_TTL_MS,
  };
}
function sendRoom(room) {
  const snap = { type: 'room', ...roomSnapshot(room) };
  send(room.hostWs, snap);
  send(room.guestWs, snap);
}
function broadcast(room, obj, exceptSeat) {
  if (exceptSeat !== 'host') send(room.hostWs, obj);
  if (exceptSeat !== 'guest') send(room.guestWs, obj);
  // 観戦者にも同じ内容を送る（盤面・まった・パス・時間切れ・終局など）
  for (const ws of room.spectators) send(ws, obj);
}

function clearTimer(t) { if (t) clearTimeout(t); }

/* ===== 部屋の生成と破棄 ===== */
function makeCode() {
  for (let i = 0; i < 20; i++) {
    const code = String(1000 + Math.floor(Math.random() * 9000));
    if (!rooms.has(code)) return code;
  }
  return String(1000 + Math.floor(Math.random() * 9000)) + String(Math.floor(Math.random() * 10));
}

/* 部屋の名前：最大10文字。空なら「みんなの へや」。制御文字は除く */
var MAX_ROOM_NAME = 10;
var DEFAULT_ROOM_NAME = 'みんなの へや';
function cleanRoomName(name) {
  var s = String(name || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim();
  if (!s) return DEFAULT_ROOM_NAME;
  return s.slice(0, MAX_ROOM_NAME);
}

/* 待機中の公開部屋（ゲスト待ち）を、待ちが長い順に並べる */
function publicWaitingRooms() {
  var list = [];
  for (const room of rooms.values()) {
    if (!room.isPrivate && room.state === 'waiting' && !room.guest) list.push(room);
  }
  list.sort(function (a, b) { return a.createdAt - b.createdAt; });
  return list;
}
/* 公開部屋の一覧（クライアントに見せる形）。id は部屋の内部番号で、表示はしない */
function publicRoomList(list) {
  return list.map(function (room) {
    return { id: room.code, name: room.name, timeLimit: room.rules.timeLimit, first: room.rules.first, expiresAt: room.createdAt + ROOM_TTL_MS };
  });
}

/* 部屋を作る（create / quick_match で共用）。作った部屋を返す */
function createRoom(ws, client, name, isPrivate) {
  const code = makeCode();
  const room = {
    code,
    name: cleanRoomName(name),
    isPrivate: !!isPrivate,
    createdAt: Date.now(),
    host: client.id, guest: null,
    hostWs: ws, guestWs: null,
    state: 'waiting',
    rules: { first: 'host', timeLimit: 60 },
    board: initialBoard(),
    turn: BLACK,
    blackSeat: 'host',
    ready: new Set(),
    rematch: new Set(),
    expiryTimer: null, turnTimer: null,
    disconnectTimers: { host: null, guest: null },
    deadline: null,
    lastMove: null,
    // まった用：各手の前の盤面（{ board, turn, lastMove }）と、座席ごとの使用回数
    history: [],
    undoUsed: { host: 0, guest: 0 },
    // 観戦者：ws の Set。着手・まった・パス・時間切れ・終局を対局者と同じく受け取る
    spectators: new Set(),
    // 観戦者の再接続用：clientId -> { ws, timer }。切断後15秒は席を保持する
    spectatorIds: new Map(),
    // 終局の記録：{ winner, reason, black, white, endedAt }。再接続時に返す
    gameover: null,
  };
  rooms.set(code, room);
  client.code = code;
  client.seat = 'host';
  scheduleExpiry(room);
  send(ws, { type: 'created', code, name: room.name, isPrivate: room.isPrivate });
  sendRoom(room);
  log('room created', code, room.isPrivate ? 'private' : 'public', room.name);
  return room;
}

/* 部屋に入る（join / join_public / quick_match で共用）。呼び出し側で待機中・空きを確認すること */
function joinRoom(ws, client, room) {
  room.guest = client.id;
  room.guestWs = ws;
  client.code = room.code;
  client.seat = 'guest';
  send(ws, { type: 'joined', code: room.code, name: room.name, isPrivate: room.isPrivate });
  sendRoom(room);
  log('joined', room.code, 'guest=' + client.id);
}

function deleteRoom(room) {
  clearTimer(room.expiryTimer);
  clearTimer(room.turnTimer);
  for (const seat of ['host', 'guest']) clearTimer(room.disconnectTimers[seat]);
  // 観戦者の再接続待ちタイマーも止める
  for (const rec of room.spectatorIds.values()) clearTimer(rec.timer);
  room.spectatorIds.clear();
  // 観戦者がいれば紐付けを外し、部屋がなくなったことを知らせる
  for (const ws of room.spectators) {
    const c = clientsByWs.get(ws);
    if (c) { c.code = null; c.seat = null; }
    send(ws, { type: 'room_closed', reason: 'room_deleted' });
  }
  room.spectators.clear();
  // 部屋がなくなったので、残っているプレイヤーの紐付けも外す。
  // 外さないと、解散した部屋に「もう入っている」と扱われてしまう。
  for (const id of [room.host, room.guest]) {
    const c = id && clientsById.get(id);
    if (c) { c.code = null; c.seat = null; }
  }
  rooms.delete(room.code);
  log('room deleted', room.code);
}

function scheduleExpiry(room) {
  clearTimer(room.expiryTimer);
  // 10分の期限は待機中の部屋だけ。対戦が始まったらタイマーは消す。
  room.expiryTimer = setTimeout(() => {
    if (room.state !== 'waiting') return;
    log('room expired', room.code);
    broadcast(room, { type: 'room_closed', reason: 'expired' });
    deleteRoom(room);
  }, ROOM_TTL_MS);
}

/* ===== 対局の進行 ===== */
function armTurnTimer(room) {
  clearTimer(room.turnTimer);
  room.deadline = Date.now() + room.rules.timeLimit * 1000;
  const turnColor = room.turn;
  room.turnTimer = setTimeout(() => onTurnTimeout(room, turnColor), room.rules.timeLimit * 1000);
}

function sendBoard(room, lastMove) {
  const counts = countStones(room.board);
  broadcast(room, {
    type: 'board',
    board: room.board,
    turn: room.turn,
    turnSeat: colorSeat(room, room.turn),
    lastMove: lastMove || null,
    black: counts.black,
    white: counts.white,
    deadline: room.deadline,
    timeLimit: room.rules.timeLimit,
  });
}

function endGame(room, reason, winnerSeat) {
  clearTimer(room.turnTimer);
  room.state = 'over';
  const counts = countStones(room.board);
  // 終局の記録を残す。再接続時に winner / reason / endedAt を返すため。
  room.gameover = {
    winner: winnerSeat || null,
    reason,
    black: counts.black,
    white: counts.white,
    endedAt: Date.now(),
  };
  broadcast(room, {
    type: 'gameover',
    winner: winnerSeat || null,
    black: counts.black,
    white: counts.white,
    reason,
    endedAt: room.gameover.endedAt,
  });
  log('gameover', room.code, 'reason=' + reason, 'winner=' + (winnerSeat || 'draw'));
}

// 着手のあと、相手に合法手がなければパス。両方なければ終局。
function advanceAfterMove(room) {
  const nextColor = opponent(room.turn);
  const nextMoves = legalMoves(room.board, nextColor);
  if (nextMoves.length > 0) {
    room.turn = nextColor;
    armTurnTimer(room);
    sendBoard(room, room.lastMove);
    return;
  }
  // 相手はパス
  const passSeat = colorSeat(room, nextColor);
  broadcast(room, { type: 'pass', by: passSeat, turnSeat: colorSeat(room, room.turn) });
  log('pass', room.code, 'by=' + passSeat);
  const myMoves = legalMoves(room.board, room.turn);
  if (myMoves.length === 0) {
    // 両方置けない＝終局
    const counts = countStones(room.board);
    const winner = counts.black > counts.white ? room.blackSeat
      : counts.white > counts.black ? otherSeat(room.blackSeat) : null;
    endGame(room, 'normal', winner);
    return;
  }
  // 同じ人のターンが続く（タイマーを掛け直す）
  armTurnTimer(room);
  sendBoard(room, room.lastMove);
}

function onTurnTimeout(room, turnColor) {
  if (room.state !== 'playing' || room.turn !== turnColor) return;
  const bySeat = colorSeat(room, turnColor);
  broadcast(room, { type: 'timeout', by: bySeat });
  log('timeout', room.code, 'by=' + bySeat);
  // 石を置かずに相手のターンになる（パスと同じ扱い）
  room.turn = opponent(turnColor);
  // 次の番の人に合法手がなければパス／終局の判定へ
  const nextMoves = legalMoves(room.board, room.turn);
  if (nextMoves.length > 0) {
    armTurnTimer(room);
    sendBoard(room, null);
    return;
  }
  const passSeat = colorSeat(room, room.turn);
  broadcast(room, { type: 'pass', by: passSeat, turnSeat: colorSeat(room, opponent(room.turn)) });
  room.turn = opponent(room.turn);
  const myMoves = legalMoves(room.board, room.turn);
  if (myMoves.length === 0) {
    const counts = countStones(room.board);
    const winner = counts.black > counts.white ? room.blackSeat
      : counts.white > counts.black ? otherSeat(room.blackSeat) : null;
    endGame(room, 'normal', winner);
    return;
  }
  armTurnTimer(room);
  sendBoard(room, null);
}

function startGame(room) {
  room.board = initialBoard();
  room.turn = BLACK;
  room.state = 'playing';
  room.gameover = null;
  room.ready.clear();
  room.rematch.clear();
  room.lastMove = null;
  room.history = [];
  room.undoUsed = { host: 0, guest: 0 };
  clearTimer(room.expiryTimer); // 対戦中は部屋の有効期限なし
  armTurnTimer(room);
  const counts = countStones(room.board);
  broadcast(room, {
    type: 'start',
    board: room.board,
    turn: room.turn,
    turnSeat: room.blackSeat,
    blackSeat: room.blackSeat,
    whiteSeat: otherSeat(room.blackSeat),
    black: counts.black,
    white: counts.white,
    timeLimit: room.rules.timeLimit,
    deadline: room.deadline,
    undoLeft: { host: 3, guest: 3 },
  });
  log('game start', room.code, 'black=' + room.blackSeat, 'timeLimit=' + room.rules.timeLimit);
}

/* ===== クライアントの処理 ===== */
function newClient(ws) {
  const client = { id: randomUUID(), ws, code: null, seat: null };
  clientsByWs.set(ws, client);
  clientsById.set(client.id, client);
  send(ws, { type: 'welcome', clientId: client.id });
  return client;
}

function getRoomFor(client) {
  if (!client.code) return null;
  return rooms.get(client.code) || null;
}

function detachClient(client, explicit) {
  const room = getRoomFor(client);
  if (!room) return;
  // 観戦者の切断・退出は対局に影響しない。タイマーも勝敗も触らない。
  if (client.seat === 'spectator') {
    if (explicit) {
      // 明示的な退出（leave）：すぐ抜ける
      room.spectators.delete(client.ws);
      const rec = room.spectatorIds.get(client.id);
      if (rec) { clearTimer(rec.timer); room.spectatorIds.delete(client.id); }
      client.code = null; client.seat = null;
    } else {
      // 切断：15秒の猶予のあいだ観戦席を保持し、同じ clientId での再接続を待つ
      const rec = room.spectatorIds.get(client.id);
      if (rec) {
        clearTimer(rec.timer);
        rec.timer = setTimeout(() => {
          room.spectators.delete(rec.ws);
          room.spectatorIds.delete(client.id);
          const c = clientsById.get(client.id);
          if (c) { c.code = null; c.seat = null; }
          log('spectator grace expired', room.code);
        }, RECONNECT_GRACE_MS);
      }
    }
    return;
  }
  const seat = client.seat;
  // 再接続で座席の ws が新しいものに差し替わっている場合、古い切断で消さない
  if (seat === 'host' && room.hostWs === client.ws) room.hostWs = null;
  if (seat === 'guest' && room.guestWs === client.ws) room.guestWs = null;
  // 座席の ws が残っている＝再接続済みで、この切断は古いソケットの遅延。何もしない。
  if ((seat === 'host' || seat === 'guest') && seatWs(room, seat)) return;
  if (room.state === 'waiting') {
    if (seat === 'host') {
      // ホストが抜けたら部屋は解散
      send(room.guestWs, { type: 'room_closed', reason: 'host_left' });
      deleteRoom(room);
    } else {
      // ゲストが抜けたらホストだけ残る
      room.guest = null;
      room.ready.delete('guest');
      client.code = null; client.seat = null;
      sendRoom(room);
    }
  } else if (room.state === 'playing') {
    // 切断を相手に知らせ、15秒の猶予タイマーを掛ける
    broadcast(room, { type: 'opponent_disconnected', seat, graceMs: RECONNECT_GRACE_MS });
    log('disconnected', room.code, seat, 'grace ' + RECONNECT_GRACE_MS + 'ms');
    clearTimer(room.disconnectTimers[seat]);
    room.disconnectTimers[seat] = setTimeout(() => {
      // まだ戻っていなければ切断した側の負け
      const wsNow = seatWs(room, seat);
      if (wsNow && wsNow.readyState === WebSocket.OPEN) return;
      if (room.state !== 'playing') return;
      log('reconnect grace expired', room.code, seat);
      endGame(room, 'disconnect', otherSeat(seat));
    }, RECONNECT_GRACE_MS);
  } else if (room.state === 'over') {
    if (explicit) {
      // 明示的な退出（タイトルへ等）：部屋はすぐ解散する
      const other = otherSeat(seat);
      send(seatWs(room, other), { type: 'room_closed', reason: 'opponent_left' });
      deleteRoom(room);
    } else {
      // 終局後の切断（リロード等）：15秒の猶予のあいだ部屋を残し、戻れば結果を見られる。
      // 猶予を過ぎたら部屋を解散し、残っている相手に知らせる。
      clearTimer(room.disconnectTimers[seat]);
      room.disconnectTimers[seat] = setTimeout(() => {
        if (!rooms.has(room.code) || room.state !== 'over') return;
        const wsNow = seatWs(room, seat);
        if (wsNow && wsNow.readyState === WebSocket.OPEN) return;
        const other = otherSeat(seat);
        send(seatWs(room, other), { type: 'room_closed', reason: 'opponent_left' });
        deleteRoom(room);
      }, RECONNECT_GRACE_MS);
    }
  }
}

function handleMessage(ws, client, msg) {
  if (typeof msg !== 'object' || msg === null || typeof msg.type !== 'string') {
    send(ws, { type: 'error', message: 'bad_message' });
    return;
  }
  // 観戦者は見るだけ。着手・まった・投了・再戦・定型文・ルール・かいしは送れない。
  // leave と list_playing だけは観戦中でも使える。
  if (client.seat === 'spectator' && msg.type !== 'leave' && msg.type !== 'list_playing') {
    send(ws, { type: 'error', message: 'spectator_not_allowed' });
    return;
  }
  switch (msg.type) {
    case 'create': {
      if (client.code) { send(ws, { type: 'error', message: 'already_in_room' }); return; }
      // isPrivate が送られてこない古いクライアントは、従来どおりプライベート部屋にする
      createRoom(ws, client, msg.name, msg.isPrivate !== false);
      return;
    }
    case 'join': {
      if (client.code) { send(ws, { type: 'error', message: 'already_in_room' }); return; }
      const code = String(msg.code || '');
      const room = rooms.get(code);
      if (!room) { send(ws, { type: 'error', message: 'room_not_found' }); return; }
      // 番号で入れるのはプライベート部屋だけ。公開部屋の番号は表示しない
      if (!room.isPrivate) { send(ws, { type: 'error', message: 'room_not_found' }); return; }
      if (room.state !== 'waiting') { send(ws, { type: 'error', message: 'game_already_started' }); return; }
      if (room.guest) { send(ws, { type: 'error', message: 'room_full' }); return; }
      joinRoom(ws, client, room);
      return;
    }
    case 'quick_match': {
      if (client.code) { send(ws, { type: 'error', message: 'already_in_room' }); return; }
      const waiting = publicWaitingRooms();
      if (waiting.length === 0) {
        // 公開部屋がなければ、自分がホストになって公開部屋を作って待つ
        createRoom(ws, client, '', false);
        return;
      }
      if (waiting.length === 1) {
        // 1つだけならそのまま入る
        joinRoom(ws, client, waiting[0]);
        return;
      }
      // 2つ以上なら一覧を送って選んでもらう
      send(ws, { type: 'public_rooms', rooms: publicRoomList(waiting) });
      return;
    }
    case 'list_public': {
      if (client.code) { send(ws, { type: 'error', message: 'already_in_room' }); return; }
      send(ws, { type: 'public_rooms', rooms: publicRoomList(publicWaitingRooms()) });
      return;
    }
    case 'join_public': {
      if (client.code) { send(ws, { type: 'error', message: 'already_in_room' }); return; }
      const id = String(msg.id || '');
      const room = rooms.get(id);
      if (!room || room.isPrivate) { send(ws, { type: 'error', message: 'room_not_found' }); return; }
      if (room.state !== 'waiting') { send(ws, { type: 'error', message: 'game_already_started' }); return; }
      if (room.guest) { send(ws, { type: 'error', message: 'room_full' }); return; }
      joinRoom(ws, client, room);
      return;
    }
    case 'spectate': {
      // 観戦：対戦中の部屋に観戦者として入る。盤面の今の状態を送る。
      if (client.code) { send(ws, { type: 'error', message: 'already_in_room' }); return; }
      const code = String(msg.code || '');
      const room = rooms.get(code);
      if (!room) { send(ws, { type: 'error', message: 'room_not_found' }); return; }
      if (room.state !== 'playing') { send(ws, { type: 'error', message: 'not_playing' }); return; }
      room.spectators.add(ws);
      room.spectatorIds.set(client.id, { ws, timer: null });
      client.code = room.code;
      client.seat = 'spectator';
      const counts = countStones(room.board);
      send(ws, {
        type: 'spectating',
        code: room.code,
        name: room.name,
        board: room.board,
        turn: room.turn,
        turnSeat: colorSeat(room, room.turn),
        lastMove: room.lastMove,
        black: counts.black,
        white: counts.white,
        deadline: room.deadline,
        timeLimit: room.rules.timeLimit,
      });
      // 対局者にも観戦者数が分かるよう、部屋の状態を送り直す
      sendRoom(room);
      log('spectate', room.code, 'spectators=' + room.spectators.size);
      return;
    }
    case 'list_playing': {
      // 対戦中の部屋の一覧。着手数 moveNo は (black+white)-4。
      const list = [];
      for (const room of rooms.values()) {
        if (room.state !== 'playing') continue;
        const counts = countStones(room.board);
        list.push({
          id: room.code,
          name: room.name,
          moveNo: counts.black + counts.white - 4,
          black: counts.black,
          white: counts.white,
        });
      }
      send(ws, { type: 'playing_rooms', rooms: list });
      return;
    }
    case 'set_rules': {
      const room = getRoomFor(client);
      if (!room || client.seat !== 'host') { send(ws, { type: 'error', message: 'not_host' }); return; }
      if (room.state !== 'waiting') { send(ws, { type: 'error', message: 'not_waiting' }); return; }
      const first = msg.first === 'guest' ? 'guest' : 'host';
      const timeLimit = TIME_LIMITS.includes(msg.timeLimit) ? msg.timeLimit : room.rules.timeLimit;
      room.rules = { first, timeLimit };
      room.blackSeat = first; // 先手＝黒。ホストが先手ならホストが黒。
      broadcast(room, { type: 'rules', rules: room.rules });
      sendRoom(room);
      log('rules set', room.code, JSON.stringify(room.rules));
      return;
    }
    case 'ready': {
      const room = getRoomFor(client);
      if (!room || room.state !== 'waiting') { send(ws, { type: 'error', message: 'not_waiting' }); return; }
      if (!room.host || !room.guest) { send(ws, { type: 'error', message: 'waiting_for_opponent' }); return; }
      room.ready.add(client.seat);
      broadcast(room, { type: 'ready_update', ready: Array.from(room.ready) });
      if (room.ready.has('host') && room.ready.has('guest')) startGame(room);
      return;
    }
    case 'move': {
      const room = getRoomFor(client);
      if (!room || room.state !== 'playing') { send(ws, { type: 'error', message: 'not_playing' }); return; }
      const myColor = seatColor(room, client.seat);
      if (myColor !== room.turn) { send(ws, { type: 'error', message: 'not_your_turn' }); return; }
      const idx = Number(msg.index);
      if (!Number.isInteger(idx) || idx < 0 || idx > 63) { send(ws, { type: 'error', message: 'bad_index' }); return; }
      const flips = flipsFor(room.board, idx, myColor);
      if (!flips.length) { send(ws, { type: 'error', message: 'illegal_move' }); return; }
      clearTimer(room.turnTimer);
      // まった用：着手前の盤面を履歴に残す
      room.history.push({ board: room.board.slice(), turn: room.turn, lastMove: room.lastMove });
      room.board = applyMove(room.board, { idx, flips }, myColor);
      room.lastMove = { index: idx, by: client.seat, flips };
      log('move', room.code, client.seat, 'idx=' + idx, 'flips=' + flips.length);
      advanceAfterMove(room);
      return;
    }
    case 'undo': {
      // まった（1局3回まで）。自分の最後の手の前に盤面を戻す（相手の返しも一緒に消える）。
      const room = getRoomFor(client);
      if (!room || room.state !== 'playing') { send(ws, { type: 'error', message: 'not_playing' }); return; }
      if (room.undoUsed[client.seat] >= 3) { send(ws, { type: 'error', message: 'undo_exhausted' }); return; }
      const myColor = seatColor(room, client.seat);
      // 自分の手番だった直近の履歴を探す（＝自分の最後の手の前）
      let snapIdx = -1;
      for (let i = room.history.length - 1; i >= 0; i--) {
        if (room.history[i].turn === myColor) { snapIdx = i; break; }
      }
      if (snapIdx < 0) { send(ws, { type: 'error', message: 'undo_not_available' }); return; }
      const snap = room.history[snapIdx];
      room.history = room.history.slice(0, snapIdx);
      room.board = snap.board.slice();
      room.turn = snap.turn;
      room.lastMove = snap.lastMove || null;
      room.undoUsed[client.seat]++;
      clearTimer(room.turnTimer);
      armTurnTimer(room);
      const counts = countStones(room.board);
      broadcast(room, {
        type: 'undo',
        by: client.seat,
        board: room.board,
        turn: room.turn,
        turnSeat: colorSeat(room, room.turn),
        lastMove: room.lastMove,
        black: counts.black,
        white: counts.white,
        deadline: room.deadline,
        timeLimit: room.rules.timeLimit,
        undoLeft: { host: 3 - room.undoUsed.host, guest: 3 - room.undoUsed.guest },
      });
      log('undo', room.code, client.seat, 'left=' + (3 - room.undoUsed[client.seat]));
      return;
    }
    case 'resign': {
      const room = getRoomFor(client);
      if (!room || room.state !== 'playing') { send(ws, { type: 'error', message: 'not_playing' }); return; }
      endGame(room, 'resign', otherSeat(client.seat));
      return;
    }
    case 'rematch': {
      const room = getRoomFor(client);
      if (!room || room.state !== 'over') { send(ws, { type: 'error', message: 'not_over' }); return; }
      if (room.rematch.has(client.seat)) return; // 二重押しは無視
      room.rematch.add(client.seat);
      // 相手が押したことを知らせる
      send(seatWs(room, otherSeat(client.seat)), { type: 'rematch', from: client.seat });
      if (room.rematch.has('host') && room.rematch.has('guest')) {
        broadcast(room, { type: 'rematch_ok' });
        startGame(room);
      }
      return;
    }
    case 'phrase': {
      const room = getRoomFor(client);
      if (!room) { send(ws, { type: 'error', message: 'not_in_room' }); return; }
      if (!PHRASES.includes(msg.text)) { send(ws, { type: 'error', message: 'invalid_phrase' }); return; }
      // 自由文は受け付けない。4つの定型文だけを相手に中継する。
      send(seatWs(room, otherSeat(client.seat)), { type: 'phrase', from: client.seat, text: msg.text });
      return;
    }
    case 'leave': {
      // 観戦者の退出は投了にならない。対局はそのまま続く。
      if (client.seat === 'spectator') {
        detachClient(client, true);
        return;
      }
      const room = getRoomFor(client);
      if (!room) { client.code = null; client.seat = null; return; }
      if (room.state === 'playing') {
        // 対戦中の退出は投了と同じ扱い
        endGame(room, 'resign', otherSeat(client.seat));
        detachClient(client, true);
        client.code = null; client.seat = null;
        return;
      }
      detachClient(client, true);
      client.code = null; client.seat = null;
      return;
    }
    case 'reconnect': {
      // { type:'reconnect', clientId, code }
      const old = clientsById.get(msg.clientId);
      const room = rooms.get(String(msg.code || ''));
      if (!old || !room) { send(ws, { type: 'error', message: 'room_not_found' }); return; }
      const seat = room.host === msg.clientId ? 'host'
        : room.guest === msg.clientId ? 'guest'
        : room.spectatorIds.has(msg.clientId) ? 'spectator' : null;
      if (!seat) { send(ws, { type: 'error', message: 'not_in_room' }); return; }
      // 猶予タイマーが残っていれば止める（対局中・終局後・観戦のどれでも）。
      // 猶予が切れて終局済みでも、部屋が残っていれば結果を見られる。
      if (seat === 'spectator') {
        const rec = room.spectatorIds.get(msg.clientId);
        if (rec) {
          clearTimer(rec.timer);
          room.spectators.delete(rec.ws);
          rec.ws = ws;
          rec.timer = null;
          room.spectators.add(ws);
        }
      } else {
        if (room.disconnectTimers[seat]) {
          clearTimer(room.disconnectTimers[seat]);
          room.disconnectTimers[seat] = null;
        }
      }
      // この接続を元の client として引き継ぐ（新規発行した仮の id は捨てる）。
      // こうしないと、復帰後の着手が「部屋にいない」と扱われてしまう。
      clientsById.delete(client.id);
      client.id = old.id;
      client.code = room.code;
      client.seat = seat;
      clientsById.set(client.id, client);
      if (seat === 'host') room.hostWs = ws; else if (seat === 'guest') room.guestWs = ws;
      const counts = countStones(room.board);
      const reconnected = {
        type: 'reconnected',
        ...roomSnapshot(room),
        seat,
        spectating: seat === 'spectator',
        board: room.board,
        turn: room.turn,
        turnSeat: room.state === 'playing' ? colorSeat(room, room.turn) : null,
        black: counts.black,
        white: counts.white,
        deadline: room.deadline,
        undoLeft: { host: 3 - room.undoUsed.host, guest: 3 - room.undoUsed.guest },
      };
      if (room.state === 'over' && room.gameover) {
        // 終局後の再接続：保存した勝者・理由・終局時刻を返す。
        // 石数から勝敗を推測すると、投了で終わった同数の対局がひきわけに見えてしまうため。
        reconnected.winner = room.gameover.winner;
        reconnected.reason = room.gameover.reason;
        reconnected.endedAt = room.gameover.endedAt;
      }
      send(ws, reconnected);
      if (seat !== 'spectator') broadcast(room, { type: 'opponent_reconnected', seat }, seat);
      log('reconnected', room.code, seat);
      return;
    }
    default:
      send(ws, { type: 'error', message: 'unknown_type' });
  }
}

/* ===== サーバー起動 ===== */
const httpServer = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', rooms: rooms.size }));
    return;
  }
  res.writeHead(404);
  res.end();
});
const wss = new WebSocket.Server({ server: httpServer });

wss.on('connection', (ws) => {
  const client = newClient(ws);
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch (e) {
      send(ws, { type: 'error', message: 'bad_json' });
      return;
    }
    try { handleMessage(ws, client, msg); } catch (e) {
      console.error('handler error', e);
      send(ws, { type: 'error', message: 'server_error' });
    }
  });
  ws.on('close', () => {
    // 再接続の場合は clientsById に残した client を再利用するため、
    // ここでは ws との紐付けだけ外す（client 自体は残す）。
    const cur = clientsByWs.get(ws);
    if (cur) {
      clientsByWs.delete(ws);
      // 再接続用の clientId は残す。ただし ws が古いままにならないよう、
      // detach は client オブジェクトで行う。
      detachClient(cur);
    }
  });
  ws.on('error', () => { /* close で処理する */ });
});

httpServer.listen(PORT, () => {
  log('tora-reversi server listening on port ' + PORT);
  log('room TTL ' + ROOM_TTL_MS + 'ms, reconnect grace ' + RECONNECT_GRACE_MS + 'ms');
});
