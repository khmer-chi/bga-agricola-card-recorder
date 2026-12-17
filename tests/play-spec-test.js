// 打法徽章（content.js playSpec）：在 jsdom 裡載入 assist.js + content.js，餵假的 API 資料，
// 看送給 inject.js 的 play：提示文字的人數標示、放過工人後收起來、下一回合再出現。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
const good = { diff: 1, lo: 0.5, hi: 1.5 };
const first = {
  ActionFarmland: { ...good, raw: 1.2, n: 518, share: 0.04, noCard: null, withCard: null, amount: null },
  ActionFishing: { ...good, raw: -0.4, n: 125, share: 0.1, noCard: { ...good, n: 100 }, withCard: null, amount: null },
  ActionForest: { ...good, raw: 0.4, n: 900, share: 0.2, noCard: { ...good, n: 800 }, withCard: null, amount: { cut: 6, low: null, high: { ...good, n: 600 } } },
  ActionReedBank: { ...good, raw: 0.3, n: 70, share: 0.01, noCard: good, withCard: null, amount: null }, // 那組沒給人數
  ActionGrove: { ...good, noCard: good, withCard: null, amount: null }, // 什麼人數都沒有
};
const PLAY = {
  tables: 100, first: { 5: first, 6: first }, spaces: {},
  behind: { family3: { rounds: { 5: { late: 0.5, diff: -1.9, lo: -2.1, hi: -1.7 } } } },
};

(async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://boardgamearena.com/1/agricola?table=1', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.chrome = { storage: { local: { get: async () => ({}), set: async () => {} } }, runtime: { sendMessage: () => Promise.resolve() } };
  w.fetch = async (url) => ({ ok: true, json: async () => (/\/play/.test(url) ? PLAY : /\/meta/.test(url) ? { dataVersion: 'v1' } : { cards: [] }) });
  w.localStorage.setItem('agr-rec-collapsed', 'no');
  w.localStorage.setItem('agr-rec-lang', 'tw');
  const posted = [];
  w.postMessage = (m) => posted.push(m);
  w.eval(src('assist.js'));
  w.eval(src('content.js'));
  const send = async (kind, payload) => {
    w.dispatchEvent(new w.MessageEvent('message', { source: w, data: { source: 'agr-rec', kind, payload } }));
    await new Promise((r) => setTimeout(r, 400));
  };
  const play = () => posted.filter((m) => m.kind === 'assist').pop().payload.play;
  const panel = () => w.document.getElementById('agr-rec-host').shadowRoot.querySelector('.body').textContent;
  const board = (placed) => ({ me: { family: 2, rooms: 2, roomType: 'Wood', fields: 0, fences: 0, sown: false, placed } });
  const ids = Object.keys(first).sort();

  await send('snapshot', {
    tableId: 't', myId: 'me', isSpectator: false, isReplay: false, isBeginner: false, playerOrder: ['me', 'p1'],
    players: { me: { id: 'me', name: 'me', color: 'ff0000' }, p1: { id: 'p1', name: 'p1', color: '00ff00' } },
    playerCards: [], hand: [], draft: [], draftTurn: 1, draftTotal: 7, draftQuota: null, actions: ids.map((id) => ({ id, name: id })),
  });
  await send('assistMode', { allowed: true, reason: 'friendly' });
  await send('round', { round: 5, acc: { ActionForest: 7 }, taken: [] });
  await send('boardState', board(0));

  // 還沒放工人：有徽章；人數標明是哪一組的
  assert.deepStrictEqual(Object.keys(play()).sort(), ids);
  const lines = (id) => play()[id].tip.split('\n').slice(1, -1);
  assert.deepStrictEqual(lines('ActionFarmland'), ['518 人這樣放（4%）；沒調整前 +1.2'], '沒分組');
  assert.deepStrictEqual(lines('ActionFishing'), ['沒相關卡的人：100 人這樣放', '全部人（不分組）：125 人這樣放（10%）；沒調整前 -0.4']);
  assert.deepStrictEqual(lines('ActionForest'), ['累積 ≥ 6 時：600 人這樣放', '全部人（不分組）：900 人這樣放（20%）；沒調整前 +0.4']);
  assert.deepStrictEqual(lines('ActionReedBank'), ['全部人（不分組）：70 人這樣放（1%）；沒調整前 +0.3'], '那組沒給人數：只寫全部人的');
  assert.deepStrictEqual(lines('ActionGrove'), [], '沒有人數：不寫這行');
  for (const p of Object.values(play())) assert.doesNotMatch(p.tip, /undefined|NaN|null/);
  assert.match(panel(), /還沒生第 3 人/);

  // 放過工人：全部收起來，節奏檢查照舊
  await send('boardState', board(1));
  assert.deepStrictEqual(Object.keys(play()), []);
  assert.match(panel(), /還沒生第 3 人/, '節奏檢查不受影響');

  // 下一回合工人回家：再出現
  await send('round', { round: 6, acc: { ActionForest: 7 }, taken: [] });
  await send('boardState', board(0));
  assert.deepStrictEqual(Object.keys(play()).sort(), ids);

  // 階段：只有工作階段才標；讀不到（null / 沒給）照標
  const round = (work) => send('round', { round: 6, acc: { ActionForest: 7 }, taken: [], work });
  for (const [work, want] of [[true, ids], [false, []], [null, ids], [false, []], [undefined, ids]]) {
    await round(work);
    assert.deepStrictEqual(Object.keys(play()).sort(), want, `work = ${work}`);
    assert.match(panel(), /節奏檢查（第 6 回合）/, '節奏檢查不受階段影響');
  }

  console.log('play spec tests OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
