// Runs src/inject.js in jsdom against a fake `gameui` shaped like BGA's real gamedatas
// (cards = { visible, help }) and checks the snapshot it posts to content.js.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const card = (id, name, location) => ({ id, name, location, pId: null });

const farmer = (id, cls = '') => `<div class="agricola-meeple meeple-farmer ${cls}" data-id="${id}" data-color="ff0000"></div>`;
const space = (id, inner = '', n = 0) =>
  `<div class="action-card-holder" id="${id}"><div class="farmer-holder resource-holder-update">${inner}</div><div class="resource-holder" data-n="${n}"></div></div>`;
// 2 個家人在家、1 個臨時工人（98）停在第 2 回合格、2 個在備用區
const BOARD = `
  <div class="agricola-meeple meeple-farmer" data-color="ff0000"></div>
  <div id="reserve_1_farmer">${farmer(99)}${farmer(100)}</div>
  <div id="board-1"><i class="meeple-roomWood"></i><i class="meeple-roomWood"></i>${farmer(101)}${farmer(102)}</div>
  ${space('ActionForest', '', 3)}${space('ActionFishing', '', 2)}
  <div class="turn-action-container" id="turn_1">${space('ActionFencing')}</div>
  <div class="turn-action-container" id="turn_2">${farmer(98)}</div>`;

