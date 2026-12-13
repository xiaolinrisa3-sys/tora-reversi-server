'use strict';
// オンライン観戦（spectate）のテスト：対戦中の部屋に3人目が観戦者として入り、
// 盤面の共有を受け取り、着手・まった・投了・再戦・定型文・ルール・かいしは拒否され、
// 観戦者が抜けても・切れても対局が続く
// 使い方：サーバーを起動してから実行する
//   node server.js            （別ターミナルで）
//   SERVER_URL=ws://localhost:3000 node test/spectate-test.js
const { T, sleep, legalMoves, countStones, check, finish } = require('./helpers');

(async () => {
  const a = await new T('host').connect();
  const b = await new T('guest').connect();
  const c = await new T('lister').connect();
  const s = await new T('spectator').connect();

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

  // 対戦中の部屋の一覧が取れる（開始直後は0手・各2石）。
  // 他のテストの部屋が残っていることもあるので、自分の部屋を id で探す
  c.send({ type: 'list_playing' });
  const playing0 = await c.waitFor((m) => m.type === 'playing_rooms');
  const listed = playing0.rooms.find((r) => r.id === code);
  check(!!listed, '対戦中の部屋が一覧に出る');
  check(listed && listed.moveNo === 0 && listed.black === 2 && listed.white === 2,
    '一覧は id・名前・moveNo 0・black 2・white 2 を持つ');

  // 待機中の部屋は観戦できない
  const d = await new T('waiter').connect();
  d.send({ type: 'create' });
  const waiting = await d.waitFor((m) => m.type === 'created');
  s.send({ type: 'spectate', code: waiting.code });
  const errWait = await s.waitFor((m) => m.type === 'error');
  check(errWait.message === 'not_playing', '待機中の部屋の観戦は拒否される');
  d.close();

  // ない番号の観戦は拒否される
  s.send({ type: 'spectate', code: '0000' });
  const errNo = await s.waitFor((m) => m.type === 'error');
  check(errNo.message === 'room_not_found', 'ない番号の観戦は拒否される');

  // 3人目が観戦で入る。現在の盤面（開始直後）が届く
  s.send({ type: 'spectate', code });
  const spec = await s.waitFor((m) => m.type === 'spectating');
  check(JSON.stringify(spec.board) === JSON.stringify(startA.board), '観戦開始時に今の盤面が届く');
  check(spec.turn === 1 && spec.black === 2 && spec.white === 2, '観戦開始時の番と石数が合っている');
  check(spec.timeLimit === 120 && typeof spec.deadline === 'number', '観戦開始時に持ち時間と締め切りが届く');

  // 1手目：ホスト（黒）が打つ。観戦者にも同じ盤面が届く
  let board = startA.board.slice();
  const mv1 = legalMoves(board, 1)[0];
  a.send({ type: 'move', index: mv1 });
  const b1a = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  const b1s = await s.waitFor((m) => m.type === 'board');
  check(JSON.stringify(b1s.board) === JSON.stringify(b1a.board) && b1s.turn === 2,
    '対局者の着手が観戦者にも同じ盤面で届く');
  board = b1a.board.slice();

  // 観戦者の着手・まった・投了・再戦・定型文・ルール・かいしは全部拒否される
  const forbidden = [
    [{ type: 'move', index: legalMoves(board, 2)[0] }, '観戦者の着手は拒否される'],
    [{ type: 'undo' }, '観戦者のまったは拒否される'],
    [{ type: 'resign' }, '観戦者の投了は拒否される'],
    [{ type: 'rematch' }, '観戦者の再戦は拒否される'],
    [{ type: 'phrase', text: 'よろしく！' }, '観戦者の定型文は拒否される'],
    [{ type: 'set_rules', first: 'guest', timeLimit: 30 }, '観戦者のルール変更は拒否される'],
    [{ type: 'ready' }, '観戦者のかいしは拒否される'],
  ];
  for (const [msg, label] of forbidden) {
    s.send(msg);
    const err = await s.waitFor((m) => m.type === 'error');
    check(err.message === 'spectator_not_allowed', label);
  }
  await sleep(300);
  check(!a.has((m) => m.type === 'board' || m.type === 'undo' || m.type === 'gameover'),
    '拒否された観戦者の操作は対局に反映されない');

  // 2手目：ゲスト（白）が打つ。観戦者にも届く
  const mv2 = legalMoves(board, 2)[0];
  b.send({ type: 'move', index: mv2 });
  const b2a = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  const b2s = await s.waitFor((m) => m.type === 'board');
  check(JSON.stringify(b2s.board) === JSON.stringify(b2a.board), '2手目も観戦者に届く');
  board = b2a.board.slice();

  // ホストがまった：観戦者にも undo が届き、ホストの最後の手（1手目）の前に戻る＝初期盤面
  a.send({ type: 'undo' });
  const uA = await a.waitFor((m) => m.type === 'undo');
  await b.waitFor((m) => m.type === 'undo');
  const uS = await s.waitFor((m) => m.type === 'undo');
  check(uS.by === 'host' && JSON.stringify(uS.board) === JSON.stringify(startA.board),
    'まったも観戦者に届き、盤面が戻る');
  check(uS.turn === 1 && uS.turnSeat === 'host', 'まったで番がホストに戻ったことが観戦者にも分かる');
  board = uA.board.slice();

  // 観戦者が leave で抜ける。その後の着手は観戦者に届かず、対局は続く
  s.send({ type: 'leave' });
  const mv3 = legalMoves(board, 1)[0];
  a.send({ type: 'move', index: mv3 });
  const b3a = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  await sleep(300);
  check(!s.has((m) => m.type === 'board'), '抜けた観戦者に盤面は届かない');
  check(b3a.turn === 2, '観戦者が抜けても対局は続く');
  board = b3a.board.slice();

  // もう一度観戦に入り直せる
  s.send({ type: 'spectate', code });
  const spec2 = await s.waitFor((m) => m.type === 'spectating');
  check(JSON.stringify(spec2.board) === JSON.stringify(board), '観戦に入り直すと今の盤面が届く');

  // 観戦者が切断しても、対局者には切断の知らせが出ず、対局は続く
  s.close();
  await sleep(300);
  check(!a.has((m) => m.type === 'opponent_disconnected'), '観戦者の切断はホストに知らされない');
  check(!b.has((m) => m.type === 'opponent_disconnected'), '観戦者の切断はゲストに知らされない');
  const mv4 = legalMoves(board, 2)[0];
  b.send({ type: 'move', index: mv4 });
  const b4 = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  check(b4.turn === 1, '観戦者の切断後も対局は続く');
  board = b4.board.slice();

  // 一覧の着手数が盤面と合っている（moveNo = (black+white)-4）
  c.send({ type: 'list_playing' });
  const playing1 = await c.waitFor((m) => m.type === 'playing_rooms');
  const counts = countStones(board);
  const listed1 = playing1.rooms.find((r) => r.id === code);
  check(!!listed1 && listed1.moveNo === counts.black + counts.white - 4,
    '一覧の moveNo が着手数と合っている');

  // 別の観戦者が入ると、対局者の部屋スナップショットに観戦者数が載る
  const s2 = await new T('spectator2').connect();
  s2.send({ type: 'spectate', code });
  await s2.waitFor((m) => m.type === 'spectating');
  const roomWithSpec = await a.waitFor((m) => m.type === 'room' && m.spectators === 1);
  check(roomWithSpec.spectators === 1, '部屋スナップショットに観戦者数が出る');

  // 観戦者の再接続：切断しても15秒以内に戻れば観戦者として復帰し、今の盤面が届く
  const s2Id = s2.clientId;
  s2.close();
  await sleep(300);
  check(!a.has((m) => m.type === 'opponent_disconnected'), '観戦者の切断はホストに知らされない（再接続待ち）');
  check(!b.has((m) => m.type === 'opponent_disconnected'), '観戦者の切断はゲストに知らされない（再接続待ち）');
  const s2r = await new T('spectator-reconnected').connect();
  s2r.send({ type: 'reconnect', clientId: s2Id, code });
  const recS = await s2r.waitFor((m) => m.type === 'reconnected');
  check(recS.spectating === true && recS.state === 'playing', '観戦者が再接続で復帰できる');
  check(recS.seat === 'spectator', '再接続した観戦者の座席は spectator');
  check(JSON.stringify(recS.board) === JSON.stringify(board), '再接続した観戦者に今の盤面が届く');
  // 復帰した観戦者にもその後の着手が届く
  const mv5 = legalMoves(board, 1)[0];
  a.send({ type: 'move', index: mv5 });
  const b5a = await a.waitFor((m) => m.type === 'board');
  await b.waitFor((m) => m.type === 'board');
  const b5s = await s2r.waitFor((m) => m.type === 'board');
  check(JSON.stringify(b5s.board) === JSON.stringify(b5a.board), '復帰した観戦者にも着手が届く');
  board = b5a.board.slice();

  // ゲストが投了すると、観戦者にも終局が届く
  b.send({ type: 'resign' });
  const overA = await a.waitFor((m) => m.type === 'gameover');
  const overS = await s2r.waitFor((m) => m.type === 'gameover');
  check(overA.reason === 'resign' && overA.winner === 'host', '投了でホストの勝ち');
  check(overS.reason === 'resign' && overS.winner === 'host', '終局も観戦者に届く');

  // 終局した部屋は対戦中の一覧から消える
  c.send({ type: 'list_playing' });
  const playing2 = await c.waitFor((m) => m.type === 'playing_rooms');
  check(!playing2.rooms.some((r) => r.id === code), '終局した部屋は一覧から消える');

  a.close();
  b.close();
  c.close();
  s2r.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
