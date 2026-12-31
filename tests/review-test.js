// 賽後檢討：extract / build 純計算，加上 jsdom 裡的 inject.js（只在已結束的牌桌送）與面板（只在重播畫）。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const R = { ...require('../src/review-log.js'), ...require('../src/review.js') };
const L = require('../src/alerts.js');

const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');
const EVENTS = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'review-arena.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const opts = {
  order: ['0', '1', '2', '3'], myId: '0', tagsFor: L.tagsFor,
  isStone: (id) => !!(L.CARDS[id] && L.CARDS[id].stone), isOnce: (id) => !!(L.CARDS[id] && L.CARDS[id].once),
};

// ---------- manifest：兩個 world 不能列同一個檔（Chrome 只注入一次），新檔要跟著進自動重載與 Firefox 打包 ----------
const root = path.join(__dirname, '..');
const scripts = (m) => JSON.parse(fs.readFileSync(path.join(root, m), 'utf8')).content_scripts;
const worldFiles = (world) => scripts('manifest.json').filter((c) => c.world === world).flatMap((c) => c.js).map((f) => path.basename(f));
for (const m of ['manifest.json', 'manifest.firefox.json']) {
  const files = scripts(m).flatMap((c) => c.js);
  assert.strictEqual(new Set(files).size, files.length, `${m}: 同一個檔列了兩次`);
  for (const f of files) {
    assert(src('background.js').includes(`'${f}'`), `background.js 少了 ${f}`);
    assert(fs.readFileSync(path.join(root, 'scripts', 'build-firefox.sh'), 'utf8').includes(f), `build-firefox.sh 少了 ${f}`);
  }
}

// ---------- extract：格式照真實重播 ----------
let uid = 0;
const n = (type, args) => ({ uid: `u${++uid}`, type, args });
const farmer = (pid, id) => n('placeFarmer', { player_id: pid, card: { id } });
const undone = n('renovate', { player_id: 2, rooms: [{ type: 'roomStone' }] });
const LOGS = [
  { data: [n('buyCard', { player_id: 9, card: null }), n('startNewTurn', { round: 1 })] },
  { data: [farmer(1, 'ActionLessons'), n('buyCard', { player_id: 1, card: { id: 'D124_Emissary', name: 'Emissary', type: 'occupation' } })] },
  { data: [n('gainResources', { player_id: 1, source: 'Emissary', resources: [{ type: 'stone' }, { type: 'food' }] })] },
  { data: [n('exchange', { player_id: 1, source: 'Clay Firer', resources: [{ type: 'clay' }], resources2: { a: { type: 'stone' }, b: { type: 'stone' } } })] },
  { data: [undone, n('clearTurn', { player_id: 2, notifIds: [undone.uid] })] },
  { data: [n('startNewTurn', { round: 2 }), farmer(2, 'ActionHouseRedevelopment'), n('renovate', { player_id: '2', rooms: [{ type: 'roomClay' }] })] },
  { data: [n('renovate', { player_id: 1, rooms: [{ type: 'roomStone' }] }), n('growFamily', { player_id: 2, meeple: {} }), n('construct', { player_id: 2, nb: 2, rooms: [] })] },
  { data: [n('startReturnHome', {}), n('growFamily', { player_id: 2, meeple: {} })] },
  {},
];
assert.deepStrictEqual(R.extract(LOGS), [
  { t: 'card', r: 1, pid: '1', id: 'D124_Emissary', en: 'Emissary', type: 'occupation' },
  { t: 'stone', r: 1, pid: '1', nb: 1, src: 'Emissary' },
  { t: 'stone', r: 1, pid: '1', nb: 2, src: 'Clay Firer' },
  { t: 'renovate', r: 2, pid: '2', to: 'Clay', space: 'ActionHouseRedevelopment' },
  { t: 'renovate', r: 2, pid: '1', to: 'Stone', space: null },
  { t: 'grow', r: 2, pid: '2', space: 'ActionHouseRedevelopment' },
  { t: 'room', r: 2, pid: '2', nb: 2 },
  { t: 'grow', r: 2, pid: '2', space: null },
]);
assert.deepStrictEqual(R.extract(LOGS.slice(5)), [], '不是從第 1 回合開始的紀錄不做');
assert.deepStrictEqual(R.extract(undefined), []);