// info = 假的 tableinfos 回應；預設是已結束的牌桌
const run = (url, body = '', during = null, info = { status: 1, data: { status: 'archive', unranked: '0', options: { 201: { value: '2' } } } }, gameui = {}) =>
  new Promise((resolve, reject) => {
    const dom = new JSDOM(`<!doctype html><body>${body}</body>`, { url, runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
    w.CSS = { escape: (x) => String(x) }; // jsdom has no CSS.escape; ids here are plain
    w.fetch = async () => {
      if (!info) throw new Error('offline');
      return { json: async () => info };
    };
    const posted = [];
    w.addEventListener('message', (e) => {
      if (e.data && e.data.source === 'agr-rec') posted.push(JSON.parse(JSON.stringify(e.data))); // leave jsdom's realm
    });
    w.gameui = {
      game_name: 'agricola',
      table_id: 933562596,
      player_id: 1,
      notifqueue: { dispatchNotification() {} },
      gamedatas: {
        players: { 1: { id: 1, name: 'me', color: 'ff0000', no: 1 }, 2: { id: 2, name: 'opp', color: '008000', no: 2 } },
        playerorder: [1, 2],
        playerCards: [],
        // Real shape seen on BGA (Nov 2026): spaces on the board + round cards not revealed yet.
        cards: {
          visible: [card('ActionFishing', 'Fishing', 'board'), card('ActionLessons', 'Lessons', 'board'), card('ActionLessons4', 'Lessons', 'board')],
          help: [card('ActionWishChildren', 'Wish for Children', 'turn_5'), card('ActionFencing', 'Fencing', 'turn_1')],
        },
      },
    };
    Object.assign(w.gameui, gameui);
    w.eval(fs.readFileSync(path.join(__dirname, '..', 'src', 'inject.js'), 'utf8'));
    (async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await wait(1200);
      if (during) await during(w, posted, wait);
      w.close();
      resolve(posted);
    })().catch(reject);
  });

(async () => {
  const posted = await run('https://boardgamearena.com/archive/archive/frame.html?table=933562596');
  const snap = posted.find((m) => m.kind === 'snapshot');
  assert.ok(snap, 'inject.js posts a snapshot');
  assert.deepStrictEqual(
    snap.payload.actions.map((a) => a.id).sort(),
    ['ActionFencing', 'ActionFishing', 'ActionLessons', 'ActionLessons4', 'ActionWishChildren'],
    'actions come from cards.visible and cards.help'
  );
  assert.strictEqual(snap.payload.actions.find((a) => a.id === 'ActionWishChildren').name, 'Wish for Children');
  assert.strictEqual(snap.payload.isReplay, true, 'the replay iframe (/archive/archive/frame.html) counts as a replay');
  const mode = posted.find((m) => m.kind === 'assistMode');
  assert.deepStrictEqual(mode && mode.payload, { allowed: true, reason: 'replay' });

  // 啟用條件只看 BGA 回的牌桌狀態：進行中的競技場 / 排名賽，就算網址或 gameui 看起來像重播也要停用
  const table = (status, value, unranked = '0') => ({ status: 1, data: { status, unranked, options: { 201: { value } } } });
  const LIVE = 'https://boardgamearena.com/10/agricola?table=1';
  const FRAME = 'https://boardgamearena.com/archive/archive/frame.html?table=1';
  const like = { archive_uuid: 'x', instantaneousMode: true };
  for (const [url, info, gameui, want] of [
    [LIVE, table('play', '2'), {}, 'false arena'],
    [LIVE, table('play', '2'), like, 'false arena'],
    [FRAME, table('play', '2'), like, 'false arena'],
    [LIVE, table('play', '2', '1'), like, 'false arena'],
    [LIVE, table('play', '0'), like, 'false ranked'],
    [LIVE, table('play', '1'), {}, 'true friendly'],
    [LIVE, table('play', '0', '1'), {}, 'true unranked'],
    [LIVE, table('finished', '2'), {}, 'true replay'],
    [FRAME, null, like, 'false unknown'],
    [FRAME, { status: 0 }, like, 'false unknown'],
    [FRAME, { status: 1, data: {} }, like, 'false unknown'],
  ]) {
    const msgs = await run(url, '', null, info, gameui);
    const m = msgs.find((x) => x.kind === 'assistMode').payload;
    assert.strictEqual(`${m.allowed} ${m.reason}`, want, `${url} ${JSON.stringify(info)}`);
    assert.strictEqual(msgs.find((x) => x.kind === 'snapshot').payload.isReplay, url === FRAME);
  }

  // 臨時工人不算家人；有工人的格列在 taken；窄格徽章掛在下緣
  await run('https://boardgamearena.com/archive/archive/frame.html?table=933562596', BOARD, async (w, msgs, wait) => {
    const d = w.document;
    const last = (kind) => msgs.filter((m) => m.kind === kind).pop().payload;
    await wait(2500);
    assert.strictEqual(last('boardState')[1].family, 2, 'worker parked on a future round is not family');
    assert.deepStrictEqual(last('round'), { round: 1, acc: { ActionForest: 3, ActionFishing: 2, ActionFencing: 0 }, taken: [], work: null }, '沒有階段列：work 是 null');
    const f = (id) => d.querySelector(`[data-id="${id}"]`);
    d.querySelector('#ActionForest .farmer-holder').append(f(98));
    d.querySelector('#ActionForest > .resource-holder').dataset.n = '0';
    await wait(2500);
    assert.strictEqual(last('boardState')[1].family, 2, 'still not family once placed');
    assert.strictEqual(last('boardState')[1].placed, 1);
    assert.deepStrictEqual(last('round').taken, ['ActionForest']);
    // 階段列：亮第 2 格 = 工作階段；沒收成的回合只有 3 格
    const flow = d.createElement('div');
    flow.id = 'game-flow-panel';
    d.body.append(flow);
    const bar = (n, on) => (flow.innerHTML = Array.from({ length: n }, (_, i) => `<span class="gf-ph${i === on ? ' on' : ''}">x</span>`).join(''));
    for (const [n, on, want] of [[4, 1, true], [4, 2, false], [4, 3, false], [3, 1, true], [3, 0, false], [3, -1, null]]) {
      bar(n, on);
      await wait(2500);
      assert.strictEqual(last('round').work, want, `${n} 格亮第 ${on + 1} 格`);
    }
    // 用完回備用區；之後同一個工人真的出生，就算家人
    d.getElementById('reserve_1_farmer').append(f(98));
    await wait(2500);
    f(98).classList.add('child');
    d.querySelector('#ActionFishing .farmer-holder').append(f(98));
    await wait(2500);
    assert.strictEqual(last('boardState')[1].family, 3, 'same meeple born later counts');

    Object.defineProperty(d.getElementById('ActionFishing'), 'offsetWidth', { value: 62 });
    Object.defineProperty(d.getElementById('ActionFencing'), 'offsetWidth', { value: 115 });
    const p = { text: '先-0.9', level: 'p-bad', tip: '' };
    w.dispatchEvent(new w.MessageEvent('message', { source: w, data: { source: 'agr-rec', kind: 'assist', payload: { enabled: true, heat: {}, stats: {}, play: { ActionFishing: p, ActionFencing: p } } } }));
    await wait(500);
    assert.ok(d.querySelector('#ActionFishing > .agr-play.p-narrow'), 'narrow card: badge at the bottom');
    assert.ok(d.querySelector('#ActionFencing > .agr-play:not(.p-narrow)'));
  });
  console.log('inject tests OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
