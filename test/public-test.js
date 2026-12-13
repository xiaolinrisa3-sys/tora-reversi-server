'use strict';
// 公開部屋・クイックマッチのテスト：名前とプライベート、番号では公開部屋に入れないこと、
// クイックマッチ（0件→作って待つ／1件→そのまま入る／2件以上→一覧を返す）、一覧からの参加
// 使い方：サーバーを起動してから実行する
//   node server.js            （別ターミナルで）
//   SERVER_URL=ws://localhost:3000 node test/public-test.js
const { T, sleep, check, finish } = require('./helpers');

(async () => {
  const a = await new T('hostA').connect();
  const b = await new T('hostB').connect();
  const c = await new T('hostC').connect();
  const d = await new T('joinerD').connect();

  // 公開部屋を名前付きで作る
  a.send({ type: 'create', name: 'たのしい へや', isPrivate: false });
  const createdA = await a.waitFor((m) => m.type === 'created');
  check(createdA.name === 'たのしい へや' && createdA.isPrivate === false, '公開部屋を作れた（名前・公開）');
  const roomA = await a.waitFor((m) => m.type === 'room');
  check(roomA.name === 'たのしい へや' && roomA.isPrivate === false, '部屋の状態にも名前・公開が入る');
  const codeA = createdA.code;

  // 公開部屋は番号では入れない
  b.send({ type: 'join', code: codeA });
  const errJoinPub = await b.waitFor((m) => m.type === 'error');
  check(errJoinPub.message === 'room_not_found', '公開部屋は番号では入れない');

  // プライベート部屋を名前付きで作る
  b.send({ type: 'create', name: 'ひみつの へや', isPrivate: true });
  const createdB = await b.waitFor((m) => m.type === 'created');
  check(createdB.name === 'ひみつの へや' && createdB.isPrivate === true, 'プライベート部屋を作れた（名前・非公開）');
  await b.waitFor((m) => m.type === 'room');
  const codeB = createdB.code;

  // 名前なしで作ると既定の名前になる
  c.send({ type: 'create', isPrivate: false });
  const createdC = await c.waitFor((m) => m.type === 'created');
  check(createdC.name === 'みんなの へや' && createdC.isPrivate === false, '名前なしは「みんなの へや」になる');
  await c.waitFor((m) => m.type === 'room');

  // 待機中の公開部屋が2つあるので、クイックマッチは一覧を返す
  d.send({ type: 'quick_match' });
  const list = await d.waitFor((m) => m.type === 'public_rooms');
  check(list.rooms.length === 2, '公開部屋が2つあるとき一覧が返る（2件）');
  const names = list.rooms.map((r) => r.name).sort();
  check(names[0] === 'たのしい へや' && names[1] === 'みんなの へや', '一覧に部屋の名前が入る');
  check(list.rooms.every((r) => r.id && r.timeLimit === 60 && r.first === 'host'), '一覧に id・持ち時間・先手が入る');

  // 一覧から a の部屋を選んで入る
  const targetA = list.rooms.find((r) => r.name === 'たのしい へや');
  d.send({ type: 'join_public', id: targetA.id });
  const joinedD = await d.waitFor((m) => m.type === 'joined');
  check(joinedD.name === 'たのしい へや' && joinedD.isPrivate === false, '一覧から選んで公開部屋に入れた');
  const roomA2 = await a.waitFor((m) => m.type === 'room' && m.seats.guest);
  check(roomA2.seats.host && roomA2.seats.guest, 'ホストにもゲスト参加が伝わった');

  // 公開部屋が1つだけ残っているので、クイックマッチはそのまま入る
  const e = await new T('joinerE').connect();
  e.send({ type: 'quick_match' });
  const joinedE = await e.waitFor((m) => m.type === 'joined');
  check(joinedE.name === 'みんなの へや', '公開部屋が1つだけならそのまま入る');
  await c.waitFor((m) => m.type === 'room' && m.seats.guest);

  // 公開部屋が0件なので、クイックマッチは公開部屋を作って待つ
  const f = await new T('hostF').connect();
  f.send({ type: 'quick_match' });
  const createdF = await f.waitFor((m) => m.type === 'created');
  check(createdF.isPrivate === false && createdF.name === 'みんなの へや', '公開部屋がなければ作って待つ');
  await f.waitFor((m) => m.type === 'room');

  // 一覧だけ取り直す（list_public）
  const g = await new T('joinerG').connect();
  g.send({ type: 'list_public' });
  const list2 = await g.waitFor((m) => m.type === 'public_rooms');
  check(list2.rooms.length === 1 && list2.rooms[0].name === 'みんなの へや', 'list_public で今の一覧が取れる（1件）');

  // 一覧から f の部屋に入る → もう1人が同じ部屋に入ろうとすると満員
  g.send({ type: 'join_public', id: list2.rooms[0].id });
  const joinedG = await g.waitFor((m) => m.type === 'joined');
  check(joinedG.isPrivate === false, '一覧から f の公開部屋に入れた');
  const i = await new T('joinerI').connect();
  i.send({ type: 'join_public', id: list2.rooms[0].id });
  const errFull = await i.waitFor((m) => m.type === 'error');
  check(errFull.message === 'room_full', 'いっぱいの公開部屋には入れない');

  // プライベート部屋は番号で入れる（変わらないこと）
  const j = await new T('joinerJ').connect();
  j.send({ type: 'join', code: codeB });
  const joinedJ = await j.waitFor((m) => m.type === 'joined');
  check(joinedJ.name === 'ひみつの へや' && joinedJ.isPrivate === true, 'プライベート部屋は番号で入れる');
  await b.waitFor((m) => m.type === 'room' && m.seats.guest);

  // 長い名前は10文字に切る
  const h = await new T('hostH').connect();
  h.send({ type: 'create', name: 'あいうえおかきくけこさしすせそ', isPrivate: false });
  const createdH = await h.waitFor((m) => m.type === 'created');
  check(createdH.name === 'あいうえおかきくけこ', '長い名前は10文字に切られる');
  await h.waitFor((m) => m.type === 'room');

  await sleep(200);
  for (const t of [a, b, c, d, e, f, g, h, i, j]) t.close();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });
