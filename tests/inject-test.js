// Runs src/inject.js in jsdom against a fake `gameui` shaped like BGA's real gamedatas
// (cards = { visible, help }) and checks the snapshot it posts to content.js.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const card = (id, name, location) => ({ id, name, location, pId: null });

const run = (url) =>
  new Promise((resolve) => {
    const dom = new JSDOM('<!doctype html><body></body>', { url, runScripts: 'outside-only', pretendToBeVisual: true });
    const w = dom.window;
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
    w.eval(fs.readFileSync(path.join(__dirname, '..', 'src', 'inject.js'), 'utf8'));
    setTimeout(() => {
      w.close();
      resolve(posted);
    }, 1200);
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
  console.log('inject tests OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
