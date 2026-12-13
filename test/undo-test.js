'use strict';
// まった（undo）のテスト：着手→まった→盤面が戻る、3回まで、4回目は拒否、
// 手がないときは拒否、相手にも undo が届く
// 使い方：サーバーを起動してから実行する
//   node server.js            （別ターミナルで）
//   SERVER_URL=ws://localhost:3000 node test/undo-test.js
const { T, sleep, legalMoves, countStones, check, finish } = require('./helpers');

(async () => {
  const a = await new T('host').connect();
  const b = await new T('guest').connect();

  a.send({ type: 'create' });
  const created = await a.waitFor((m) => m.type === 'created');
  const code = created.code;
  b.send({ type: 'join', code });
  await b.waitFor((m) => m.type === 'joined');
  await a.waitFor((m) => m.type === 'room' && m.seats.guest);

  // ホスト先手・持ち時間120秒（タイムアウトを避ける）
  a.send({ type: 'set_rules', first: 'host', timeLimit: 120 });
  await a.waitFor((m) => m.type === 'rules');
  a.send({ type: 'ready' });
  await a.waitFor((m) => m.type === 'ready_update');
  b.send({ type: 'ready' });
  const startA = await a.waitFor((m) => m.type === 'start');
  await b.waitFor((m) => m.type === 'start');
  check(startA.turn === 1 && startA.blackSeat === 'host', 'ホスト先手で開始');
  check(startA.undoLeft && startA.undoLeft.host === 3 && startA.undoLeft.guest === 3, '開始時のまった残りは両方3回');

  // 手がないうちのまったは拒否される
  a.send({ type: 'undo' });
  const err0 = await a.waitFor((m) => m.type === 'error');
  check(err0.message === 'undo_not_available', '手がないときのまったは拒否される');

  // 1手目：ホスト（黒）が打つ。合法手のうち1つを選ぶ
  let board = startA.board.slice();
  const mv1 = legalMoves(board, 1)[0];
  a.send({ type: 'move', index: mv1 });
  const b1 = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  check(b1.turn === 2, '1手目で白の番になった');
  board = b1.board.slice();

  // 2手目：ゲスト（白）が打つ
  const mv2 = legalMoves(board, 2)[0];
  b.send({ type: 'move', index: mv2 });
  const b2 = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  check(b2.turn === 1, '2手目で黒の番になった');
  const boardAfter2 = b2.board.slice();

  // 3手目：ホスト（黒）が打つ
  const mv3 = legalMoves(b2.board, 1)[0];
  a.send({ type: 'move', index: mv3 });
  const b3 = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  check(b3.turn === 2, '3手目で白の番になった');

  // ホストがまった：自分の最後の手（3手目）の前に戻る＝2手目の後の盤面
  a.send({ type: 'undo' });
  const u1a = await a.waitFor((m) => m.type === 'undo');
  const u1b = await b.waitFor((m) => m.type === 'undo');
  check(u1a.by === 'host', 'まったはホストからと分かる');
  check(JSON.stringify(u1a.board) === JSON.stringify(boardAfter2), '盤面が2手目の後に戻った（3手目が消えた）');
  check(u1a.turn === 1 && u1a.turnSeat === 'host', '番がホスト（黒）に戻った');
  check(u1a.undoLeft.host === 2 && u1a.undoLeft.guest === 3, 'ホストの残りは2回、ゲストは3回のまま');
  check(JSON.stringify(u1b.board) === JSON.stringify(boardAfter2), '相手にも同じ戻った盤面が届いた');

  // 戻ったところからホストがもう一度打てる
  const mv4 = legalMoves(u1a.board, 1)[0];
  a.send({ type: 'move', index: mv4 });
  const b4 = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  check(b4.turn === 2, 'まったの後にまた打てる');

  // ゲストが打って、ゲストがまったする（ゲストの最後の手の前に戻る）
  const mv5 = legalMoves(b4.board, 2)[0];
  b.send({ type: 'move', index: mv5 });
  const b5 = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  b.send({ type: 'undo' });
  const u2 = await a.waitFor((m) => m.type === 'undo');
  await b.waitFor((m) => m.type === 'undo');
  check(u2.by === 'guest', 'ゲストのまったもできる');
  check(JSON.stringify(u2.board) === JSON.stringify(b4.board), 'ゲストのまったで1手前に戻った');
  check(u2.turn === 2 && u2.turnSeat === 'guest', '番がゲスト（白）に戻った');
  check(u2.undoLeft.guest === 2, 'ゲストの残りは2回');

  // ホストが残り2回を使い切る。まったの後はホストの番に戻るので、番を追いながら打つ
  let curBoard = u2.board;
  let curTurn = u2.turn; // ゲスト（2）の番
  for (let i = 0; i < 2; i++) {
    if (curTurn === 2) {
      // ゲストが打つ
      const gm = legalMoves(curBoard, 2)[0];
      b.send({ type: 'move', index: gm });
      const gb = await a.waitFor((m) => m.type === 'board');
      await b.waitFor((m) => m.type === 'board');
      curBoard = gb.board; curTurn = 1;
    }
    // ホストが打つ
    const hm = legalMoves(curBoard, 1)[0];
    a.send({ type: 'move', index: hm });
    const hb = await a.waitFor((m) => m.type === 'board');
    await b.waitFor((m) => m.type === 'board');
    curBoard = hb.board; curTurn = 2;
    // ホストがまった（自分の最後の手の前に戻る＝ホストの番になる）
    a.send({ type: 'undo' });
    const u = await a.waitFor((m) => m.type === 'undo');
    await b.waitFor((m) => m.type === 'undo');
    check(u.undoLeft.host === 1 - i, 'ホストのまった残りが減る（' + (1 - i) + '回）');
    curBoard = u.board; curTurn = u.turn;
  }
  // ホストは3回使い切った。ホストが打ってから4回目のまったを試すと拒否される
  {
    const hm = legalMoves(curBoard, 1)[0];
    a.send({ type: 'move', index: hm });
    await a.waitFor((m) => m.type === 'board');
    await b.waitFor((m) => m.type === 'board');
  }
  a.send({ type: 'undo' });
  const errEx = await a.waitFor((m) => m.type === 'error');
  check(errEx.message === 'undo_exhausted', '4回目のまったは拒否される');
  await sleep(300);
  check(!a.has((m) => m.type === 'undo' && m.by === 'host'), '拒否されたまったは盤面に反映されない');

  a.close();
  b.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