// ---------- build：真實的一場 ----------
const b = R.build(EVENTS, opts);
assert.deepStrictEqual(b.pace, [
  { pid: '0', room: 4, family3: 9, family4: 12, family5: 13, clay: 14 },
  { pid: '1', room: 3, family3: 6, family4: 9, clay: 11, family5: 12, stone: 12 },
  { pid: '2', room: 5, family3: 7, family4: 10, family5: 13, stone: 13 },
  { pid: '3', room: 6, family3: 8, clay: 9, family4: 11, stone: 14, family5: 14 },
]);
const stone = b.moments.find((m) => m.pid === '3' && m.steps.at(-1).t === 'renovate');
assert.deepStrictEqual(
  stone.steps.map((e) => [e.t, e.r, e.id || e.to, e.nb || null]),
  [['card', 2, 'E102_Acquirer', null], ['card', 11, 'D124_Emissary', null], ['stone', 12, 'D124_Emissary', 3], ['stone', 14, 'D124_Emissary', 4], ['renovate', 14, 'Stone', null]]
);
assert.deepStrictEqual(stone.me, { house: 'Wood', family: 5 }, '我當時的狀況');
assert(!b.moments.some((m) => m.pid === '0'), '自己的不列');
// 一次性的卡只跟打出的那一回合有關
const once = (r) => R.build([{ t: 'card', r: 5, pid: '1', id: 'D2_DwellingPlan' }, { t: 'renovate', r, pid: '1', to: 'Clay', space: null }], opts).moments.length;
assert.strictEqual(once(5), 1);
assert.strictEqual(once(9), 0);

// ---------- inject.js：BGA 說已結束才送 ----------
const inject = async (status) => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://boardgamearena.com/archive/archive/frame.html?table=1', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.CSS = { escape: String };
  w.fetch = async () => ({ json: async () => ({ status: 1, data: { status, unranked: '0', options: { 201: { value: '2' } } } }) });
  w.g_gamelogs = LOGS;
  w._ = (s) => (s === 'Emissary' ? '特使' : s);
  const posted = [];
  w.addEventListener('message', (e) => posted.push(e.data));
  w.gameui = { game_name: 'agricola', table_id: 1, player_id: 1, archive_uuid: '999999', notifqueue: { dispatchNotification() {} }, gamedatas: { players: { 1: { id: 1, name: 'a', color: 'ff0000', no: 1 } }, playerorder: [1], playerCards: [], cards: {} } };
  for (const f of worldFiles('MAIN')) w.eval(src(f));
  await sleep(1200);
  w.close();
  return posted.filter((m) => m.kind === 'review');
};

// ---------- content.js：面板 ----------
const panel = async (mode, lang = 'tw') => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://boardgamearena.com/archive/archive/frame.html?table=1', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.chrome = { storage: { local: { get: async () => ({}), set: async () => {} } }, runtime: { sendMessage: () => Promise.resolve() } };
  w.fetch = async (url) => ({ ok: true, json: async () => (/\/meta/.test(url) ? { dataVersion: 'v1' } : /\/play/.test(url) ? {} : { cards: [] }) });
  w.localStorage.setItem('agr-rec-lang', lang);
  w.postMessage = () => {};
  for (const f of worldFiles(undefined)) w.eval(src(f));
  const send = async (kind, payload) => {
    w.dispatchEvent(new w.MessageEvent('message', { source: w, data: { source: 'agr-rec', kind, payload } }));
    await sleep(60);
  };
  const players = Object.fromEntries(['0', '1', '2', '3'].map((id) => [id, { id, name: `關${id}`, color: 'ff0000' }]));
  await send('snapshot', { tableId: 't', myId: '0', isSpectator: false, isReplay: true, isBeginner: false, playerOrder: opts.order, players, playerCards: [], hand: [], draft: [], draftTurn: 1, draftTotal: 7, draftQuota: null, actions: [] });
  await send('assistMode', mode);
  await send('review', { events: EVENTS.map((e) => (e.en ? { ...e, name: e.en === 'Emissary' ? '特使關' : e.en } : e)) });
  const body = w.document.getElementById('agr-rec-host').shadowRoot.querySelector('.body');
  return { w, body, send, text: () => body.textContent.replace(/\s+/g, ' ') };
};

(async () => {
  const [done, live, tw, cn, arena, friendly] = await Promise.all([
    inject('archive'), inject('play'), panel({ allowed: true, reason: 'replay' }), panel({ allowed: true, reason: 'replay' }, 'cn'),
    panel({ allowed: false, reason: 'arena' }), panel({ allowed: true, reason: 'friendly' }),
  ]);
  assert.strictEqual(done.length, 1);
  assert.strictEqual(done[0].payload.events[0].name, '特使');
  assert.strictEqual(live.length, 0, '進行中的牌桌不送');

  assert.match(tw.text(), /賽後檢討/);
  assert.match(tw.text(), /第11回合打出 特使關（換石頭）第12回合用 特使關 拿到 3 石頭第14回合用 特使關 拿到 4 石頭第14回合翻修成石房你當時：木房、5 個家人/);
  assert.doesNotMatch(tw.text(), /undefined|null|NaN/);
  // 收合狀態在重畫後保留
  const main = () => tw.body.querySelector('[data-rv="review"]');
  assert(main().open && !tw.body.querySelector('[data-rv="timeline"]').open);
  main().open = false;
  await sleep(50);
  await tw.send('round', { round: 3, acc: {}, taken: [] });
  assert(!main().open);

  assert.match(cn.text(), /赛后检讨/);
  assert.match(cn.text(), /特使關（换石头）/, '卡名、玩家名不轉');
  assert.match(cn.text(), /關3/);
  for (const p of [arena, friendly]) assert.doesNotMatch(p.text(), /賽後檢討|關鍵時刻/, '進行中不顯示');
  console.log('review tests OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
