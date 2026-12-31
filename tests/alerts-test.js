// 對手提醒（src/alerts.js + content.js + inject.js 接線）：清單、純計算、jsdom 裡的提醒列 / 跳提示 / 輪抽標籤。
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const L = require('../src/alerts.js');

const root = path.join(__dirname, '..');
const src = (f) => fs.readFileSync(path.join(root, 'src', f), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 清單：id 要跟網站資料對得上，效果文字要有那一類的關鍵字 ----------
const DB = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'alert-cards.json'), 'utf8'));
const HINT = {
  renovate: /renovat/i,
  growth: /Family Growth|Wish for Children|room for|hold (an additional person|5 people)/i,
  cut: /place|same person|single person/i,
  shared: /occupied|only 1 person|not occupied/i,
  extra: /place a person|return|offspring|newborn|move your person|person/i,
  convert: /exchange|buy|pay|turn|place a good/i,
};
for (const [id, card] of Object.entries(L.CARDS)) {
  assert(DB[id], `${id} 不在網站卡片資料裡`);
  const tags = L.tagsFor(id);
  assert(tags.length, `${id} 沒有種類`);
  for (const { kind, note } of tags) {
    assert(note, id);
    assert.match(DB[id].descEn.join(' '), HINT[kind], `${id} 看起來不是「${L.KINDS[kind]}」`);
  }
  if (card.pending) assert(card.once, `${id}: pending 要跟 once 一起用`);
}
for (const id of L.NO_RENOVATE) assert.match(DB[id].descEn.join(' '), /no longer renovate/);
assert.deepStrictEqual(L.tagsFor('A1_Nothing'), []);
assert.deepStrictEqual(L.tagsFor('constructor'), []);

// 使用者定義：格子有人也能用不算插隊；翻修卡也不算
const kinds = (id) => L.tagsFor(id).map((t) => t.kind).join();
for (const id of ['E129_Imitator', 'A28_ForestSchool', 'B129_Seatmate', 'E150_RockBeater', 'A25_Bassinet']) assert.strictEqual(kinds(id), 'shared', id);
for (const id of ['C129_SecondSpouse', 'E21_SheepRug', 'A26_SleepingCorner']) assert.strictEqual(kinds(id), 'growth,shared', id);
assert.strictEqual(kinds('B24_Lasso'), 'cut');
assert.strictEqual(kinds('D151_SpinDoctor'), 'cut,shared');
assert.strictEqual(kinds('A22_Telegram'), 'extra');
for (const [id, c] of Object.entries(L.CARDS)) {
  if (c.renovate) assert(!c.cut, `${id}: 翻修卡不算插隊`);
  if (c.stone) assert.match(DB[id].descEn.join(' '), /<STONE>|good of your choice/, id);
}
assert.strictEqual(L.labelOf({ kind: 'convert' }, 'C143_StoneBuyer'), '換石頭');
assert.strictEqual(L.labelOf({ kind: 'convert' }, 'B32_Kettle'), '換資源');

// ---------- 純計算 ----------
const wood = { family: 2, rooms: 2, roomType: 'Wood' };
const calc = (o) => L.opponentAlerts({ order: ['me', 'p1', 'p2'], myId: 'me', round: 5, ...o });
const brief = (o) => calc(o).map((a) => `${a.pid}:${a.cardId ? a.cardId.split('_')[0] : 'room'}:${a.kind}:${a.status}${a.listed ? '' : ':hidden'}`);
const T = 'D13_Trowel';

assert.deepStrictEqual(brief({ played: { [T]: 'p1', B80_HardPorcelain: 'me' } }), ['p1:D13:renovate:played'], '自己的不列');
assert.deepStrictEqual(brief({ certain: { p1: [T] }, guessed: { p2: ['E21_SheepRug'] } }), ['p1:D13:renovate:certain', 'p2:E21:growth:guessed', 'p2:E21:shared:guessed']);
assert.deepStrictEqual(brief({ played: { [T]: 'p1' }, board: { p1: { ...wood, roomType: 'Stone' } } }), [], '石房不用翻修');
assert.deepStrictEqual(brief({ played: { [T]: 'p1', B33_Mantlepiece: 'p1' } }), [], '壁爐架：不能再翻修');
assert.deepStrictEqual(brief({ certain: { p1: ['E2_RenovationMaterials'] }, board: { p1: { ...wood, roomType: 'Clay' } } }), [], '只能翻成磚房');
assert.deepStrictEqual(brief({ certain: { p1: ['B88_EstablishedPerson'] }, board: { p1: { ...wood, rooms: 3, family: 3 } } }), [], '限 2 間房');
// 空房間、滿 5 人
assert.deepStrictEqual(brief({ board: { p1: { ...wood, rooms: 3 }, p2: wood, me: { ...wood, rooms: 4 } } }), ['p1:room:room:state']);
assert.deepStrictEqual(brief({ played: { D10_StorksNest: 'p1' }, board: { p1: { family: 5, rooms: 6, roomType: 'Clay' } } }), []);
assert.deepStrictEqual(brief({ played: { D10_StorksNest: 'p1' }, board: { p1: wood } }), ['p1:D10:growth:played'], '還沒空房間也列，說明有寫條件');
// 回合限制、一次性
assert.strictEqual(calc({ played: { E87_MasterRenovator: 'p1' }, round: 9 }).length, 1);
assert.strictEqual(calc({ played: { E87_MasterRenovator: 'p1' }, round: 10 }).length, 0);
assert.strictEqual(calc({ played: { D23_PioneeringSpirit: 'p1' }, round: 6 }).length, 0);
assert.deepStrictEqual(brief({ certain: { p1: ['D2_DwellingPlan'] } }), ['p1:D2:renovate:certain']);
assert.deepStrictEqual(brief({ played: { D2_DwellingPlan: 'p1' } }), []);
assert.deepStrictEqual(brief({ played: { C24_BedintheGrainField: 'p1' } }), ['p1:C24:growth:played:hidden']);

