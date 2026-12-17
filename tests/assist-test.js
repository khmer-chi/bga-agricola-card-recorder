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
// 現況不算迫切生育（前期人人都符合），自然生育照算
const famNow = A.computeHeat({ actions, myId: 'me', descOf: () => [], contributions: demands, scope: 'now' });
assert.strictEqual(famNow.ActionUrgentWishChildren.total, 0, '現況不算迫切生育');
assert.deepStrictEqual(famNow.ActionWishChildren.byPlayer, { p1: 1 }, '現況照算自然生育');
assert.match(famHeat.ActionWishChildren.cards.find((c) => c.pid === 'p1').label, /房間 3 > 家人 2/);

// ---------- 組合 ----------
// 產 / 用：exchange 前面是花掉的，for 後面是拿到的
{
  const f = A.resourceFlows(['Each time you use __Forest__, you can exchange 1 <WOOD> for 2 <FOOD>.']);
  assert.deepStrictEqual([...f.consume], ['WOOD']);
  assert.deepStrictEqual([...f.produce], ['FOOD']);
  const g = A.resourceFlows(['When you play this card, you immediately get 2 <STONE>.']);
  assert.deepStrictEqual([...g.produce], ['STONE']);
  assert.strictEqual(g.consume.size, 0);
}
{
  const cstats = {
    quarry: { zh: '採石工', routes: { cardScore: 0, animals: 0, crops: 0, stoneHouse: 0.9, family5: 0.7 }, cost: [[]] },
    mason: { zh: '石匠', routes: { cardScore: 0, animals: 0, crops: 0, stoneHouse: 0.8, family5: 0.7 }, cost: [{ stone: 2 }] },
    sower: { zh: '播種者', routes: { cardScore: 0, animals: 0, crops: 0.9, stoneHouse: 0.1, family5: 0.7 }, cost: [[]] },
    sower2: { zh: '播種者二', routes: { cardScore: 0, animals: 0, crops: 0.8, stoneHouse: 0.1, family5: 0.7 }, cost: [[]] },
    sheep: { zh: '牧羊人', routes: { cardScore: 0, animals: 0.9, crops: 0, stoneHouse: 0.1, family5: 0.7 }, cost: [[]] },
  };
  const cdesc = {
    quarry: ['When you play this card, you immediately get 2 <STONE>.'],
    mason: ['Each time you renovate, you can pay 1 <STONE> to get 2 <FOOD>.'],
    sower: ['Each time you __Sow__, you get 1 <FOOD>.'],
    sower2: ['After you __Sow__, get 1 <GRAIN>.'],
    sheep: ['Each time you use __Fishing__, get 1 <SHEEP>.'],
  };
  const comboActions = [...actions, { id: 'ActionGrainUtilization', name: 'Grain Utilization', zh: '穀物利用' }, { id: 'ActionCultivation', name: 'Cultivation', zh: '耕作' }];
  const ctx = {
    stats: cstats,
    mean: A.routeMean(cstats),
    descOf: (id) => cdesc[id] || [],
    tokenIndex: A.buildTokenIndex(comboActions),
    nameOf: (id) => cstats[id].zh,
    actionName: (id) => comboActions.find((a) => a.id === id).zh,
  };
  const qm = A.comboPair('quarry', 'mason', ctx);
  assert.ok(qm.reasons.some((r) => /同走石屋路線/.test(r)), '同路線');
  assert.ok(qm.reasons.includes('採石工產石頭 → 石匠用'), '一張產一張用：' + qm.reasons);
  const ss = A.comboPair('sower', 'sower2', ctx);
  assert.ok(ss.reasons.includes('都用糧食生產、耕作'), '同概念（播種）只算一次：' + ss.reasons);
  assert.ok(ss.score <= 0.8 + 0.6, '播種對到兩格只加一次 0.6');
  assert.ok(ss.score < A.comboPair('quarry', 'mason', ctx).score + 1, 'sanity');
  const qs = A.comboPair('quarry', 'sheep', ctx);
  assert.strictEqual(qs.score, 0, '不同路線、沒共用、沒產用 → 0');
  const best = A.comboFor('quarry', ['mason', 'sheep', 'quarry'], ctx);
  assert.deepStrictEqual(best.pairs.map((p) => p.with), ['mason'], '自己不跟自己配；0 分的不列');
  assert.strictEqual(best.total, qm.score);
  // 總分以最好的一組為主，其他配對打 0.25 折
  const two = A.comboFor('sower', ['sower2', 'quarry', 'sheep'], ctx);
  const top = two.pairs[0].score;
  const rest = two.pairs.slice(1).reduce((t, p) => t + p.score, 0);
  assert.strictEqual(two.total, Math.round((top + 0.25 * rest) * 10) / 10);
}

