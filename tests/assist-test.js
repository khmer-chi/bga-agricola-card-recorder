// 選牌輔助（src/assist.js）的單元測試，以及跟 content.js 接起來的整合測試。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const A = require('../src/assist.js');

const actions = [
  { id: 'ActionFarmland', name: 'Farmland', zh: '犁田' },
  { id: 'ActionFishing', name: 'Fishing', zh: '釣魚' },
  { id: 'ActionGrainUtilization', name: 'Grain Utilization', zh: '糧食生產' },
  { id: 'ActionCultivation', name: 'Cultivation', zh: '耕作' },
  { id: 'ActionWishChildren', name: 'Wish for Children', zh: '自然生育' },
  { id: 'ActionUrgentWishChildren', name: 'Urgent Wish for Children', zh: '迫切生育' },
  { id: 'ActionLessons', name: 'Lessons', zh: '技能培訓' },
  { id: 'ActionLessons4', name: 'Lessons', zh: '技能培訓' },
  { id: 'ActionMeetingPlace', name: 'Meeting place', zh: '聚會場所' },
];

// ---------- 單元測試 ----------
const idx = A.buildTokenIndex(actions);
assert.deepStrictEqual(idx['farmland'], ['ActionFarmland']);
assert.deepStrictEqual(idx['lessons'], ['ActionLessons', 'ActionLessons4'], '同名行動格都要算');
assert.deepStrictEqual(idx['meeting place'], ['ActionMeetingPlace'], '名稱大小寫不同也要對到');
assert.deepStrictEqual(idx['sow'], ['ActionGrainUtilization', 'ActionCultivation'], '動作類用別名對應');
assert.deepStrictEqual(idx['family growth'], ['ActionWishChildren', 'ActionUrgentWishChildren']);
assert.strictEqual(idx['quarry'], undefined, '這場沒有的行動格不出現');

assert.deepStrictEqual(
  A.spacesForCard(['When you use the __Farmland__ or __Cultivation__ action space, __Sow__.'], idx).sort(),
  ['ActionCultivation', 'ActionFarmland', 'ActionGrainUtilization'].sort()
);
assert.deepStrictEqual(A.spacesForCard(['Each harvest, get 1 food.'], idx), []);

const desc = {
  plow: ['Use __Farmland__ to plow 2 more fields.'],
  fish: ['Each time you use __Fishing__, get 1 food.'],
  kids: ['After __Family Growth__, get 2 food.'],
};
const heat = A.computeHeat({
  actions,
  myId: 'me',
  descOf: (id) => desc[id] || [],
  contributions: [
    { cardId: 'plow', pid: 'p1', status: 'played' },
    { cardId: 'plow', pid: 'p2', status: 'possible' },
    { cardId: 'fish', pid: 'p2', status: 'certain' },
    { cardId: 'kids', pid: 'me', status: 'mine' },
    { cardId: 'unknown', pid: 'p1', status: 'played' },
  ],
});
assert.strictEqual(heat.ActionFarmland.total, 1.3);
assert.deepStrictEqual(heat.ActionFarmland.byPlayer, { p1: 1, p2: 0.3 });
assert.strictEqual(heat.ActionFishing.total, 0.7);
assert.strictEqual(heat.ActionWishChildren.total, 0, '自己的卡不算進對手熱度');
assert.strictEqual(heat.ActionWishChildren.mine, 1);
assert.strictEqual(heat.ActionUrgentWishChildren.mine, 1);
assert.strictEqual(heat.ActionLessons.total, 0);

// 現況（scope: 'now'）：只算已打出的卡（含我打出的）與農場狀態，推論的手牌與我手上的牌不算
const nowHeat = A.computeHeat({
  actions,
  myId: 'me',
  descOf: (id) => desc[id] || [],
  scope: 'now',
  contributions: [
    { cardId: 'plow', pid: 'p1', status: 'played' },
    { cardId: 'plow', pid: 'p2', status: 'possible' },
    { cardId: 'fish', pid: 'p2', status: 'certain' },
    { cardId: 'fish', pid: 'p3', status: 'guessed' },
    { cardId: 'kids', pid: 'me', status: 'mine' },
    { cardId: 'fish', pid: 'me', status: 'minePlayed' },
    { pid: 'p3', status: 'state', actionNames: ['Wish for Children'], label: 'x' },
  ],
});
assert.strictEqual(nowHeat.ActionFarmland.total, 1, '現況：只算 p1 打出的，不算 p2 可能有的');
assert.deepStrictEqual(nowHeat.ActionFarmland.byPlayer, { p1: 1 });
assert.strictEqual(nowHeat.ActionFishing.total, 0, '現況：確定 / 猜測在手上的不算');
assert.strictEqual(nowHeat.ActionFishing.mine, 1, '現況：我打出的算進「我」');
assert.strictEqual(nowHeat.ActionWishChildren.total, 1, '現況：農場狀態算');
assert.strictEqual(nowHeat.ActionWishChildren.mine, 0, '現況：我手上還沒打的不算');

