'use strict';
// 切断・再接続・有効期限・時間切れのテスト。
// 自分でサーバーを子プロセスとして起動する（ポート 3101、
// 部屋の有効期限 8秒、再接続の猶予 3秒に短くしてある）。
// 使い方：node test/disconnect-test.js
const { spawn } = require('child_process');
const path = require('path');
const { T, sleep, legalMoves, countStones, check, finish } = require('./helpers');

const PORT = 3101;
const URL = 'ws://localhost:' + PORT;

(async () => {
  const serverPath = path.join(__dirname, '..', 'server.js');
  const child = spawn('node', [serverPath], {
    env: { ...process.env, PORT: String(PORT), ROOM_TTL_MS: '8000', RECONNECT_GRACE_MS: '3000' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server did not start')), 5000);
      child.stdout.on('data', (d) => {
        if (String(d).includes('listening')) { clearTimeout(timer); resolve(); }
      });
    });

    // ---- A. 部屋の有効期限：誰も入らない部屋は8秒で自動解散する ----
    const c = await new T('lonely', URL).connect();
    c.send({ type: 'create' });
    const created = await c.waitFor((m) => m.type === 'created');
    const expired = await c.waitFor((m) => m.type === 'room_closed', 12000);
    check(expired.reason === 'expired', '待機中の部屋は期限切れで自動解散する：' + created.code);
    c.close();

    // ---- B. 猶予内の再接続：切れても3秒以内に戻れば続けられる ----
    const a = await new T('host', URL).connect();
    const b = await new T('guest', URL).connect();
    a.send({ type: 'create' });
    const createdB = await a.waitFor((m) => m.type === 'created');
    const code = createdB.code;
    a.send({ type: 'set_rules', first: 'host', timeLimit: 30 });
    await a.waitFor((m) => m.type === 'rules');
    b.send({ type: 'join', code });
    await b.waitFor((m) => m.type === 'joined');
    await a.waitFor((m) => m.type === 'room' && m.seats.guest);
    a.send({ type: 'ready' });
    b.send({ type: 'ready' });
    const start = await a.waitFor((m) => m.type === 'start');
    await b.waitFor((m) => m.type === 'start');
    check(start.blackSeat === 'host' && start.turn === 1, '対局開始（ホストが黒）');

    const guestId = b.clientId; // 再接続には最初にもらった clientId を使う
    b.close();
    const disc = await a.waitFor((m) => m.type === 'opponent_disconnected');
    check(disc.seat === 'guest' && disc.graceMs === 3000, '相手の切断が伝わり、猶予は3秒');
    const b2 = await new T('guest-reconnected', URL).connect();
    b2.send({ type: 'reconnect', clientId: guestId, code });
    const rec = await b2.waitFor((m) => m.type === 'reconnected');
    check(rec.state === 'playing' && rec.board && rec.turn === 1, '猶予内に復帰できた（今の盤面が届く）');
    b2.clientId = guestId; // この先の再接続も、最初の clientId を使い続ける
    const reBack = await a.waitFor((m) => m.type === 'opponent_reconnected');
    check(reBack.seat === 'guest', '相手の復帰が伝わった');

    // 復帰後にホスト（黒）が着手し、復帰したゲストにも盤面が届く
    const movesB = legalMoves(rec.board, 1);
    a.send({ type: 'move', index: movesB[0] });
    const boardB2 = await b2.waitFor((m) => m.type === 'board');
    check(boardB2.board[movesB[0]] === 1, '復帰後の対局が続いている');

    // ---- C. 猶予切れ：戻らなければ切断した側の負け ----
    b2.close();
    await a.waitFor((m) => m.type === 'opponent_disconnected');
    const over = await a.waitFor((m) => m.type === 'gameover', 8000);
    check(over.reason === 'disconnect' && over.winner === 'host', '猶予を過ぎたら切断した側の負け');
    // 猶予切れのあとに戻っても、対局は終わっている（結果画面が見られる）
    const b3 = await new T('guest-late', URL).connect();
    b3.send({ type: 'reconnect', clientId: guestId, code });
    const recLate = await b3.waitFor((m) => m.type === 'reconnected');
    check(recLate.state === 'over', '猶予切れ後の復帰では対局は終わっている');
    b3.send({ type: 'leave' });
    const closedA = await a.waitFor((m) => m.type === 'room_closed');
    check(closedA.reason === 'opponent_left', '終局後の退出で部屋が解散する');
    a.close();
    b3.close();

    // ---- D. 時間切れ：30秒置かなければ石を置かずに相手のターンになる ----
    const a2 = await new T('host2', URL).connect();
    const b4 = await new T('guest2', URL).connect();
    a2.send({ type: 'create' });
    const createdD = await a2.waitFor((m) => m.type === 'created');
    a2.send({ type: 'set_rules', first: 'host', timeLimit: 30 });
    await a2.waitFor((m) => m.type === 'rules');
    b4.send({ type: 'join', code: createdD.code });
    await b4.waitFor((m) => m.type === 'joined');
    a2.send({ type: 'ready' });
    b4.send({ type: 'ready' });
    await a2.waitFor((m) => m.type === 'start');
    await b4.waitFor((m) => m.type === 'start');
    console.log('...時間切れを待っています（約30秒）...');
    const timeout = await a2.waitFor((m) => m.type === 'timeout', 40000);
    check(timeout.by === 'host', '時間切れが起きた（ホストの番で）');
    const boardAfter = await a2.waitFor((m) => m.type === 'board' && m.turn === 2);
    // b4 にも同じ盤面が届いているはずなので、古い方を先に消費しておく
    await b4.waitFor((m) => m.type === 'board' && m.turn === 2);
    const counts = countStones(boardAfter.board);
    check(counts.black === 2 && counts.white === 2, '時間切れでは石は置かれていない（2-2のまま）');
    check(boardAfter.turnSeat === 'guest', '時間切れで相手のターンになった');
    // 白が着手して対局が続く
    const wMoves = legalMoves(boardAfter.board, 2);
    b4.send({ type: 'move', index: wMoves[0] });
    const boardB4 = await b4.waitFor((m) => m.type === 'board' && m.turn === 1);
    check(boardB4.board[wMoves[0]] === 2, '時間切れのあとも対局が続く');
    a2.send({ type: 'leave' });
    b4.send({ type: 'leave' });
    await sleep(300);
    a2.close();
    b4.close();

    // ---- E. 投了で終わった同数の対局：再接続すると winner が返る ----
    // 終局後に切断（リロード）しても、猶予（3秒）のあいだ部屋が残り、
    // 戻ると終局時の勝者・理由・終局時刻が reconnected で返る。
    // 石数だけでは分からない（2-2の同数で投了＝ホストの勝ち）ため、winner が要る。
    const a3 = await new T('host3', URL).connect();
    const b5 = await new T('guest3', URL).connect();
    a3.send({ type: 'create' });
    const createdE = await a3.waitFor((m) => m.type === 'created');
    a3.send({ type: 'set_rules', first: 'host', timeLimit: 30 });
    await a3.waitFor((m) => m.type === 'rules');
    b5.send({ type: 'join', code: createdE.code });
    await b5.waitFor((m) => m.type === 'joined');
    a3.send({ type: 'ready' });
    b5.send({ type: 'ready' });
    await a3.waitFor((m) => m.type === 'start');
    await b5.waitFor((m) => m.type === 'start');
    b5.send({ type: 'resign' }); // 開始直後（2-2の同数）でゲストが投了
    const overE = await a3.waitFor((m) => m.type === 'gameover');
    check(overE.reason === 'resign' && overE.winner === 'host' && overE.black === 2 && overE.white === 2,
      '同数（2-2）で投了してもホストの勝ち');
    check(typeof overE.endedAt === 'number', 'gameover に終局時刻 endedAt が付く');
    const host3Id = a3.clientId;
    a3.close(); // 終局後の切断（リロードと同じ）。部屋は猶予のあいだ残る
    const a3r = await new T('host3-reconnected', URL).connect();
    a3r.send({ type: 'reconnect', clientId: host3Id, code: createdE.code });
    const recE = await a3r.waitFor((m) => m.type === 'reconnected');
    check(recE.state === 'over' && recE.winner === 'host', '終局後の再接続で winner（ホスト）が返る');
    check(recE.reason === 'resign', '終局後の再接続で reason（投了）が返る');
    check(recE.endedAt === overE.endedAt, '終局後の再接続で同じ endedAt が返る');
    check(recE.seat === 'host', '終局後の再接続で座席が返る');
    a3r.send({ type: 'leave' });
    const closedE = await b5.waitFor((m) => m.type === 'room_closed');
    check(closedE.reason === 'opponent_left', '終局後の退出で部屋が解散する');
    a3r.close();
    b5.close();

    // ---- F. 観戦者の猶予切れ：戻らなければ観戦席は消える ----
    const a4 = await new T('host4', URL).connect();
    const b6 = await new T('guest4', URL).connect();
    const s4 = await new T('spectator4', URL).connect();
    a4.send({ type: 'create' });
    const createdF = await a4.waitFor((m) => m.type === 'created');
    b6.send({ type: 'join', code: createdF.code });
    await b6.waitFor((m) => m.type === 'joined');
    a4.send({ type: 'ready' });
    b6.send({ type: 'ready' });
    await a4.waitFor((m) => m.type === 'start');
    await b6.waitFor((m) => m.type === 'start');
    s4.send({ type: 'spectate', code: createdF.code });
    await s4.waitFor((m) => m.type === 'spectating');
    const s4Id = s4.clientId;
    s4.close();
    console.log('...観戦者の猶予切れを待っています（約3秒）...');
    await sleep(4000);
    const s4r = await new T('spectator4-late', URL).connect();
    s4r.send({ type: 'reconnect', clientId: s4Id, code: createdF.code });
    const errF = await s4r.waitFor((m) => m.type === 'error');
    check(errF.message === 'not_in_room', '猶予を過ぎた観戦者の再接続は拒否される');
    a4.send({ type: 'leave' });
    b6.send({ type: 'leave' });
    await sleep(300);
    a4.close();
    b6.close();
    s4r.close();

    // finish() は process.exit() するので finally が動かない。
    // 子プロセスのサーバーをここで先に止める。
    child.kill();
    await sleep(200);
    finish();
  } finally {
    child.kill();
  }
})().catch((e) => {
  console.error('FAIL テスト中に例外：', e.message);
  process.exit(1);
});