// 基準：第一次看到的不算新的；空房間補滿後忘掉
{
  const t = L.createTracker();
  const room = (rooms) => calc({ played: { [T]: 'p1' }, board: { p1: { ...wood, rooms } } });
  assert.strictEqual(t.update(calc({ played: { [T]: 'p1' } }), false).length, 0);
  assert.strictEqual(t.update(room(3), true).length, 0, '農場狀態晚到：第一次也只當基準');
  assert.strictEqual(t.update(room(4), true).length, 0, '同一位再多一間不重複');
  assert.strictEqual(t.update(room(2), true).length, 0);
  assert.deepStrictEqual(t.update(room(3), true).map((a) => a.kind), ['room']);
  assert.strictEqual(t.update(calc({}), true).length, 0);
  assert.strictEqual(t.update(calc({ played: { [T]: 'p1' } }), true).length, 0, '打出的卡只提醒一次');
}

// ---------- 打包：每個執行環境都要載入同樣的檔 ----------
for (const f of ['manifest.json', 'manifest.firefox.json']) {
  const js = JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')).content_scripts.flatMap((c) => c.js);
  assert(js.indexOf('src/alerts.js') >= 0 && js.indexOf('src/alerts.js') < js.indexOf('src/content.js'), f);
  const build = fs.readFileSync(path.join(root, 'scripts', 'build-firefox.sh'), 'utf8');
  for (const x of js) assert(build.includes(x), `build-firefox.sh 沒有複製 ${x}`);
}

// ---------- 接到 content.js ----------
const boot = async ({ alerts = true, lang = 'tw' } = {}) => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://boardgamearena.com/1/agricola?table=1', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.chrome = { storage: { local: { get: async () => ({}), set: async () => {} } }, runtime: { sendMessage: () => Promise.resolve() } };
  w.fetch = async () => ({ ok: false }); // API 連不上時提醒也要能用
  w.console.warn = () => {};
  w.console.log = () => {};
  w.localStorage.setItem('agr-rec-lang', lang);
  const posted = [];
  w.postMessage = (m) => posted.push(m);
  w.eval(src('assist.js'));
  if (alerts) w.eval(src('alerts.js'));
  w.eval(src('content.js'));
  const send = async (kind, payload, wait = 30) => {
    w.dispatchEvent(new w.MessageEvent('message', { source: w, data: { source: 'agr-rec', kind, payload } }));
    await sleep(wait);
  };
  const sr = () => w.document.getElementById('agr-rec-host').shadowRoot;
  return {
    w,
    send,
    sr,
    strip: () => sr().querySelector('.alerts'),
    toasts: () => [...sr().querySelectorAll('.toast')].map((e) => e.textContent),
    assist: () => posted.filter((m) => m.kind === 'assist').pop().payload,
  };
};
const minor = (id, name, extra = {}) => ({ id, name, type: 'minor', ...extra });
const snap = (extra = {}) => ({
  tableId: 't', myId: 'me', isSpectator: false, isReplay: false, isBeginner: false, playerOrder: ['me', 'p1', 'p2'],
  players: { me: { id: 'me', name: '我', color: 'ff0000' }, p1: { id: 'p1', name: '張三', color: '00ff00' }, p2: { id: 'p2', name: '李四', color: '0000ff' } },
  playerCards: [minor('B80_HardPorcelain', '硬陶瓷', { location: 'inPlay', pId: 'p1' })],
  hand: [], draft: [], draftTurn: 1, draftTotal: 7, draftQuota: null, actions: [], ...extra,
});
const buy = (id, name, pid) => ['notif', { type: 'buyCard', args: { player_id: pid, card: minor(id, name) } }];
const board = (r1) => ({ me: { ...wood, placed: 0 }, p1: { ...wood, rooms: r1, placed: 0 }, p2: { ...wood, placed: 0 } });
const FLUSH = 1000;