// 農場狀態：符合生育條件的玩家讓生育格有熱度
const demands = A.stateDemands({
  p1: { family: 2, rooms: 3 }, // 有空房：兩格都可以
  p2: { family: 3, rooms: 3 }, // 沒空房：只能迫切生育
  p3: { family: 5, rooms: 5 }, // 滿 5 人：都不行
  me: { family: 2, rooms: 3 },
});
const famHeat = A.computeHeat({ actions, myId: 'me', descOf: () => [], contributions: demands });
assert.deepStrictEqual(famHeat.ActionWishChildren.byPlayer, { p1: 1 });
assert.deepStrictEqual(famHeat.ActionUrgentWishChildren.byPlayer, { p1: 1, p2: 1 });
assert.strictEqual(famHeat.ActionWishChildren.mine, 1);
assert.match(famHeat.ActionWishChildren.cards.find((c) => c.pid === 'p1').label, /房間 3 > 家人 2/);

// ---------- 整合：content.js 收到 assistMode 後送出熱度與卡片統計 ----------
(async () => {
  const run = async (mode) => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'content.js'), 'utf8');
    let handler;
    const posted = [];
    const store = {};
    const mk = () => ({ style: {}, classList: { toggle() {}, contains() { return false; } }, addEventListener() {}, querySelector: () => mk(), innerHTML: '' });
    const body = mk();
    const wrap = mk();
    wrap.querySelector = (s) => (s === '.body' ? body : mk());
    const window = {
      addEventListener: (t, h) => { if (t === 'message') handler = h; },
      postMessage: (m) => posted.push(m),
      location: { origin: 'x' }, innerWidth: 1000, innerHeight: 800,
    };
    const document = { createElement: () => ({ attachShadow: () => ({ set innerHTML(v) {}, querySelector: (s) => (s === '.wrap' ? wrap : mk()), querySelectorAll: () => [] }) }), body: { appendChild() {} } };
    const chrome = { storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) } } };
    globalThis.chrome = chrome;
    let apiCalls = 0;
    globalThis.fetch = async (url) => {
      apiCalls++;
      const body = String(url).endsWith('/meta')
        ? { logTables: 200 }
        : { cards: [{ id: 'A1_Plow', zh: '犁', descEn: desc.plow, s: { vPct: 0.9, playRate: 1, points: 0, round: 5, vSeen: 30 } }] };
      return { ok: true, json: async () => body };
    };
    new Function('window', 'document', 'chrome', 'localStorage', src)(window, document, chrome, { getItem: () => null, setItem() {} });
    const send = (kind, payload) => handler({ source: window, data: { source: 'agr-rec', kind, payload } });
    const order = ['me', 'p1', 'p2', 'p3'];
    send('snapshot', {
      tableId: 't', myId: 'me', isSpectator: false, isReplay: true, isBeginner: false, playerOrder: order,
      players: Object.fromEntries(order.map((p) => [p, { id: p, name: p, color: '123456' }])),
      playerCards: [], draft: [], draftTurn: 1, draftTotal: 7, draftQuota: { occupation: 1, minor: 1 }, actions,
      hand: [{ id: 'A1_Plow', name: 'Plow', type: 'minor', pId: 'me', location: 'draft' }],
    });
    send('cardData', { cards: [{ id: 'B2_Fish', desc: desc.fish }] });
    send('notif', { type: 'buyCard', args: { player_id: 'p1', card: { id: 'B2_Fish', name: 'Fish', type: 'minor', pId: 'p1', location: 'inPlay' } } });
    send('assistMode', mode);
    send('boardState', { p2: { family: 2, rooms: 3 } });
    await new Promise((r) => setTimeout(r, 200));
    const last = posted.filter((m) => m.kind === 'assist').at(-1);
    return { last, apiCalls, html: body.innerHTML };
  };

  const on = await run({ allowed: true, reason: 'replay' });
  assert.ok(on.last && on.last.payload.enabled, '重播時啟用');
  assert.ok(on.last.payload.heat.ActionFishing, '對手打出的卡會讓行動格有熱度');
  assert.strictEqual(on.last.payload.heat.ActionFishing.text, '1.0');
  assert.ok(on.last.payload.heat.ActionWishChildren, '符合生育條件的對手讓生育格有熱度');
  assert.match(on.last.payload.heat.ActionWishChildren.tip, /p2 1\.0：可生育（房間 3 > 家人 2）/);
  assert.match(on.last.payload.stats.A1_Plow.text, /選90% 打100%/);
  assert.ok(on.apiCalls > 0);
  assert.match(on.html, /行動格熱度/);

  const off = await run({ allowed: false, reason: 'arena' });
  assert.ok(off.last && off.last.payload.enabled === false, '競技場停用');
  assert.strictEqual(off.apiCalls, 0, '停用時不呼叫 API');
  assert.match(off.html, /競技場對局中停用/);
  assert.doesNotMatch(off.html, /<table class="heat"/);

  console.log('assist tests OK');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