// ---------- 組合：有 taiwan.im 的搭配評分時以評分為準 ----------
{
  const stats = {
    freemason: { combo: [{ id: 'pottery', r: 3, sc: 1.5, note: '每輪2黏土換4食', why: ['這張供給黏土 → 對方換食物'] }, { id: 'carver', r: null, sc: 1.5, note: '', why: ['這張供給石頭 → 對方換食物'] }] },
    pottery: { combo: [{ id: 'freemason', r: 3, sc: 1.5, note: '每輪2黏土換4食', why: [] }] },
    carver: { combo: [] },
    other: { combo: [] },
  };
  const ctx = { stats, descOf: () => [], nameOf: (id) => id };
  const fp = A.comboPair('freemason', 'pottery', ctx);
  assert.strictEqual(fp.score, 3, '引擎級 = 3');
  assert.ok(fp.rated && fp.reasons[0].startsWith('引擎級'), fp.reasons[0]);
  assert.strictEqual(A.comboPair('pottery', 'freemason', ctx).score, 3, '兩個方向都找得到');
  const fc = A.comboPair('carver', 'freemason', ctx);
  assert.strictEqual(fc.score, Math.min(1.9, 0.4 + 1.5 * 0.4), '沒評過的用規則分數');
  assert.ok(fc.reasons.some((r) => r.includes('freemason供給石頭 → carver換食物')), '反方向的理由要對調：' + fc.reasons.join('；'));
  assert.strictEqual(A.comboPair('other', 'pottery', ctx).score, 0, '網站沒列（含評 0 分的）→ 0，不再用舊規則');

  // 對手要：依確定程度打折，取最好的一組
  const vs = A.comboAgainst('pottery', [{ id: 'other', w: 1, status: 'played' }, { id: 'freemason', w: 0.7, status: 'certain' }], ctx);
  assert.strictEqual(vs.with, 'freemason');
  assert.strictEqual(vs.score, 2.1, '引擎級 3 × 確定 0.7');
  assert.strictEqual(vs.status, 'certain');
  assert.strictEqual(A.comboAgainst('pottery', [{ id: 'other', w: 1, status: 'played' }], ctx), null, '沒搭配 → null');

  // 我的牌彼此的組合：由強到弱、低於門檻不列
  const within = A.combosWithin(['carver', 'pottery', 'freemason', 'other'], ctx, 1);
  assert.deepStrictEqual(within.map((p) => [p.a, p.b, p.score]), [['pottery', 'freemason', 3], ['carver', 'freemason', 1]]);
  assert.strictEqual(A.combosWithin(['carver', 'pottery', 'freemason'], ctx, 2).length, 1);

  // 牌包內的組合：能不能一起拿
  const vp = { pottery: 0.9, freemason: 0.5, carver: 0.3, other: 0.95, o2: 0.8, o3: 0.7, o4: 0.6 };
  const base = { vPct: (id) => vp[id], quota: { occupation: 1, minor: 1 }, players: 4, min: 2 };
  const ty = (m) => (id) => m[id] || 'minor';
  // 一張職業一張次要 → 這輪都能拿
  const both = A.pilePairs({ ...base, pile: ['pottery', 'freemason'], typeOf: ty({ freemason: 'occupation' }), turn: 1, total: 7 }, ctx);
  assert.strictEqual(both[0].mode, 'both');
  // 同類型、7 張、第 1 輪：回來時剩 3 張；freemason 前面有 other、o2、o3、o4 四張更好的（≥ 3 位對手）→ 可能繞回
  const pile7 = ['pottery', 'freemason', 'other', 'o2', 'o3', 'o4', 'carver'];
  const w = A.pilePairs({ ...base, pile: pile7, typeOf: ty({}), turn: 1, total: 7 }, ctx)[0];
  assert.deepStrictEqual([w.take, w.leave, w.mode, w.returnsAt], ['pottery', 'freemason', 'wheel', 5]);
  // 前面更好的牌不夠 3 張 → 大概會被拿走
  vp.o3 = 0.1; vp.o4 = 0.1;
  assert.strictEqual(A.pilePairs({ ...base, pile: pile7, typeOf: ty({}), turn: 1, total: 7 }, ctx)[0].mode, 'unlikely');
  // 第 4 輪：4 + 4 > 7，不會再回來 → 只能拿一張
  assert.strictEqual(A.pilePairs({ ...base, pile: pile7, typeOf: ty({}), turn: 4, total: 7 }, ctx)[0].mode, 'once');
  // 評分不到門檻不列
  assert.strictEqual(A.pilePairs({ ...base, pile: ['carver', 'freemason'], typeOf: ty({}), turn: 1, total: 7 }, ctx).length, 0);
}