(async () => {
  // 啟用：先有的只當基準
  {
    const t = await boot();
    await t.send('boardState', board(3)); // 農場狀態可能比快照先到
    await t.send('snapshot', snap());
    assert.strictEqual(t.strip().textContent, '', '還不知道牌桌類型：不顯示');
    await t.send('assistMode', { allowed: true, reason: 'friendly' }, FLUSH);
    assert.match(t.strip().textContent, /張三\s*空房間 3>2\s*換石頭 硬陶瓷/);
    assert(t.sr().querySelector('.wrap').classList.contains('collapsed'), '面板收合');
    assert(!t.strip().closest('.body'), '提醒列在 .body 外，收合也看得到');
    assert.deepStrictEqual(t.toasts(), [], '載入時不跳提示');

    // 新打出：跳一則
    await t.send(...buy('D13_Trowel', '小鏟子', 'p2'), FLUSH);
    assert.strictEqual(t.toasts().length, 1);
    assert.match(t.toasts()[0], /李四 打出 小鏟子（翻修）：隨時可翻修成石房/);
    assert.match(t.strip().textContent, /李四\s*翻修 小鏟子/);
    // 重新讀取：不重複
    await t.send('snapshot', snap(), FLUSH);
    assert.strictEqual(t.toasts().length, 1);
    // 一波很多張（重播跳步）：合併成一則、最多列 3 項
    for (const [id, n] of [['E21_SheepRug', '羊毛地毯'], ['B24_Lasso', '套索'], ['D124_Emissary', '特使'], ['A102_Grocer', '雜貨商']]) await t.send(...buy(id, n, 'p1'), 5);
    await sleep(FLUSH);
    assert.strictEqual(t.toasts().length, 2);
    assert.match(t.toasts()[1], /還有 2 項/);
    // 自己打的、沒在清單裡的：不提醒
    await t.send(...buy('C139_BasketmakersWife', '編籃者之妻', 'me'), 5);
    await t.send(...buy('A1_Nothing', '無', 'p1'), FLUSH);
    assert.strictEqual(t.toasts().length, 2);

    // 清除紀錄後重新讀取：只當基準
    t.w.confirm = () => true;
    t.sr().querySelector('[data-act="reset"]').click();
    await t.send('snapshot', snap({ playerCards: [minor('D13_Trowel', '小鏟子', { location: 'inPlay', pId: 'p2' })] }), FLUSH);
    assert.strictEqual(t.toasts().length, 2, '清除後不重跳');
    assert.match(t.strip().textContent, /小鏟子/);
    // 剛多出空房間
    await t.send('boardState', board(2));
    await t.send('boardState', board(3), FLUSH);
    assert.strictEqual(t.toasts().length, 3);
    assert.match(t.toasts()[2], /張三：有空房間，可以生人（房間 3 > 家人 2）/);
    // 途中變成停用：全部收掉
    await t.send('assistMode', { allowed: false, reason: 'arena' });
    assert.strictEqual(t.strip().textContent, '');
  }

  const pile = { draft: [minor('E21_SheepRug', '羊毛地毯'), minor('A1_Nothing', '無')] };
  // 農場狀態比啟用晚到：第一次也只當基準；輪抽標籤（API 連不上也有）
  {
    const t = await boot();
    await t.send('snapshot', snap(pile));
    await t.send('assistMode', { allowed: true, reason: 'friendly' });
    await t.send('boardState', board(3), FLUSH);
    assert.deepStrictEqual(t.toasts(), []);
    const { stats } = t.assist();
    assert.deepStrictEqual(Object.keys(stats), ['E21_SheepRug']);
    assert.strictEqual(stats.E21_SheepRug.alert, '生人・不怕佔');
    assert.match(stats.E21_SheepRug.tip, /不怕佔：生育格有別人也能用/);
  }
  // 競技場 / 排名賽 / 判斷不出來：什麼都沒有
  for (const reason of ['arena', 'ranked', 'unknown']) {
    const t = await boot();
    await t.send('snapshot', snap(pile));
    await t.send('assistMode', { allowed: false, reason });
    await t.send('boardState', board(2));
    await t.send(...buy('D13_Trowel', '小鏟子', 'p2'));
    await t.send('boardState', board(3), FLUSH);
    assert.strictEqual(t.strip().textContent, '', reason);
    assert.deepStrictEqual(t.toasts(), [], reason);
    assert.strictEqual(JSON.stringify(t.assist()), JSON.stringify({ enabled: false }), reason);
  }
  // 簡體：說明轉換，玩家名與卡名不轉
  {
    const t = await boot({ lang: 'cn' });
    await t.send('snapshot', snap());
    await t.send('assistMode', { allowed: true, reason: 'replay' });
    await t.send(...buy('D13_Trowel', '小鏟子', 'p1'), FLUSH);
    assert.match(t.strip().textContent, /張三\s*换石头 硬陶瓷\s*翻修 小鏟子/);
    assert.match(t.toasts()[0], /張三 打出 小鏟子（翻修）：随时可翻修成石房，木屋也能直接翻，不用放工人/);
  }
  // 沒有 alerts.js：照舊運作
  {
    const t = await boot({ alerts: false });
    await t.send('snapshot', snap(pile));
    await t.send('assistMode', { allowed: true, reason: 'friendly' });
    assert.strictEqual(t.strip().textContent, '');
    assert.deepStrictEqual(Object.keys(t.assist().stats), []);
  }
  console.log(`alerts tests OK (${Object.keys(L.CARDS).length} cards)`);
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
