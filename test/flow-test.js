'use strict';
// 正常系の通しテスト：部屋作成→2人参加→かいし→着手→盤面の共有、投了、再戦、退出
// 使い方：サーバーを起動してから実行する
//   node server.js            （別ターミナルで）
//   SERVER_URL=ws://localhost:3000 node test/flow-test.js
const { T, sleep, legalMoves, countStones, check, finish } = require('./helpers');

(async () => {
  const a = await new T('host').connect();
  const b = await new T('guest').connect();
  check(!!a.clientId && !!b.clientId, 'welcome で clientId をもらえた');

  // 部屋作成
  a.send({ type: 'create' });
  const created = await a.waitFor((m) => m.type === 'created');
  check(/^\d{4}$/.test(created.code), '部屋番号は4桁：' + created.code);
  const room0 = await a.waitFor((m) => m.type === 'room');
  check(room0.state === 'waiting' && room0.seats.host && !room0.seats.guest, '作成直後はホストだけ・待機中');
  const code = created.code;

  // ルール設定（ホストだけ）
  a.send({ type: 'set_rules', first: 'guest', timeLimit: 30 });
  const rules = await a.waitFor((m) => m.type === 'rules');
  check(rules.rules.first === 'guest' && rules.rules.timeLimit === 30, 'ルールを決められた（ゲスト先手・30秒）');

  // 番号間違いでは入れない
  b.send({ type: 'join', code: '0000' });
  const errJoin = await b.waitFor((m) => m.type === 'error');
  check(errJoin.message === 'room_not_found', '存在しない番号では入れない');

  // ゲスト参加
  b.send({ type: 'join', code });
  const joined = await b.waitFor((m) => m.type === 'joined');
  check(joined.code === code, '番号で部屋に入れた');
  const room1 = await a.waitFor((m) => m.type === 'room' && m.seats.guest);
  check(room1.seats.host && room1.seats.guest, 'ホストにもゲスト参加が伝わった');
  check(room1.rules.first === 'guest', 'ゲストにもルールが見える');

  // 定型文の中継と、自由文の拒否
  b.send({ type: 'phrase', text: 'よろしく！' });
  const ph = await a.waitFor((m) => m.type === 'phrase');
  check(ph.from === 'guest' && ph.text === 'よろしく！', '定型文が相手に届いた');
  a.send({ type: 'phrase', text: 'こんにちは' });
  const errPhrase = await a.waitFor((m) => m.type === 'error');
  check(errPhrase.message === 'invalid_phrase', '自由文は受け付けない');
  await sleep(300);
  check(!b.has((m) => m.type === 'phrase' && m.text === 'こんにちは'), '自由文は相手に届かない');

  // かいしボタン（両方）
  a.send({ type: 'ready' });
  const ru1 = await a.waitFor((m) => m.type === 'ready_update');
  check(ru1.ready.length === 1 && ru1.ready[0] === 'host', 'ホストのかいしが相手に伝わる');
  await b.waitFor((m) => m.type === 'ready_update' && m.ready.includes('host'));
  b.send({ type: 'ready' });
  const startA = await a.waitFor((m) => m.type === 'start');
  const startB = await b.waitFor((m) => m.type === 'start');
  check(startA.black === 2 && startA.white === 2 && startA.turn === 1, '開始時の盤面は2-2・黒の番');
  check(startA.blackSeat === 'guest' && startA.timeLimit === 30, '先手はゲスト（黒）・持ち時間30秒');
  check(JSON.stringify(startA.board) === JSON.stringify(startB.board), '開始時の盤面が両方に同じ');

  // ゲスト（黒）の着手：d3 (19)
  b.send({ type: 'move', index: 19 });
  const boardA1 = await a.waitFor((m) => m.type === 'board');
  const boardB1 = await b.waitFor((m) => m.type === 'board');
  check(boardA1.board[19] === 1 && boardA1.board[27] === 1, '置いた石と返した石が黒になった');
  check(boardA1.black === 4 && boardA1.white === 1, '石数は黒4・白1');
  check(boardA1.turn === 2 && boardA1.turnSeat === 'host', '次はホスト（白）の番');
  check(JSON.stringify(boardA1.board) === JSON.stringify(boardB1.board), '着手後の盤面が両方に同じ');

  // ホスト（白）の着手：合法手のうち最初の1つ
  const whiteMoves = legalMoves(boardA1.board, 2);
  check(whiteMoves.length > 0, '白に合法手がある');
  a.send({ type: 'move', index: whiteMoves[0] });
  const boardA2 = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  const counts2 = countStones(boardA2.board);
  check(boardA2.board[whiteMoves[0]] === 2, '白の石が置けた：' + whiteMoves[0]);
  check(counts2.black + counts2.white === 6, '石は6個になった');

  // 不正な着手は受け付けない
  a.send({ type: 'move', index: 19 }); // 置き済みのマス。いまは黒の番でもある
  const errMove = await a.waitFor((m) => m.type === 'error');
  check(errMove.message === 'not_your_turn' || errMove.message === 'illegal_move', '番違い／不正な着手はエラーになる：' + errMove.message);

  // 黒の着手
  const blackMoves = legalMoves(boardA2.board, 1);
  b.send({ type: 'move', index: blackMoves[0] });
  await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');

  // 投了
  a.send({ type: 'resign' });
  const overA = await a.waitFor((m) => m.type === 'gameover');
  const overB = await b.waitFor((m) => m.type === 'gameover');
  check(overA.reason === 'resign' && overA.winner === 'guest', '投了でゲストの勝ち');
  check(overB.reason === 'resign' && overB.winner === 'guest', '投了が両方に伝わった');

  // 再戦：片方だけでは始まらない
  a.send({ type: 'rematch' });
  const rem = await b.waitFor((m) => m.type === 'rematch');
  check(rem.from === 'host', '相手が再戦ボタンを押したことが伝わる');
  await sleep(300);
  check(!a.has((m) => m.type === 'start'), '片方だけでは再戦は始まらない');
  b.send({ type: 'rematch' });
  await a.waitFor((m) => m.type === 'rematch_ok');
  await b.waitFor((m) => m.type === 'rematch_ok');
  const start2 = await a.waitFor((m) => m.type === 'start');
  await b.waitFor((m) => m.type === 'start');
  check(start2.black === 2 && start2.white === 2, '再戦で盤面が最初からになった');

  // 対戦中の退出は投了と同じ扱いで、部屋は解散する
  a.send({ type: 'leave' });
  const overA2 = await a.waitFor((m) => m.type === 'gameover');
  check(overA2.reason === 'resign' && overA2.winner === 'guest', '退出で投了扱い・ゲストの勝ち');
  const closedB = await b.waitFor((m) => m.type === 'room_closed');
  check(closedB.reason === 'opponent_left', '相手の退出で部屋が解散する');

  // 解散した部屋には入れない
  b.send({ type: 'join', code });
  const errJoin2 = await b.waitFor((m) => m.type === 'error');
  check(errJoin2.message === 'room_not_found', '解散した部屋には入れない');

  a.close();
  b.close();
  finish();
})().catch((e) => {
  console.error('FAIL テスト中に例外：', e.message);
  process.exit(1);
});