// ---------- 同格疊加、犁田鏈改由網站公式算：插件不再自己補分 ----------
{
  const stats = {
    exc: { combo: [{ id: 'loam', r: 2, sc: 0, note: '同格疊加（臨時工）', why: [] }] },
    loam: { combo: [] },
    hw: { combo: [] },
  };
  const ctx = { stats, descOf: () => [], nameOf: (id) => id };
  assert.strictEqual(A.comboPair('loam', 'exc', ctx).score, 2, '用 API 的分數（反向也查得到）');
  assert.strictEqual(A.comboPair('exc', 'hw', ctx).score, 0, 'API 沒列就是 0，不再補下限');
  assert.strictEqual(A.comboFor('hw', ['exc', 'loam'], ctx).stack, undefined);
}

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

  // 快取：12 小時內但網站 dataVersion 變了 → 重抓；沒變 → 用快取；/meta 抓不到 → 用快取
  {
    const realFetch = globalThis.fetch;
    let version = 'v1', cardCalls = 0, metaOk = true;
    globalThis.fetch = async (url) => {
      if (/\/meta$/.test(url)) return metaOk ? { ok: true, json: async () => ({ dataVersion: version }) } : { ok: false };
      cardCalls++;
      return { ok: true, json: async () => ({ cards: [{ id: 'A1_Plow', zh: version }] }) };
    };
    const store = {};
    const ext = { storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) } } };
    let s = await A.loadCardStats(ext);
    assert.strictEqual(cardCalls, 1, '沒快取 → 抓');
    assert.strictEqual(s.meta.dataVersion, 'v1');
    s = await A.loadCardStats(ext);
    assert.strictEqual(cardCalls, 1, '版本沒變 → 用快取');
    version = 'v2';
    s = await A.loadCardStats(ext);
    assert.strictEqual(cardCalls, 2, '網站更新 → 重抓');
    assert.strictEqual(s.stats.A1_Plow.zh, 'v2');
    metaOk = false;
    s = await A.loadCardStats(ext);
    assert.strictEqual(cardCalls, 2, '/meta 失敗 → 用快取');
    globalThis.fetch = realFetch;
  }

  // 打法提示：第一個工人（這回合，分層 + 收縮）＋ 這階段每多去一次；ActionLessons4 對到 ActionLessons
  {
    const play = {
      tables: 100,
      first: {
        5: {
          ActionWishChildren: { diff: 2.7, lo: 2.4, hi: 3.1, raw: 3.2, n: 518, share: 0.04, noCard: { n: 500, diff: 2.7, lo: 2.3, hi: 3.1 }, withCard: null, amount: null },
          ActionLessons: { diff: 0.1, lo: -0.3, hi: 0.5, raw: 0.2, n: 300, share: 0.1, noCard: null, withCard: null, amount: null },
          ActionDayLaborer: { diff: 1.0, lo: 0.3, hi: 1.7, raw: 2.0, n: 125, share: 0.01, noCard: null, withCard: { n: 100, diff: 1.0, lo: 0.3, hi: 1.7 }, amount: null },
          ActionForest: {
            diff: 0.3, lo: -0.1, hi: 0.7, raw: 0.4, n: 900, share: 0.1, noCard: { n: 800, diff: 0.2, lo: -0.2, hi: 0.6 }, withCard: null,
            amount: { cut: 6, low: { n: 300, diff: -0.1, lo: -0.6, hi: 0.4 }, high: { n: 600, diff: 0.6, lo: 0.2, hi: 1.0 } },
          },
        },
      },
      spaces: { ActionWishChildren: { stages: [null, { slope: 1.8, lo: 1.5, hi: 2.1 }, null, null, null, null] } },
      behind: {
        family3: { rounds: { 5: { late: 0.91, diff: -3.5, lo: -3.8, hi: -3.2 }, 7: { late: 0.47, diff: -1.9, lo: -2.1, hi: -1.7 } } },
        room: { rounds: { 7: { late: 0.17, diff: -0.9, lo: -1.2, hi: -0.6 } } },
        fence: { rounds: { 7: { late: 0.92, diff: -0.3, lo: -0.6, hi: 0 } } },
        stone: { rounds: { 7: { late: 0.3, diff: 0.2, lo: -0.1, hi: 0.5 } } },
      },
    };
    const h = A.playHint(play, 'ActionWishChildren', 5);
    assert.deepStrictEqual(h.first, { diff: 2.7, lo: 2.4, hi: 3.1, sig: true, n: 518, allN: 518, share: 0.04, raw: 3.2, basis: '' });
    assert.strictEqual(h.stage.label, '5–7');
    assert.strictEqual(h.stage.sig, true);
    assert.strictEqual(A.playHint(play, 'ActionLessons4', 5).first.sig, false);
    assert.strictEqual(A.playHint(play, 'ActionWishChildren', 0), null, 'draft (round 0): no hint');
    assert.strictEqual(A.playHint(play, 'ActionWishChildren', 14), null, 'no data that round');
    assert.strictEqual(A.playHint(null, 'ActionWishChildren', 5), null);
    // 有相關卡用 withCard；沒有那組資料就沿用整體
    const dl = A.playHint(play, 'ActionDayLaborer', 5, { rel: true });
    assert.strictEqual(dl.first.basis, '有相關卡的人');
    assert.deepStrictEqual([dl.first.n, dl.first.allN], [100, 125], 'n 是那一組的，allN 是全部人');
    assert.strictEqual(A.playHint(play, 'ActionDayLaborer', 5, { rel: false }).first.sig, false, 'only card holders take it: not for me');
    assert.strictEqual(A.playHint(play, 'ActionDayLaborer', 5).first.sig, true, 'unknown hand: overall');
    // 累積：堆到 ≥ 6 才顯著
    const hi = A.playHint(play, 'ActionForest', 5, { rel: false, amount: 7 });
    assert.deepStrictEqual([hi.first.diff, hi.first.sig, hi.first.basis], [0.6, true, '累積 ≥ 6 時']);
    const lo = A.playHint(play, 'ActionForest', 5, { rel: false, amount: 3 });
    assert.strictEqual(lo.first.sig, false);
    // 人數跟著所用的那一組；share / raw 一律是全部人的
    const counts = (x) => [x.first.n, x.first.allN, x.first.share, x.first.raw];
    assert.deepStrictEqual(counts(hi), [600, 900, 0.1, 0.4]);
    assert.deepStrictEqual(counts(lo), [300, 900, 0.1, 0.4]);
    assert.deepStrictEqual(counts(A.playHint(play, 'ActionForest', 5, { rel: false })), [800, 900, 0.1, 0.4]);
    const noN = { first: { 5: { ActionForest: { diff: 1, lo: 0.5, hi: 1.5, n: 50, noCard: { diff: 1, lo: 0.5, hi: 1.5 } } } } };
    assert.strictEqual(A.playHint(noN, 'ActionForest', 5, { rel: false }).first.n, null, '那組沒給人數：不拿全部人的頂替');

    // 用不到的格不標
    assert.strictEqual(A.spaceUsable('ActionWishChildren', { family: 2, rooms: 2 }), false);
    assert.strictEqual(A.spaceUsable('ActionWishChildren', { family: 2, rooms: 3 }), true);
    assert.strictEqual(A.spaceUsable('ActionUrgentWishChildren', { family: 5, rooms: 5 }), false);
    assert.strictEqual(A.spaceUsable('ActionHouseRedevelopment', { family: 3, rooms: 3, roomType: 'Stone' }), false);
    assert.strictEqual(A.spaceUsable('ActionForest', { family: 5, rooms: 5, roomType: 'Stone' }), true);
    assert.strictEqual(A.spaceUsable('ActionWishChildren', undefined), true, 'unknown board: show');
    assert.strictEqual(A.spaceUsable('ActionForest', undefined, ['ActionForest']), false, 'taken this round: hide');
    assert.strictEqual(A.spaceUsable('ActionForest', undefined, ['ActionFishing']), true);

    // 節奏檢查：多數人已做到（late ≤ 60%）而且晚做顯著吃虧才提醒
    const s0 = { family: 2, rooms: 2, roomType: 'Wood', fields: 0, fences: 0, sown: false };
    assert.deepStrictEqual(A.paceCheck(play, s0, 7).map((x) => x.k), ['family3', 'room']);
    assert.deepStrictEqual(A.paceCheck(play, s0, 5), [], 'round 5: most people have not grown yet');
    assert.deepStrictEqual(A.paceCheck(play, { ...s0, family: 3, rooms: 3 }, 7), []);
    assert.deepStrictEqual([...A.milestonesDone({ family: 4, rooms: 4, roomType: 'Stone', fields: 2, fences: 4, sown: true })].sort(),
      ['clay', 'family3', 'family4', 'fence', 'plow', 'room', 'sow', 'stone']);
  }

  console.log('assist tests OK');
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
