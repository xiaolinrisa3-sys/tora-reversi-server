# とらのリバーシ オンラインたいせん サーバー

オンラインたいせん（第1段階：プライベート部屋だけの最小版）用の WebSocket サーバーです。
仕様：`~/workspace/tora-reversi/オンライン設計書_v0.1.md`

## 動かし方

```bash
npm install
node server.js
```

既定ではポート 3000 で待ち受けます。`http://localhost:3000/health` で生きているか確認できます。

環境変数：

| 変数 | 既定値 | 意味 |
|---|---|---|
| `PORT` | `3000` | 待ち受けポート |
| `ROOM_TTL_MS` | `600000`（10分） | 部屋の有効期限（待機中のみ。対戦中は解散しない） |
| `RECONNECT_GRACE_MS` | `15000`（15秒） | 切断からの再接続の猶予 |

## テスト

```bash
npm test
```

`test/flow-test.js`（部屋作成→2人参加→かいし→着手→盤面の共有、投了、再戦）と
`test/disconnect-test.js`（部屋の有効期限、切断と再接続、猶予切れ、時間切れ）を実行します。
`disconnect-test.js` は自分でサーバーを子プロセスとして起動します（ポート 3101）。

## Render へのデプロイ（概要）

1. このフォルダを GitHub のリポジトリに置きます。
2. Render で新しい **Web Service** を作り、そのリポジトリを選びます。
3. Build Command：`npm install`、Start Command：`node server.js` にします。
4. Render が `PORT` 環境変数を自動で設定するので、サーバーはそれを使います。
5. 無料枠では、使われていないとサーバーが寝ます。つなぐときに起こすので、
   最初の接続に数十秒かかることがあります。クライアント側で
   「サーバーを おこしています…」と表示してください。

## 通信プロトコル（JSON）

クライアントは接続直後に `{ type: 'welcome', clientId }` を受け取ります。
`clientId` は端末に保存しておき、切断後の再接続で使います。

### クライアント → サーバー

| メッセージ | 意味 |
|---|---|
| `{ type: 'create' }` | 部屋を立てる（ホストになる） |
| `{ type: 'join', code: '1234' }` | 4桁の番号で部屋に入る |
| `{ type: 'leave' }` | 部屋から出る（対戦中は投了と同じ扱い） |
| `{ type: 'set_rules', first: 'host' \| 'guest', timeLimit: 30 \| 60 \| 90 \| 120 }` | ホストだけ。ルールを決める |
| `{ type: 'ready' }` | 「かいし」ボタン。両方が押すと対局開始 |
| `{ type: 'move', index: 19 }` | 石を置く（0〜63のマス番号） |
| `{ type: 'resign' }` | 投了 |
| `{ type: 'rematch' }` | 再戦希望。両方が押すと再戦 |
| `{ type: 'phrase', text: 'よろしく！' }` | 定型文。4つだけ。自由文は受け付けない |
| `{ type: 'reconnect', clientId, code }` | 切断後の再接続。**最初にもらった clientId を使うこと**。再接続の直後に `welcome` で新しい clientId が届くが、それは使わず、最初に保存したものを使い続けること |

### サーバー → クライアント

| メッセージ | 意味 |
|---|---|
| `{ type: 'welcome', clientId }` | 接続直後。clientId を端末に保存すること |
| `{ type: 'created', code }` | 部屋ができた（4桁の番号） |
| `{ type: 'joined', code }` | 部屋に入れた |
| `{ type: 'room', code, state, seats, connected, rules, ready, blackSeat }` | 部屋の状態（入室・ルール変更・退出のたびに両方へ送る） |
| `{ type: 'rules', rules }` | ルールが決まった・変わった |
| `{ type: 'ready_update', ready: ['host'] }` | かいしボタンを押した人の一覧 |
| `{ type: 'start', board, turn, turnSeat, blackSeat, whiteSeat, black, white, timeLimit, deadline }` | 対局開始（board は64マスの配列。0=空き、1=黒、2=白） |
| `{ type: 'board', board, turn, turnSeat, lastMove, black, white, deadline, timeLimit }` | 盤面全体（着手のたびに両方へ送る） |
| `{ type: 'pass', by, turnSeat }` | パス（置ける場所がないとき自動） |
| `{ type: 'timeout', by }` | 時間切れ（石を置かずに相手のターンになる） |
| `{ type: 'gameover', winner, black, white, reason }` | 終局。reason は `normal` / `resign` / `disconnect`。winner は `'host'` / `'guest'` / `null`（ひきわけ） |
| `{ type: 'rematch', from }` | 相手が再戦ボタンを押した |
| `{ type: 'rematch_ok' }` | 再戦が成立した（このあと `start` が送られる） |
| `{ type: 'phrase', from, text }` | 相手からの定型文 |
| `{ type: 'opponent_disconnected', seat, graceMs }` | 相手が切れた（15秒の猶予あり） |
| `{ type: 'opponent_reconnected', seat }` | 相手が戻ってきた |
| `{ type: 'reconnected', ...部屋と盤面の状態 }` | 再接続が成功した（今の状態を全部送る） |
| `{ type: 'room_closed', reason }` | 部屋がなくなった。reason は `expired`（10分経過）/ `host_left`（ホストが抜けた） |
| `{ type: 'error', message }` | エラー。message は `room_not_found` / `room_full` / `illegal_move` / `not_your_turn` / `invalid_phrase` など |

## サーバーが決めること

- 盤面の正しさはサーバーが決めます。合法手でない着手は受け付けません。
- 持ち時間の計測もサーバーが行います。`deadline`（その手番の締め切り時刻）を
  `start` / `board` と一緒に送るので、クライアントはそれを残り時間の表示に使います。
- 部屋番号は4桁で、他の部屋と重ならないように発行します。
