'use strict';
// テスト用の小さな WebSocket クライアントと、合法手の計算（テスト側の確認用）。
const WebSocket = require('ws');

const URL = process.env.SERVER_URL || 'ws://localhost:3000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- リバーシの合法手（テスト側の期待値計算用。サーバーとは別実装） ---
const DIRS = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
function flipsFor(board, idx, color) {
  if (board[idx] !== 0) return [];
  const r = Math.floor(idx / 8), c = idx % 8, opp = color === 1 ? 2 : 1;
  const all = [];
  for (const [dr, dc] of DIRS) {
    const line = [];
    let nr = r + dr, nc = c + dc;
    while (nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && board[nr * 8 + nc] === opp) {
      line.push(nr * 8 + nc); nr += dr; nc += dc;
    }
    if (line.length && nr >= 0 && nr < 8 && nc >= 0 && nc < 8 && board[nr * 8 + nc] === color) all.push(...line);
  }
  return all;
}
function legalMoves(board, color) {
  const out = [];
  for (let i = 0; i < 64; i++) {
    if (board[i] === 0 && flipsFor(board, i, color).length) out.push(i);
  }
  return out;
}
function countStones(board) {
  let black = 0, white = 0;
  for (const v of board) { if (v === 1) black++; else if (v === 2) white++; }
  return { black, white };
}

class T {
  constructor(name, url) {
    this.name = name;
    this.url = url || URL;
    this.ws = null;
    this.clientId = null;
    this.inbox = [];   // まだ誰も待っていないメッセージ
    this.waiters = [];  // { pred, resolve, timer }
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.on('message', (data) => {
        let msg;
        try { msg = JSON.parse(String(data)); } catch { return; }
        if (msg.type === 'welcome') this.clientId = msg.clientId;
        // 待っている人がいればそちらへ、なければ inbox へ
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          const w = this.waiters[i];
          if (w.pred(msg)) {
            this.waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(msg);
            return;
          }
        }
        this.inbox.push(msg);
      });
      this.ws.on('error', (e) => reject(e));
      this.waitFor((m) => m.type === 'welcome', 5000).then(() => resolve(this), reject);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
  // 条件に合うメッセージを1つ取り出す（来ていなければ待つ）
  waitFor(pred, timeoutMs = 8000) {
    for (let i = 0; i < this.inbox.length; i++) {
      if (pred(this.inbox[i])) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const w = { pred, resolve, timer: null };
      w.timer = setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(this.name + ': timeout waiting for message'));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }
  has(pred) { return this.inbox.some(pred); }
}

// テスト結果の集計
const results = [];
function check(cond, label) {
  results.push({ ok: !!cond, label });
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + label);
  return !!cond;
}
function finish() {
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} passed`);
  if (bad.length) {
    console.log('failed:');
    for (const r of bad) console.log('  - ' + r.label);
    process.exit(1);
  }
  process.exit(0);
}

module.exports = { T, sleep, legalMoves, flipsFor, countStones, check, finish, URL };
