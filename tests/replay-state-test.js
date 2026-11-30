// A replay must start from a clean state: the saved record (from the live game or an earlier
// viewing of the same replay) would otherwise show the whole final hand from the first pick on.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const saved = { version: 2, tableId: 't', myId: 'me', mine: ['A1_Old', 'B2_Old'], seen: ['A1_Old', 'B2_Old'], played: {}, cards: {} };

const run = async (isReplay) => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://boardgamearena.com/archive/archive/frame.html', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const store = { 'agr:t:me': JSON.parse(JSON.stringify(saved)) };
  const writes = [];
  w.chrome = {
    storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => { writes.push(...Object.keys(o)); Object.assign(store, o); } } },
    runtime: { sendMessage: () => Promise.resolve() },
  };
  w.localStorage.setItem('agr-rec-collapsed', 'no');
  w.eval(fs.readFileSync(path.join(__dirname, '..', 'src', 'content.js'), 'utf8'));
  w.dispatchEvent(
    new w.MessageEvent('message', {
      source: w,
      data: {
        source: 'agr-rec',
        kind: 'snapshot',
        payload: { tableId: 't', myId: 'me', isSpectator: false, isReplay, isBeginner: false, playerOrder: ['me', 'p1'],
          players: { me: { id: 'me', name: 'me', color: 'ff0000' }, p1: { id: 'p1', name: 'p1', color: '00ff00' } },
          playerCards: [], hand: [], draft: [], draftTurn: 1, draftTotal: 7, draftQuota: null, actions: [] },
      },
    })
  );
  await new Promise((r) => setTimeout(r, 800));
  const text = w.document.getElementById('agr-rec-host').shadowRoot.querySelector('.body').textContent;
  w.close();
  return { text, writes, store };
};

(async () => {
  const live = await run(false);
  assert.match(live.text, /我的牌（2）/, '實戰：讀回存檔');

  const replay = await run(true);
  assert.match(replay.text, /我的牌（0）/, '重播：不讀存檔，從頭開始');
  assert.ok(!replay.writes.includes('agr:t:me'), '重播不會覆蓋實戰的紀錄');
  assert.deepStrictEqual(replay.store['agr:t:me'].mine, saved.mine);
  console.log('replay state tests OK');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
