// Runs in the extension's isolated world. Receives events from inject.js,
// keeps the card-tracking state per table, persists it, and renders the panel.
(() => {
  if (window.__agrRecContent) return;
  window.__agrRecContent = true;

  const SOURCE = 'agr-rec';
  // Firefox exposes promise-based APIs as `browser`; Chrome as `chrome`.
  const ext = globalThis.browser || globalThis.chrome;
  const TYPE_LABEL = { occupation: '職業卡', minor: '次要發展卡', major: '主要發展卡' };

  let state = null;
  let storageKey = null;
  let panel = null;
  let queue = Promise.resolve();
  // 選牌輔助（src/assist.js）：assistMode 由 inject.js 判斷，assistStats 是 API 的卡片統計
  const Assist = globalThis.AgrAssist || null;
  // 對手提醒（src/alerts.js）：不存在時整個功能略過；啟用條件跟選牌輔助相同
  const Alerts = globalThis.AgrAlerts || null;
  const alertTracker = Alerts ? Alerts.createTracker() : null;
  let boardReady = false; // 收到過 boardState（空房間的基準要等它）
  let alertQueue = []; // 剛發生、還沒跳提示的提醒
  let alertTimer = null;
  // 賽後檢討（src/review.js）：整場的事件，只有已結束的牌桌 inject.js 才會送來
  const Review = globalThis.AgrReview || null;
  let reviewEvents = null;
  const reviewOpen = { review: true, timeline: false }; // 面板每次重畫，記住展開狀態
  let assistMode = null; // { allowed, reason }
  let assistStats = null; // { stats: {id: {...}}, meta, fetchedAt }
  let boardState = {}; // { pid: { family, rooms } }：inject.js 從畫面讀的農場狀態
  let playStats = null; // taiwan.im /api/v1/play：每回合第一個工人放哪格、各階段每多去一次多拿幾分
  let gameRound = 0; // 現在第幾回合（inject.js 從畫面讀；輪抽時 0）
  let gameWork = null; // 現在是不是工作階段（inject.js 讀階段列；null = 讀不到）
  let gameAcc = {}; // 各累積格現在堆了幾個
  let gameTaken = []; // 已經有工人的行動格

  const emptyState = () => ({
    version: 2,
    tableId: null,
    myId: null,
    isSpectator: false,
    isReplay: false,
    isBeginner: false,
    players: {},
    playerOrder: [],
    cards: {}, // id -> slim card (catalog of everything we've seen)
    seen: [], // ids seen in my draft piles
    mine: [], // ids that were ever in my hand
    pending: [], // ids selected in the current draft pile but not confirmed
    currentPile: [], // ids of the draft pile currently in front of me
    currentTurn: null, // draft turn of the pile in front of me
    trackedFrom: null, // first draft turn we recorded; > 1 means we missed piles (installed mid-draft)
    draftTotal: null, // total draft turns
    direction: 1, // +1: I pass to the next player in playerOrder, -1: to the previous one
    directionKnown: false, // set once draftWaiting tells us who passes to me
    passedPiles: [], // { ids, turn } piles I passed on and haven't seen come back yet
    passInfo: {}, // id -> { turn, returned } for the last time I passed it; returned = its pile came back without it
    returnedGroups: [], // { turn, ids }: cards missing from a pile when it came back, taken one-per-type by each successor
    pickQuota: null, // { occupation: 1, minor: 1 }: cards of each type a player takes per draft turn
    played: {}, // id -> player id who played it
    cardData: {}, // id -> full BGA card object, so the board overlay can render it after a reload
    myPicks: {}, // id -> draft round in which I took it
    guesses: {}, // id -> player id I *guess* took it; used as a hypothesis, never as fact
    draftOver: false,
    updatedAt: 0,
  });

  // ---------- helpers ----------

  const addUnique = (arr, id) => {
    if (!arr.includes(id)) arr.push(id);
  };
  const remove = (arr, id) => {
    const i = arr.indexOf(id);
    if (i >= 0) arr.splice(i, 1);
  };
  const remember = (card) => {
    if (!card || !card.id) return;
    const prev = state.cards[card.id] || {};
    // 沒名字（或名字就是 id）的不蓋掉之前記到的名字
    state.cards[card.id] = { ...prev, ...Object.fromEntries(Object.entries(card).filter(([k, v]) => v != null && !(k === 'name' && v === card.id))) };
  };
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  // ---------- persistence ----------

  const load = async (key) => {
    try {
      const res = await ext.storage.local.get(key);
      return res[key] || null;
    } catch (e) {
      console.warn('[agr-rec] load failed', e);
      return null;
    }
  };

  let saveTimer = null;
  const flush = () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    state.updatedAt = Date.now();
    ext.storage.local.set({ [storageKey]: state }).catch((e) => console.warn('[agr-rec] save failed', e));
  };
  const save = () => {
    if (!storageKey) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, 300);
  };
  // Don't lose the last debounced write when the page is reloaded or closed.
  window.addEventListener('pagehide', () => {
    if (saveTimer) flush();
  });

  // ---------- state transitions ----------

  // The pile in front of me is being replaced: whatever I didn't take was passed on.
  const finalizePile = () => {
    const passed = state.currentPile.filter((id) => !state.mine.includes(id) && !state.pending.includes(id));
    for (const id of passed) state.passInfo[id] = { turn: state.currentTurn, returned: false };
    if (passed.length) state.passedPiles.push({ ids: passed, turn: state.currentTurn });
    for (const id of state.pending) {
      addUnique(state.mine, id);
      if (state.myPicks[id] == null && state.currentTurn != null) state.myPicks[id] = state.currentTurn;
    }
    state.pending = [];
    state.currentPile = [];
  };

  const receivePile = (cards, turn) => {
    const ids = cards.map((c) => c.id);
    if (ids.length && ids.every((id) => state.currentPile.includes(id)) && ids.length === state.currentPile.length) return;
    finalizePile();
    if (turn != null) state.currentTurn = Number(turn);
    if (state.trackedFrom == null && state.currentTurn != null) state.trackedFrom = state.currentTurn;
    for (const c of cards) {
      remember(c);
      addUnique(state.seen, c.id);
    }
    // A pile I passed earlier came back: whatever is missing was picked by the players it went through.
    state.passedPiles = state.passedPiles.filter((p) => {
      if (!p.ids.some((id) => ids.includes(id))) return true;
      const missing = p.ids.filter((id) => !ids.includes(id));
      for (const id of missing) state.passInfo[id] = { turn: p.turn, returned: true };
      if (missing.length) state.returnedGroups.push({ turn: p.turn, ids: missing });
      return false;
    });
    state.currentPile = ids;
  };

  // Players a pile reaches after I pass it: successors[0] is the one I pass to.
  const successors = () => {
    const order = state.playerOrder.length ? state.playerOrder : Object.keys(state.players);
    const n = order.length;
    const i = order.indexOf(state.myId);
    if (i < 0 || n < 2) return [];
    return Array.from({ length: n - 1 }, (_, j) => order[(((i + state.direction * (j + 1)) % n) + n) % n]);
  };

  // The pile a card I passed on was in, as far as the exclusion rule is concerned.
  const groupOf = (id) => state.returnedGroups.find((g) => g.ids.includes(id)) || state.passedPiles.find((p) => p.ids.includes(id));
  const typeOf = (id) => state.cards[id] && state.cards[id].type;

  // Who could hold a card I passed on: the players the pile can reach before it
  // returns to me or the draft ends. With `useGuesses`, my guesses count like plays:
  // a guessed card is with the guessed player, who is ruled out for its pile-mates.
  const candidatesFor = (id, useGuesses = true) => {
    const info = state.passInfo[id];
    const succ = successors();
    if (!info) return succ;
    let hops = succ.length;
    if (!info.returned && state.draftTotal != null && info.turn != null) hops = Math.min(hops, state.draftTotal - info.turn);
    let cands = succ.slice(0, Math.max(0, hops));

    // Each player takes exactly one card of a type from a pile per turn (when the quota is 1).
    // So if someone played another same-type card from the same pile, they can't hold this one.
    const type = typeOf(id);
    if (state.pickQuota && state.pickQuota[type] === 1) {
      const group = groupOf(id);
      if (group) {
        const holderOf = (o) => state.played[o] || (useGuesses && state.guesses[o]);
        const excluded = group.ids.filter((o) => o !== id && holderOf(o) && typeOf(o) === type).map(holderOf);
        cands = cands.filter((pid) => !excluded.includes(pid));
      }
    }
    const guess = useGuesses && state.guesses[id];
    if (guess && cands.includes(guess)) return [guess];
    return cands;
  };

  // Drop guesses that facts have since contradicted; returns a note for each one dropped.
  const pruneGuesses = () => {
    const notes = [];
    for (const [id, pid] of Object.entries(state.guesses)) {
      const name = (state.players[pid] || { name: pid }).name;
      const card = cardName(id);
      if (state.played[id]) {
        if (state.played[id] !== pid) {
          const by = (state.players[state.played[id]] || { name: state.played[id] }).name;
          notes.push(conv(`猜錯了：你猜 ${name} 有「${card}」，但 ${by} 打出了它`));
        }
        delete state.guesses[id];
      } else if (state.mine.includes(id) || !candidatesFor(id, false).includes(pid)) {
        notes.push(conv(`「${card}」不可能在 ${name} 手上了，已取消這個猜測`));
        delete state.guesses[id];
      }
    }
    return notes;
  };

  // Guess that `pid` took card `id` (or clear the guess with pid = null). A player takes one
  // card of each type per pile, so guessing him for one card replaces any earlier guess of
  // him for a same-type card of the same pile.
  const setGuess = (id, pid) => {
    if (!pid) {
      delete state.guesses[id];
      return;
    }
    if (!candidatesFor(id, false).includes(pid)) return; // he can't have it
    const group = groupOf(id);
    for (const [o, p] of Object.entries(state.guesses)) {
      if (o !== id && p === pid && group && group.ids.includes(o) && typeOf(o) === typeOf(id)) delete state.guesses[o];
    }
    state.guesses[id] = pid;
  };

  // `byPlayer` comes from args.player_id: for buyAndPassCard the card object already
  // reflects the post-pass state, so card.pId/location are not reliable for "who played it".
  // Only the first play counts: that's the player who drafted the card. A travelling card
  // replayed by the player it was passed to must not move it, or the one-per-type exclusion
  // would wrongly rule that player out for the other cards of its draft pile.
  const markPlayed = (card, byPlayer) => {
    const pid = byPlayer || (card && card.pId);
    if (!card || !card.id || pid == null) return;
    remember(card);
    if (!state.played[card.id]) state.played[card.id] = String(pid);
    remove(state.pending, card.id);
  };

  const applySnapshot = (s) => {
    Object.assign(state, {
      tableId: s.tableId,
      myId: s.myId,
      isSpectator: s.isSpectator,
      isReplay: s.isReplay,
      isBeginner: s.isBeginner,
      players: s.players,
      playerOrder: s.playerOrder,
    });
    if (s.draftTotal != null) state.draftTotal = s.draftTotal;
    if (s.draftQuota) state.pickQuota = s.draftQuota;
    if (Array.isArray(s.actions) && s.actions.length) state.actions = s.actions;
    for (const c of s.playerCards) {
      remember(c);
      if (c.location === 'inPlay' && c.pId) state.played[c.id] = c.pId;
      if (c.location === 'hand' && c.pId === s.myId) addUnique(state.mine, c.id);
    }
    // During the draft, the pile in front of me lives in players[me].hand with location "draft".
    const pile = [...s.draft];
    for (const c of s.hand) {
      remember(c);
      if (c.location === 'draft') pile.push(c);
      else addUnique(state.mine, c.id);
    }
    if (pile.length) receivePile(pile, s.draftTurn);
  };

  const applyNotif = ({ type, args }) => {
    if (args.player_id && state.myId && args.player_id !== state.myId && /Draft|draft|refreshHand/.test(type)) return;
    switch (type) {
      case 'newDraftPile':
        if (args.type && typeof args.type === 'object') state.pickQuota = args.type;
        receivePile(args.cards || [], args.turn);
        break;
      case 'draftWaiting': {
        const order = state.playerOrder;
        const i = order.indexOf(state.myId);
        const pred = args.predecessorId != null ? String(args.predecessorId) : null;
        if (i >= 0 && pred && order.length > 2) {
          if (order[(i - 1 + order.length) % order.length] === pred) state.direction = 1;
          else if (order[(i + 1) % order.length] === pred) state.direction = -1;
        }
        if (pred) state.directionKnown = true;
        break;
      }
      case 'draftProgress':
        if (args.total != null) state.draftTotal = Number(args.total);
        break;
      // Selection notifs carry only { cardId, pos }, not a card object.
      case 'addCardToDraftSelection': {
        const id = args.cardId || (args.card && args.card.id);
        if (id) addUnique(state.pending, id);
        break;
      }
      case 'removeCardFromDraftSelection': {
        const id = args.cardId || (args.card && args.card.id);
        if (id) remove(state.pending, id);
        break;
      }
      case 'confirmDraftSelection':
        if (args.card) {
          remember(args.card);
          remove(state.pending, args.card.id);
          addUnique(state.mine, args.card.id);
          if (state.myPicks[args.card.id] == null && state.currentTurn != null) state.myPicks[args.card.id] = state.currentTurn;
        }
        break;
      case 'clearDraftPools':
        finalizePile();
        break;
      case 'draftIsOver':
        finalizePile();
        state.draftOver = true;
        break;
      case 'refreshHand':
        for (const c of args.hand || []) {
          remember(c);
          addUnique(state.mine, c.id);
        }
        break;
      case 'buyCard':
      case 'buyAndPassCard':
      case 'buyAndDestroyCard':
        markPlayed(args.card, args.player_id);
        break;
      default:
        // livingHand* etc.: keep any cards we see in the catalog for now.
        if (args.card) remember(args.card);
        for (const c of args.cards || []) remember(c);
    }
  };

  // ---------- panel ----------

  const STYLE = `
    :host { all: initial; }
    .wrap { position: fixed; z-index: 2147483000; width: 300px; max-height: 70vh; display: flex; flex-direction: column;
      font: 12px/1.4 -apple-system, "PingFang TC", "Microsoft JhengHei", sans-serif; color: #2b2116;
      background: #fbf6ea; border: 1px solid #b89b6a; border-radius: 8px; box-shadow: 0 6px 20px rgba(0,0,0,.25); }
    .head { display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: #6b4f2a; color: #fff;
      border-radius: 7px 7px 0 0; cursor: move; user-select: none; }
    .head b { flex: 1; font-size: 13px; }
    .head button { all: unset; cursor: pointer; padding: 0 4px; font-size: 12px; opacity: .85; }
    .head button:hover { opacity: 1; }
    .body { overflow: auto; padding: 6px 8px 8px; }
    .collapsed .body { display: none; }
    .alerts { flex: none; max-height: 24vh; overflow: auto; padding: 4px 8px; background: #fff0d9; border-bottom: 1px solid #e2c48f; border-radius: 0 0 7px 7px; }
    .alerts:empty { display: none; }
    .alert-row { margin: 2px 0; line-height: 1.6; }
    .al { display: inline-block; padding: 0 5px; border-radius: 7px; color: #fff; font-size: 11px; line-height: 16px; cursor: help; }
    .al-room, .al-growth { background: #b02e1f; }
    .al-renovate { background: #a5561c; }
    .al-cut { background: #6a3d9a; }
    .al-shared { background: #2f5d8a; }
    .al-extra { background: #3a7d44; }
    .al-convert { background: #4d6b7d; }
    .al-held { opacity: .7; }
    details > summary { cursor: pointer; margin: 8px 0 4px; font-size: 12px; font-weight: 700; color: #6b4f2a; }
    .rv { margin: 3px 0; line-height: 1.5; }
    .rv-r { display: inline-block; min-width: 3.6em; color: #7a6548; font-weight: 600; }
    .rv-key { color: #a5561c; font-weight: 600; }
    .meta { color: #7a6548; margin-bottom: 4px; }
    h4 { margin: 8px 0 4px; font-size: 12px; color: #6b4f2a; border-bottom: 1px solid #e2d3b4; padding-bottom: 2px; }
    h5 { margin: 4px 0 2px; font-size: 11px; color: #7a6548; font-weight: 600; }
    .list { display: flex; flex-wrap: wrap; gap: 6px 4px; padding-top: 4px; }
    .card { position: relative; padding: 1px 5px; border-radius: 4px; border: 1px solid; white-space: nowrap; }
    .card small { opacity: .6; margin-left: 2px; }
    .card.possible { border-style: dashed; opacity: .85; }
    .card.certain { opacity: .85; }
    .badge { position: absolute; top: -6px; right: -6px; width: 13px; height: 13px; border-radius: 50%;
      font: bold 9px/13px -apple-system, sans-serif; font-style: normal; text-align: center; color: #fff; }
    .b-played { background: #3a7d44; }
    .b-certain { background: #b03a2e; }
    .b-possible { background: #8a7a5c; }
    .b-guessed { background: #7b4bb3; }
    .card.guessed { border-color: #7b4bb3; box-shadow: inset 0 0 0 1px #7b4bb3; opacity: .85; }
    .card.by-guess { border-color: #7b4bb3; }
    .card.by-guess .badge { background: #7b4bb3; }
    .toast { position: fixed; z-index: 2147483001; left: 50%; top: 12px; transform: translateX(-50%); max-width: 420px; white-space: pre-line;
      padding: 8px 12px; border-radius: 8px; background: #4a2f70; color: #fff; font: 13px/1.4 -apple-system, "PingFang TC", sans-serif;
      box-shadow: 0 4px 14px rgba(0,0,0,.3); }
    .legend { display: flex; gap: 10px; margin: 2px 0 4px; color: #7a6548; }
    .legend .badge { position: static; display: inline-block; margin-right: 3px; vertical-align: -2px; }
    .counts { font-weight: normal; margin-left: 4px; }
    .occupation { background: #fff3c4; border-color: #d8b84a; }
    .minor { background: #ffe1c7; border-color: #d98b4a; }
    .major { background: #e3e3e3; border-color: #999; }
    .seen { box-shadow: inset 0 0 0 1px #3a7d44; }
    .empty { color: #9b8a70; font-style: italic; }
    .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 4px; vertical-align: middle; }
    table.heat { width: 100%; border-collapse: collapse; margin-top: 2px; font-variant-numeric: tabular-nums; }
    table.heat th, table.heat td { padding: 1px 3px; text-align: right; border-bottom: 1px solid #efe4cc; }
    table.heat td.an { text-align: left; white-space: nowrap; }
    table.heat .tot { font-weight: bold; color: #b02e1f; }
    table.heat .alt { color: #9b8a70; }
    table.heat .cmb { font-weight: bold; color: #6a3d9a; }
    table.heat td.opp { color: #b23a2e; font-weight: bold; white-space: nowrap; }
    table.combo td.an { max-width: 110px; overflow: hidden; text-overflow: ellipsis; }
    .heat-switch { float: right; }
    .heat-switch button { font: inherit; font-size: 11px; padding: 0 6px; margin-left: 2px; border: 1px solid #c9b58e; border-radius: 8px;
      background: #fff8ea; color: #6b5a3c; cursor: pointer; }
    .heat-switch button.on { background: #b02e1f; border-color: #b02e1f; color: #fff; }
    table.heat td.me { color: #2f5d8a; }
    table.heat th .dot { margin: 0; }
  `;

  // Status badges in a card's top-right corner.
  const BADGE = { played: '✓', certain: '★', possible: '?', guessed: '✎' };

  // `status` drives the badge; data-* attributes describe the claim for tests and tooling.
  const cardChip = (id, { extraClass = '', status = '', cands = null, tip = '', round = '' } = {}) => {
    const c = state.cards[id] || { id, name: id };
    const num = c.numbering || id.split('_')[0];
    const name = cardName(id);
    const title = `${name} (${num})${tip ? '\n' + tip : ''}`;
    const badge = BADGE[status] ? `<i class="badge b-${status}">${BADGE[status]}</i>` : '';
    return `<span class="card ${esc(c.type || '')} ${status} ${extraClass}" data-id="${esc(id)}" data-status="${esc(status)}"${
      cands ? ` data-cands="${esc(cands.join(','))}"` : ''
    }${round ? ` data-round="${esc(round)}"` : ''} title="${esc(title)}">${esc(name)}<small>${esc(num)}</small>${badge}</span>`;
  };

  const byType = (ids) => {
    const groups = {};
    for (const id of ids) {
      const t = (state.cards[id] && state.cards[id].type) || 'other';
      (groups[t] = groups[t] || []).push(id);
    }
    return ['occupation', 'minor', 'major', 'other']
      .filter((t) => groups[t])
      .map((t) => `<h5>${TYPE_LABEL[t] || '其他'}（${groups[t].length}）</h5><div class="list">${groups[t].map((id) => cardChip(id)).join('')}</div>`)
      .join('');
  };

  const pname = (pid) => (state.players[pid] || { name: pid }).name;
  const typeRank = (id) => ({ occupation: 0, minor: 1, major: 2 })[state.cards[id] && state.cards[id].type] ?? 3;
  // The draft turn in which `pid` would have taken card `id`: a pile I pass on in turn t
  // reaches the k-th player after me in turn t + k.
  const roundFor = (id, pid) => {
    const info = state.passInfo[id];
    const k = successors().indexOf(pid);
    return info && info.turn != null && k >= 0 ? info.turn + k + 1 : null;
  };
  // Labels are from my point of view: which of my picks the card was passed on at.
  // e.g. "我第5輪傳出 4選1": it was in the pile I passed on at my 5th pick, and if `pid` has
  // it, he chose it among these 4 cards of its type.
  const passLabel = (id, choices = 1) => {
    const info = state.passInfo[id];
    if (!info || info.turn == null) return '';
    return conv(choices > 1 ? `我第${info.turn}輪傳出 ${choices}選1` : `我第${info.turn}輪傳出`);
  };
  const roundLabel = (id, pid, choices = 1) => (roundFor(id, pid) == null ? '' : passLabel(id, choices));
  const possibleTip = (id, cands, choiceOf = () => 1) => {
    const orDiscarded = state.passInfo[id].returned ? '' : conv('，或已被棄');
    const who = cands.map((pid) => {
      const k = choiceOf(id, pid);
      return `${pname(pid)}${k > 1 ? `（${conv(`${k}選1`)}）` : ''}`;
    });
    const from = passLabel(id);
    return `${from ? from + ' · ' : ''}${conv('可能')}：${who.join(' / ')}${orDiscarded}`;
  };
  const certainTip = (id) => `${conv('確定在他手上')}${passLabel(id) ? `（${passLabel(id)}）` : ''}`;

  // Where each card I passed on can be: certain (pile came back without it and only one
  // player could have taken it), possible (one of several players, or maybe discarded),
  // or discarded (nobody could reach it before the draft ended).
  // Results that only hold because of my guesses are flagged in `byGuess`, so they're never
  // shown like facts; `guessed` holds the guessed cards themselves.
  const computeHoldings = () => {
    const mine = new Set(state.mine);
    const certain = {};
    const possible = {};
    const guessed = {};
    const discarded = [];
    const byGuess = new Set();
    for (const id of state.seen) {
      if (mine.has(id) || state.played[id] || state.currentPile.includes(id) || !state.passInfo[id]) continue;
      const cands = candidatesFor(id);
      const g = state.guesses[id];
      if (g && cands.length === 1 && cands[0] === g) {
        (guessed[g] = guessed[g] || []).push(id);
        continue;
      }
      if (cands.join() !== candidatesFor(id, false).join()) byGuess.add(id);
      if (!cands.length) discarded.push(id);
      else if (state.passInfo[id].returned && cands.length === 1) (certain[cands[0]] = certain[cands[0]] || []).push(id);
      else for (const pid of cands) (possible[pid] = possible[pid] || []).push({ id, cands });
    }
    for (const list of Object.values(guessed)) list.sort((a, b) => typeRank(a) - typeRank(b));
    for (const list of Object.values(certain)) list.sort((a, b) => typeRank(a) - typeRank(b));
    for (const list of Object.values(possible)) list.sort((a, b) => typeRank(a.id) - typeRank(b.id));

    // A player takes exactly one card of each type from each pile, and in a given round he
    // sees exactly one of my piles. So his candidates of one type for one round are "pick 1
    // of K": count K per (player, round, type).
    const groupKey = (id, pid) => `${pid}|${roundFor(id, pid)}|${state.cards[id] && state.cards[id].type}`;
    const sizes = {};
    for (const [pid, ids] of Object.entries(certain)) for (const id of ids) sizes[groupKey(id, pid)] = (sizes[groupKey(id, pid)] || 0) + 1;
    for (const [pid, list] of Object.entries(possible)) for (const { id } of list) sizes[groupKey(id, pid)] = (sizes[groupKey(id, pid)] || 0) + 1;
    const choiceOf = (id, pid) => sizes[groupKey(id, pid)] || 1;

    return { certain, possible, guessed, discarded, byGuess, choiceOf };
  };

  const guessTip = (id) => `${conv('你猜在他手上')}${passLabel(id) ? `（${passLabel(id)}）` : ''}`;
  const BY_GUESS = () => conv('（依你的猜測）');

  // Ask inject.js to draw certain / possible cards next to each opponent's played cards.
  const loadBoardOverlay = () => {
    try {
      return localStorage.getItem('agr-rec-board') !== 'off';
    } catch (e) {
      return true;
    }
  };
  let boardOverlay = loadBoardOverlay();

  // Possible cards with more candidates than this stay in the panel only: right after a
  // 4-player draft most cards could be with any opponent, and drawing them all would
  // swamp the board without telling you anything.
  const BOARD_MAX_CANDIDATES = 2;

  // The draft round in which opponent `pid` took a card he has played.
  //  - A card I passed on: exact, from the pile's path (same as the ghosts' round).
  //  - A card I never saw: he took it before its pile reached me. A pile travels from its
  //    owner towards me, so the k-th player after me only sees piles before I do if they
  //    start at or before him: k piles, in rounds 1..k. For the player I pass to (and the
  //    opponent in a 2-player game) that's round 1 only, i.e. his first pick. My
  //    predecessor sees every pile right before me, so his unseen cards span rounds 1..n-1.
  // Only first plays count (state.played keeps the drafter), so travelling minors passed
  // on to someone else don't get mislabeled.
  const playedRound = (id, pid) => {
    // Only drafted cards: major improvements are bought from the shared board.
    const type = state.cards[id] && state.cards[id].type;
    if (type !== 'occupation' && type !== 'minor') return null;
    if (state.passInfo[id]) {
      const r = roundFor(id, pid);
      return r == null ? null : { lo: r, hi: r };
    }
    if (state.seen.includes(id) || state.trackedFrom !== 1 || !state.draftOver) return null;
    const succ = successors();
    const k = succ.indexOf(pid) + 1;
    if (k < 1) return null;
    const hi = Math.min(k, state.draftTotal || Infinity);
    return { lo: 1, hi };
  };
  const playedLabel = (id, pid) => {
    const r = playedRound(id, pid);
    if (!r) return '';
    if (r.hi === 1) return conv('首選');
    return state.passInfo[id] ? passLabel(id) : conv('我沒看過');
  };
  // My own cards: the round I confirmed each pick in is recorded exactly.
  const myLabel = (id) => {
    const r = state.myPicks[id];
    if (r == null) return '';
    return conv(r === 1 ? '首選' : `我第${r}輪選`);
  };

  const pushGhosts = (holdings) => {
    const byPlayer = {};
    if (boardOverlay) {
      for (const pid of Object.keys(state.players)) {
        if (pid === state.myId) continue;
        const flag = (id, tip) => (holdings.byGuess.has(id) ? { byGuess: true, tip: tip + BY_GUESS() } : { tip });
        const items = [
          ...(holdings.guessed[pid] || []).map((id) => ({ id, status: 'guessed', tip: guessTip(id), round: passLabel(id) })),
          ...(holdings.certain[pid] || []).map((id) => ({ id, status: 'certain', round: passLabel(id), ...flag(id, certainTip(id)) })),
          ...(holdings.possible[pid] || [])
            .filter(({ cands }) => cands.length <= BOARD_MAX_CANDIDATES)
            .map(({ id, cands }) => ({
              id,
              status: 'possible',
              round: roundLabel(id, pid, holdings.choiceOf(id, pid)),
              ...flag(id, possibleTip(id, cands, holdings.choiceOf)),
            })),
        ]
          .filter((it) => state.cardData[it.id])
          .map((it) => ({ ...it, card: state.cardData[it.id] }));
        if (items.length) byPlayer[pid] = items;
      }
    }
    // Cards too widely spread to put on one opponent's board go in a shared pool under the
    // central action board, once each, ordered by the round I passed them on.
    const pool = [];
    if (boardOverlay) {
      const seenIds = new Set();
      for (const list of Object.values(holdings.possible)) {
        for (const { id, cands } of list) {
          if (cands.length <= BOARD_MAX_CANDIDATES || seenIds.has(id) || !state.cardData[id]) continue;
          seenIds.add(id);
          const round = passLabel(id);
          pool.push({
            id,
            status: 'possible',
            tip: possibleTip(id, cands, holdings.choiceOf) + (holdings.byGuess.has(id) ? BY_GUESS() : ''),
            byGuess: holdings.byGuess.has(id),
            round,
            cands: cands.map((pid) => ({ pid, name: pname(pid) })), // for the guess menu
            card: state.cardData[id],
          });
        }
      }
      const passTurn = (id) => (state.passInfo[id] && state.passInfo[id].turn) || 0;
      pool.sort((a, b) => passTurn(a.id) - passTurn(b.id) || typeRank(a.id) - typeRank(b.id));
    }
    const poolTitle = conv(`三個對手都可能（${pool.length}）`);
    // Round tags for real cards: everyone's played cards, plus the cards in my hand.
    const playedTags = {};
    if (boardOverlay) {
      for (const [id, pid] of Object.entries(state.played)) {
        const label = pid === state.myId ? myLabel(id) : playedLabel(id, pid);
        if (label) playedTags[id] = label;
      }
      for (const id of state.mine) {
        if (!playedTags[id] && myLabel(id)) playedTags[id] = myLabel(id);
      }
    }
    const guessLabels = { guess: conv('✎ 猜是他的'), unguess: conv('取消猜測'), pick: conv('猜是誰的：'), board: conv('推測的牌') };
    window.postMessage(
      { source: SOURCE, kind: 'ghosts', payload: { byPlayer, pool, poolTitle, playedTags, guessLabels } },
      window.location.origin
    );
  };

  // ---------- 選牌輔助 ----------

  const ASSIST_OFF = {
    arena: '競技場對局中停用',
    ranked: '排名賽中停用',
    unknown: '無法確認牌桌類型，未啟用',
  };
  const assistOn = () => !!(Assist && assistMode && assistMode.allowed);
  const pct = (x) => (x == null ? '–' : `${Math.round(x * 100)}%`);
  const actionName = (a) => a.zh || a.name || a.id;

  // 每張卡對誰、以什麼確定程度算進熱度
  const heatContributions = (holdings) => {
    const out = [];
    for (const [id, pid] of Object.entries(state.played)) out.push({ cardId: id, pid, status: pid === state.myId ? 'minePlayed' : 'played' });
    for (const [pid, ids] of Object.entries(holdings.certain)) for (const id of ids) out.push({ cardId: id, pid, status: 'certain' });
    for (const [pid, ids] of Object.entries(holdings.guessed)) for (const id of ids) out.push({ cardId: id, pid, status: 'guessed' });
    for (const [pid, list] of Object.entries(holdings.possible)) for (const { id } of list) out.push({ cardId: id, pid, status: 'possible' });
    for (const id of state.mine) if (!state.played[id]) out.push({ cardId: id, pid: state.myId, status: 'mine' });
    // 農場狀態（例如符合生育條件）造成的需求
    out.push(...Assist.stateDemands(boardState));
    return out;
  };

  const descOf = (id) =>
    (state.cardData[id] && state.cardData[id].desc) || (assistStats && assistStats.stats[id] && assistStats.stats[id].descEn) || [];

  // 熱度模式：now = 現況（只算已打出 + 農場狀態），all = 大局（再加推論的手牌）。版圖徽章顯示選中的那種。
  const HEAT_MODES = { now: '現況', all: '大局' };
  let heatMode = (() => {
    try {
      return localStorage.getItem('agr-rec-heat') === 'all' ? 'all' : 'now';
    } catch (e) {
      return 'now';
    }
  })();

  // 回傳 { now, all } 兩種熱度
  const computeAssist = (holdings) => {
    if (!assistOn() || !(state.actions || []).length) return null;
    const args = { actions: state.actions, contributions: heatContributions(holdings), descOf, myId: state.myId };
    return { now: Assist.computeHeat({ ...args, scope: 'now' }), all: Assist.computeHeat({ ...args, scope: 'all' }) };
  };

  const STATUS_LABEL = { played: '已打出', certain: '確定', guessed: '猜測', possible: '可能', mine: '手上', minePlayed: '已打出', state: '', stateUrgent: '' };
  // BGA 給的名字（已翻譯）優先；沒有（或舊存檔裡名字就是 id）就用 API 的中文名，再不行才顯示 id
  const cardName = (id) => {
    const n = state.cards[id] && state.cards[id].name;
    return (n && n !== id && n) || (assistStats && assistStats.stats[id] && assistStats.stats[id].zh) || id;
  };
  // 熱度來源的說明：卡片（附確定程度）或農場狀態（例如「可生育」）
  const sourceLabel = (c) =>
    c.cardId ? `${cardName(c.cardId)}${STATUS_LABEL[c.status] ? `（${conv(STATUS_LABEL[c.status])}）` : ''}` : conv(c.label || '');

  // ---------- 組合：牌包裡的牌跟我已選（手牌）/ 已打出的牌搭不搭 ----------
  const COMBO_MIN = 0.5; // 低於這個不顯示
  let comboCtxCache = null; // { stats, mean }
  const myComboIds = () => [...new Set([...state.mine, ...Object.keys(state.played).filter((id) => state.played[id] === state.myId)])];
  const comboCtx = () => {
    if (!comboCtxCache || comboCtxCache.stats !== assistStats.stats) comboCtxCache = { stats: assistStats.stats, mean: Assist.routeMean(assistStats.stats) };
    const byId = Object.fromEntries((state.actions || []).map((a) => [a.id, a]));
    return {
      stats: assistStats.stats,
      mean: comboCtxCache.mean,
      descOf,
      tokenIndex: (state.actions || []).length ? Assist.buildTokenIndex(state.actions) : null,
      nameOf: cardName,
      actionName: (id) => (byId[id] ? actionName(byId[id]) : id),
      spaceZh: Object.fromEntries(((assistStats.meta && assistStats.meta.spaces) || []).map((x) => [x.id, x.zh])),
    };
  };
  const computeCombos = () => {
    if (!assistOn() || !assistStats || !state.currentPile.length) return {};
    const ctx = comboCtx();
    const mine = myComboIds();
    const out = {};
    if (!mine.length) return out;
    for (const id of state.currentPile) if (!mine.includes(id)) out[id] = Assist.comboFor(id, mine, ctx);
    return out;
  };

  // 對手要：牌包裡的牌跟對手已打出（1）/ 確定、猜測在手上（0.7）的牌，最好一組 ≥ OPP_COMBO_MIN 才標。
  // 「可能」不算（候選太多）；小幫助（1 分）也不算，只標強搭配以上，避免滿版都是。
  const OPP_COMBO_MIN = 1.4;
  const OPP_W = { played: 1, certain: 0.7, guessed: 0.7 };
  const computeOppCombos = (holdings) => {
    if (!assistOn() || !assistStats || !state.currentPile.length || !holdings) return {};
    const ctx = comboCtx();
    const byOpp = {};
    const add = (pid, id, status) => {
      if (pid === state.myId) return;
      (byOpp[pid] = byOpp[pid] || []).push({ id, w: OPP_W[status], status });
    };
    for (const [id, pid] of Object.entries(state.played)) add(pid, id, 'played');
    for (const [pid, ids] of Object.entries(holdings.certain)) for (const id of ids) add(pid, id, 'certain');
    for (const [pid, ids] of Object.entries(holdings.guessed)) for (const id of ids) add(pid, id, 'guessed');
    const out = {};
    for (const id of state.currentPile) {
      const hits = Object.entries(byOpp)
        .map(([pid, list]) => ({ pid, ...Assist.comboAgainst(id, list, ctx) }))
        .filter((h) => h.score >= OPP_COMBO_MIN)
        .sort((x, y) => y.score - x.score);
      if (hits.length) out[id] = hits;
    }
    return out;
  };
  const oppTip = (hits) =>
    conv('對手要（跟對手的牌搭）：\n') +
    hits.map((h) => `・${pname(h.pid)}：${cardName(h.with)}（${conv(STATUS_LABEL[h.status])}）${h.score.toFixed(1)}：${conv(h.reasons.join('；'))}`).join('\n');

  // 我自己的牌（手牌 + 已打出）彼此的組合，打牌階段決定先打哪張用
  const MY_COMBO_MIN = 1;
  const myCombosHtml = () => {
    if (!assistOn() || !assistStats) return '';
    const ids = myComboIds();
    if (ids.length < 2) return '';
    const ctx = comboCtx();
    const list = Assist.combosWithin(ids, ctx, MY_COMBO_MIN).slice(0, 8);
    if (!list.length) return '';
    const mark = (id) => (state.played[id] === state.myId ? conv('（已打出）') : '');
    return `<h4>我的組合（手牌 + 已打出）</h4>
      <table class="heat combo"><tbody>${list
        .map(
          (p) =>
            `<tr title="${esc(conv(p.reasons.join('；')))}"><td class="an">${esc(cardName(p.a))}${mark(p.a)} ＋ ${esc(cardName(p.b))}${mark(p.b)}</td><td class="${
              p.score >= 2 ? 'cmb' : 'alt'
            }">${p.score.toFixed(1)}</td><td class="an alt">${esc(conv(p.reasons[0] || ''))}</td></tr>`
        )
        .join('')}</tbody></table>`;
  };
  const comboTip = (c) =>
    conv(`組合（跟你已選 / 已打出的牌）：+${c.total.toFixed(1)}\n`) +
    c.pairs
      .slice(0, 4)
      .map((p) => `・${cardName(p.with)} ${p.score.toFixed(1)}：${conv(p.reasons.join('；') || '')}`)
      .join('\n');

  // 搭配潛力（API boost）：有引擎級搭檔，或強搭配以上的搭檔 ≥ 3 張。還沒選牌時也看得到。
  const boostOf = (id) => {
    const b = assistStats && assistStats.stats[id] && assistStats.stats[id].boost;
    return b && (b.max >= 3 || b.strong >= 3) ? b : null;
  };
  const boostText = (b) => (b ? `${b.max >= 3 ? '★' : ''}${b.strong}` : '');
  const boostTip = (b) => conv(`搭配潛力：強搭配以上的搭檔 ${b.strong} 張${b.max >= 3 ? '，其中有引擎級' : ''}`);

  // 牌包裡彼此搭配的兩張（強搭配以上）：能不能一起拿
  const PILE_MODE = {
    both: () => '這輪兩張都能拿',
    wheel: (p) => `先拿${cardName(p.take)}，${cardName(p.leave)}可能第 ${p.returnsAt} 輪繞回`,
    unlikely: (p) => `先拿${cardName(p.take)}；${cardName(p.leave)}第 ${p.returnsAt} 輪才回來，大概會被拿走`,
    once: (p) => `只能拿一張（${cardName(p.take)}選牌價值較高）`,
  };
  const computePilePairs = () => {
    if (!assistOn() || !assistStats || state.currentPile.length < 2) return [];
    const order = state.playerOrder.length ? state.playerOrder : Object.keys(state.players);
    return Assist.pilePairs(
      {
        pile: state.currentPile,
        typeOf: (id) => typeOf(id) || (assistStats.stats[id] && assistStats.stats[id].type) || null,
        vPct: (id) => assistStats.stats[id] && assistStats.stats[id].vPct,
        quota: state.pickQuota,
        players: order.length,
        turn: state.currentTurn,
        total: state.draftTotal,
      },
      comboCtx()
    );
  };
  const pilePairsHtml = () => {
    const list = computePilePairs().slice(0, 5);
    if (!list.length) return '';
    return `<h4>牌包內的組合（強搭配以上）</h4>
      <table class="heat combo"><tbody>${list
        .map(
          (p) =>
            `<tr title="${esc(conv(p.reasons.join('；')))}"><td class="an">${esc(cardName(p.a))} ＋ ${esc(cardName(p.b))}</td><td class="cmb">${p.score.toFixed(
              1
            )}</td><td class="an ${p.mode === 'both' || p.mode === 'wheel' ? 'cmb' : 'alt'}">${esc(conv(PILE_MODE[p.mode](p)))}</td></tr>`
        )
        .join('')}</tbody></table>`;
  };

  // 面板：眼前牌包的「單卡強度 vs 組合」對照
  const comboTableHtml = (holdings) => {
    if (!assistOn() || !assistStats || !state.currentPile.length) return '';
    const combos = computeCombos();
    const opp = computeOppCombos(holdings);
    const rows = state.currentPile
      .map((id) => ({ id, s: assistStats.stats[id] || {}, c: combos[id] || { total: 0, pairs: [] }, o: opp[id] || [], b: boostOf(id) }))
      .sort((x, y) => y.c.total - x.c.total || (y.o[0] ? y.o[0].score : 0) - (x.o[0] ? x.o[0].score : 0) || (y.s.vPct || 0) - (x.s.vPct || 0));
    const dot = (pid) => `<span class="dot" style="background:#${esc((state.players[pid] || {}).color || '999')}"></span>`;
    const tip = ({ c, o, b }) => [c.total ? comboTip(c) : '', o.length ? oppTip(o) : '', b ? boostTip(b) : ''].filter(Boolean).join('\n\n');
    const empty = myComboIds().length ? '' : '<div class="meta">選了第一張牌之後才會算「組合」</div>';
    return `<h4>牌包組合（跟你已選 / 已打出的牌）</h4>${empty}
      <table class="heat combo"><thead><tr><th></th><th>選</th><th>組合</th><th class="an">搭配</th><th>對手要</th><th title="強搭配以上的搭檔數；★ = 有引擎級">潛力</th></tr></thead><tbody>
      ${rows
        .map(
          ({ id, s, c, o, b }) =>
            `<tr title="${esc(tip({ c, o, b }))}"><td class="an">${esc(cardName(id))}</td><td>${esc(pct(s.vPct))}</td><td class="${
              c.total >= COMBO_MIN ? 'cmb' : 'alt'
            }">${c.total ? '+' + c.total.toFixed(1) : ''}</td><td class="an alt">${esc(c.pairs[0] ? cardName(c.pairs[0].with) : '')}</td><td class="opp">${o
              .map((h) => `${dot(h.pid)}${h.score.toFixed(1)}`)
              .join(' ')}</td><td class="alt">${esc(boostText(b))}</td></tr>`
        )
        .join('')}</tbody></table>
      <div class="meta">選：單卡在頂尖玩家間的選牌價值。組合：看最好的一組兩張（其他配對打 0.25 折），用 agricola-bga.taiwan.im 的搭配評分：3 引擎級、2 強搭配、1 小幫助；沒評過的是規則推估（最多 1.9）。對手要：跟對手已打出（×1）或確定 / 猜測在手上（×0.7）的牌有強搭配以上（≥ 1.4），可以考慮搶走。潛力：這張在網站上有幾個強搭配以上的搭檔（★ = 有引擎級），還沒選牌時可以參考。滑鼠移到列上看原因</div>
      ${pilePairsHtml()}`;
  };

  // 行動格右上角：這回合第一個工人放這格，平均比預期多（少）拿幾分。只標顯著的（95% 區間不含 0）。
  //  - 我已打出的卡有提到這格 → 用「有相關卡的人」那組，沒有 → 「沒相關卡的人」；累積格再依現在堆了多少換高 / 低那半
  //  - 這格對我的農場用不到（沒空房間不能生、已經石房）就不標
  //  - 不是工作階段（回家、收成、準備）→ 全部不標：工人已回家但回合數還沒加，會標到上一回合的數字；讀不到階段就照標
  //  - 這回合我已經放過工人 → 全部不標（數字只對第一個工人有意義），下一回合 placed 歸零再出現
  const signed = (x) => (x >= 0 ? '+' : '') + x.toFixed(1);
  // 樣本數：有分組時先寫那一組的人數，再寫全部人的（佔比、沒調整前的分數只有全部人的）；缺的欄位就不寫
  const playCountLine = (f) => {
    const num = Number.isFinite;
    const raw = num(f.raw) ? `沒調整前 ${signed(f.raw)}` : '';
    const share = num(f.share) ? `（${Math.round(f.share * 100)}%）` : '';
    const all = num(f.allN) ? `${f.allN} 人這樣放${share}` : '';
    const overall = [all, raw].filter(Boolean).join('；');
    if (!f.basis) return overall;
    return [num(f.n) ? `${f.basis}：${f.n} 人這樣放` : '', overall ? `全部人（不分組）：${overall}` : ''].filter(Boolean).join('\n');
  };
  const playSpec = (heats) => {
    const out = {};
    if (!playStats || !gameRound || gameWork === false) return out;
    const me = boardState[state.myId];
    if (me && me.placed) return out;
    const heat = heats && heats.all;
    for (const a of state.actions || []) {
      if (!Assist.spaceUsable(a.id, me, gameTaken)) continue;
      const h = heat && heat[a.id];
      const rel = h ? h.cards.some((c) => c.pid === state.myId && c.status === 'minePlayed') : false;
      const amount = gameAcc[a.id] != null ? gameAcc[a.id] : null;
      const hint = Assist.playHint(playStats, a.id, gameRound, { rel, amount });
      if (!hint || !hint.first || !hint.first.sig) continue;
      const f = hint.first;
      const lines = [
        `${actionName(a)}：第 ${gameRound} 回合第一個工人放這格，${f.basis ? `${f.basis}` : ''}平均比預期 ${signed(f.diff)} 分（95% 區間 ${signed(f.lo)} ~ ${signed(f.hi)}）`,
      ];
      const count = playCountLine(f);
      if (count) lines.push(count);
      if (hint.stage) lines.push(`第 ${hint.stage.label} 回合每多去一次：${signed(hint.stage.slope)} 分${hint.stage.sig ? '' : '（不顯著）'}`);
      lines.push(`已扣掉玩家實力、出手順位；是相關不是因果（${playStats.tables} 場競技場，agricola-bga.taiwan.im）`);
      out[a.id] = {
        text: conv(`先${signed(f.diff)}`),
        level: f.diff > 0 ? 'p-good' : 'p-bad',
        tip: conv(lines.join('\n')),
      };
    }
    return out;
  };

  // 面板：節奏檢查（關鍵時機落後多數人、而且晚做的人平均吃虧）
  const paceHtml = () => {
    if (!assistOn() || !playStats || !gameRound) return '';
    const me = boardState[state.myId];
    if (!me) return '';
    const list = Assist.paceCheck(playStats, me, gameRound);
    const head = `<h4>節奏檢查（第 ${gameRound} 回合）</h4>`;
    if (!list.length) return `${head}<div class="meta">✓ 沒有落後多數人的關鍵時機</div>`;
    return `${head}${list
      .map(
        (x) =>
          `<div class="meta">⚠ 還沒${esc(x.zh.replace(/^第一次/, ''))}：到第 ${gameRound} 回合結束還沒做到的人只有 ${Math.round(x.late * 100)}%，平均 ${esc(signed(x.diff))} 分</div>`
      )
      .join('')}<div class="meta">跟已做到的人比；已扣掉玩家實力（agricola-bga.taiwan.im）</div>`;
  };

  // ---------- 對手提醒：翻修 / 生人 / 插隊 / 換資源的卡，與空房間 ----------
  const ALERT_DELAY = 800; // 同一波更新（例如重播跳步）合併成一則提示
  const ALERT_TOAST_MAX = 3;
  const alertsOn = () => !!Alerts && assistOn();
  const computeAlerts = (holdings) =>
    alertsOn()
      ? Alerts.opponentAlerts({
          order: state.playerOrder.length ? state.playerOrder : Object.keys(state.players),
          myId: state.myId,
          played: state.played,
          certain: holdings.certain,
          guessed: holdings.guessed,
          board: boardState,
          round: gameRound,
        })
      : [];
  const kindZh = (a, id) => conv(Alerts.labelOf(a, id));
  const roomText = (a) => conv(`房間 ${a.rooms} > 家人 ${a.family}`);
  const alertLine = (a) =>
    a.kind === 'room' ? `${pname(a.pid)}${conv('：有空房間，可以生人')}（${roomText(a)}）` : `${pname(a.pid)}${conv(' 打出 ')}${cardName(a.cardId)}（${kindZh(a)}）：${conv(a.note)}`;

  const resetAlerts = () => {
    clearTimeout(alertTimer);
    alertTimer = null;
    alertQueue = [];
    if (alertTracker) alertTracker.reset();
  };
  const flushAlerts = () => {
    alertTimer = null;
    const list = alertQueue;
    alertQueue = [];
    if (!alertsOn() || !list.length) return;
    const lines = list.slice(0, ALERT_TOAST_MAX).map((a) => '⚠ ' + alertLine(a));
    if (list.length > ALERT_TOAST_MAX) lines.push(conv(`還有 ${list.length - ALERT_TOAST_MAX} 項，看面板的提醒列`));
    showToast(lines.join('\n'));
  };
  const trackAlerts = (alerts) => {
    if (!alertsOn()) return;
    const fresh = alertTracker.update(alerts, boardReady);
    if (!fresh.length) return;
    alertQueue.push(...fresh);
    clearTimeout(alertTimer);
    alertTimer = setTimeout(flushAlerts, ALERT_DELAY);
  };

  // 面板標題下面的提醒列（收合時也看得到）：每位對手一行，已打出的在前、推測在手上的調暗
  const alertsHtml = (alerts) => {
    const byPid = new Map();
    for (const a of alerts.filter((x) => x.listed)) byPid.set(a.pid, [...(byPid.get(a.pid) || []), a]);
    return [...byPid]
      .map(([pid, list]) => {
        // 同一張卡有多種就合併成一格
        const groups = new Map();
        for (const a of list) groups.set(a.cardId || a.kind, [...(groups.get(a.cardId || a.kind) || []), a]);
        const chips = [...groups.values()].map((g) => {
          const a = g[0];
          if (a.kind === 'room') return `<span class="al al-room" title="${esc(roomText(a))}">${esc(kindZh(a))} ${a.rooms}&gt;${a.family}</span>`;
          const held = a.status !== 'played';
          const where = held ? `${conv(a.status === 'certain' ? '確定在手上，還沒打出' : '你猜在他手上，還沒打出')}\n` : '';
          const tip = where + g.map((x) => `${kindZh(x)}：${conv(x.note)}`).join('\n');
          return `<span class="al al-${a.kind}${held ? ' al-held' : ''}" title="${esc(tip)}">${held ? BADGE[a.status] : ''}${esc(g.map((x) => kindZh(x)).join('・'))} <span class="pname">${esc(
            cardName(a.cardId)
          )}</span></span>`;
        });
        return `<div class="alert-row"><span class="dot" style="background:#${esc((state.players[pid] || {}).color || '999')}"></span><span class="pname">${esc(pname(pid))}</span> ${chips.join(' ')}</div>`;
      })
      .join('');
  };

  // ---------- 賽後檢討（只在已結束的牌桌） ----------
  const reviewOn = () => !!(Review && Alerts && reviewEvents && assistOn() && assistMode.reason === 'replay');
  const PACE_COLS = { room: '蓋房', clay: '磚房', stone: '石房', family3: '第3人', family4: '第4人', family5: '第5人' };
  const reviewHtml = () => {
    if (!reviewOn()) return '';
    const names = Object.fromEntries(reviewEvents.filter((e) => e.t === 'card').map((e) => [e.id, e.name]));
    const card = (id) => `<span class="pname">${esc(names[id] || cardName(id))}</span>`;
    const who = (pid) =>
      `<span class="dot" style="background:#${esc((state.players[pid] || {}).color || '999')}"></span><span class="pname">${esc(pname(pid))}</span>${pid === state.myId ? '（我）' : ''}`;
    const order = state.playerOrder.length ? state.playerOrder : Object.keys(state.players);
    const flag = (id, k) => !!(Alerts.CARDS[id] && Alerts.CARDS[id][k]);
    const { pace, moments, timeline } = Review.build(reviewEvents, {
      order,
      myId: state.myId,
      tagsFor: Alerts.tagsFor,
      isStone: (id) => flag(id, 'stone'),
      isOnce: (id) => flag(id, 'once'),
    });
    const spaceName = (id) => {
      const a = (state.actions || []).find((x) => x.id === id);
      return a ? esc(actionName(a)) : card(id);
    };
    const via = (e) => (e.viaSpace ? '' : e.space ? `（工人放在「${spaceName(e.space)}」）` : '（沒有放工人）');
    const text = (e) => {
      if (e.t === 'card') return `打出 ${card(e.id)}（${esc(e.kinds.map((kind) => Alerts.labelOf({ kind }, e.id)).join('・'))}）`;
      if (e.t === 'stone') return `用 ${card(e.id)} 拿到 ${e.nb} 石頭`;
      if (e.t === 'renovate') return `<span class="rv-key">翻修成${Review.HOUSE[e.to] || ''}</span>${via(e)}`;
      if (e.t === 'grow') return `<span class="rv-key">生第 ${e.n} 人</span>${via(e)}`;
      return `蓋 ${e.nb} 間房`;
    };
    const row = (e) => `<span class="rv-r">第${e.r}回合</span>${text(e)}`;
    const box = (k, title, html) => `<details data-rv="${k}"${reviewOpen[k] ? ' open' : ''}><summary>${title}</summary>${html}</details>`;
    const paceTable = `<table class="heat"><thead><tr><th></th>${Object.values(PACE_COLS)
      .map((zh) => `<th>${zh}</th>`)
      .join('')}</tr></thead><tbody>${pace
      .map((p) => `<tr><td class="an">${who(p.pid)}</td>${Object.keys(PACE_COLS).map((k) => `<td>${p[k] || '–'}</td>`).join('')}</tr>`)
      .join('')}</tbody></table><div class="meta">數字是第幾回合第一次做到；– 是整場沒做到（或直接跳過）</div>`;
    const momentHtml = moments.length
      ? moments
          .map(
            (m) =>
              `<div class="rv">${who(m.pid)}${m.steps.map((e) => `<div>${row(e)}</div>`).join('')}${
                m.me ? `<div class="meta">你當時：${Review.HOUSE[m.me.house] || ''}、${m.me.family} 個家人</div>` : ''
              }</div>`
          )
          .join('')
      : '<div class="empty">這場對手沒有先打出關鍵卡再翻修或生人</div>';
    const lines = timeline.map((t) => t.items.map((e) => `<div class="rv">${row(e)} ${who(e.pid)}</div>`).join('')).join('');
    return box(
      'review',
      '賽後檢討',
      `${paceTable}<h4>對手的關鍵時刻</h4>${momentHtml}<div class="meta">只列紀錄裡的先後順序，不代表一定是靠那張卡</div>${box('timeline', '整場時間軸', lines)}`
    );
  };

  const pushAssist = (heats, holdings) => {
    const heat = heats && heats[heatMode];
    if (!assistOn()) {
      window.postMessage({ source: SOURCE, kind: 'assist', payload: { enabled: false } }, window.location.origin);
      return;
    }
    const heatSpec = {};
    if (heat) {
      const max = Math.max(1, ...Object.values(heat).map((h) => h.total));
      for (const a of state.actions || []) {
        const h = heat[a.id];
        if (!h || (!h.total && !h.mine)) continue;
        const r = h.total / max;
        const level = !h.total ? 'mine-only' : r >= 0.75 ? 'h3' : r >= 0.45 ? 'h2' : 'h1';
        const lines = [conv(`${actionName(a)}：對手熱度（${HEAT_MODES[heatMode]}）${h.total.toFixed(1)}`)];
        for (const pid of Object.keys(h.byPlayer).sort((x, y) => h.byPlayer[y] - h.byPlayer[x])) {
          const cards = h.cards.filter((c) => c.pid === pid).map(sourceLabel);
          lines.push(`${pname(pid)} ${h.byPlayer[pid].toFixed(1)}：${cards.join('、')}`);
        }
        if (h.mine) lines.push(conv(`我 ${h.mine.toFixed(1)}：`) + h.cards.filter((c) => c.pid === state.myId).map(sourceLabel).join('、'));
        heatSpec[a.id] = { text: h.total ? h.total.toFixed(1) : conv('我'), mine: h.total && h.mine ? h.mine.toFixed(1) : '', level, tip: lines.join('\n') };
      }
    }
    // 卡片統計：眼前的牌包與我的手牌；牌包裡的牌另外算跟我已選 / 已打出的牌的組合
    const statSpec = {};
    const combos = computeCombos();
    const opp = computeOppCombos(holdings);
    if (assistStats) {
      for (const id of [...state.currentPile, ...state.mine]) {
        const s = assistStats.stats[id];
        if (!s) continue;
        const level = s.vPct == null ? 's-mid' : s.vPct >= 0.75 ? 's-high' : s.vPct >= 0.4 ? 's-mid' : 's-low';
        statSpec[id] = {
          text: conv(`選${pct(s.vPct)} 打${pct(s.playRate)}`),
          level,
          tip: conv(
            `競技場頂尖玩家統計\n選牌價值：${pct(s.vPct)}（同類卡中的百分位）\n打出率：${pct(s.playRate)}` +
              `${s.points ? `\n直接得分：${s.points} 分` : ''}${s.round ? `\n平均第 ${s.round} 回合打出` : ''}\n樣本：出現 ${s.vSeen || 0} 次`
          ),
        };
        const c = combos[id];
        if (c && c.total >= COMBO_MIN) {
          statSpec[id].combo = { text: conv(`組+${c.total.toFixed(1)}`), level: c.total >= 2 ? 'c-high' : 'c-mid' };
          statSpec[id].tip += '\n\n' + comboTip(c);
        }
        const b = boostOf(id);
        if (b && state.currentPile.includes(id)) statSpec[id].tip += '\n\n' + boostTip(b);
        const o = opp[id];
        if (o) {
          statSpec[id].opp = { text: conv(`對手要${o[0].score.toFixed(1)}`), color: (state.players[o[0].pid] || {}).color || '' };
          statSpec[id].tip += '\n\n' + oppTip(o);
        }
      }
    }
    // 輪抽：牌包裡能插隊 / 翻修 / 生人 / 換資源的卡（沒有統計資料也標）
    if (Alerts) {
      for (const id of state.currentPile) {
        const tags = Alerts.tagsFor(id);
        if (!tags.length) continue;
        const spec = (statSpec[id] = statSpec[id] || { text: '', level: 's-mid', tip: '' });
        spec.alert = tags.map((t) => kindZh(t, id)).join('・');
        spec.tip += (spec.tip ? '\n\n' : '') + tags.map((t) => `⚠ ${kindZh(t, id)}：${conv(t.note)}`).join('\n');
      }
    }
    window.postMessage({ source: SOURCE, kind: 'assist', payload: { enabled: true, heat: heatSpec, stats: statSpec, play: playSpec(heats) } }, window.location.origin);
  };

  // 面板：行動格熱度表。對手各一欄（依選中的模式），再列現況總、大局總、我（依選中的模式）。
  const heatTableHtml = (heats) => {
    if (!heats) return '';
    const cur = heats[heatMode];
    const opps = (state.playerOrder.length ? state.playerOrder : Object.keys(state.players)).filter((p) => p !== state.myId);
    const n = (x) => (x ? x.toFixed(1) : '');
    const sw = Object.entries(HEAT_MODES)
      .map(([m, label]) => `<button class="heat-mode${m === heatMode ? ' on' : ''}" data-heat="${m}">${label}</button>`)
      .join('');
    const head = `<h4>行動格熱度（對手需要的程度）<span class="heat-switch">${sw}</span></h4>`;
    const rows = (state.actions || [])
      .map((a) => ({ a, h: cur[a.id], now: heats.now[a.id], all: heats.all[a.id] }))
      .filter(({ h, all }) => (h && (h.total || h.mine)) || (all && all.total))
      .sort((x, y) => y.h.total - x.h.total || y.all.total - x.all.total || y.h.mine - x.h.mine);
    if (!rows.length) return `${head}<div class="empty">還沒有資料</div>`;
    const dot = (pid) => `<span class="dot" style="background:#${esc((state.players[pid] || {}).color || '999')}" title="${esc(pname(pid))}"></span>`;
    const cls = (m) => (m === heatMode ? 'tot' : 'alt');
    return `${head}
      <table class="heat"><thead><tr><th></th>${opps.map((p) => `<th>${dot(p)}</th>`).join('')}<th class="${cls('now')}">現況</th><th class="${cls(
        'all'
      )}">大局</th><th>我</th></tr></thead><tbody>
      ${rows
        .map(
          ({ a, h, now, all }) =>
            `<tr><td class="an">${esc(actionName(a))}</td>${opps.map((p) => `<td>${n(h.byPlayer[p])}</td>`).join('')}<td class="${cls('now')}">${n(
              now.total
            )}</td><td class="${cls('all')}">${n(all.total)}</td><td class="me">${n(h.mine)}</td></tr>`
        )
        .join('')}</tbody></table>
      <div class="meta">現況：只算已打出的卡（1）與可自然生育的農場狀態（1）。大局：再加上推論的手牌（確定 / 猜測 0.7、可能 0.3）與可迫切生育（1）。對手各欄與「我」依目前選的模式；版圖上的數字也是。滑鼠移到版圖上的數字看是哪些卡</div>`;
  };

  const assistNoteHtml = () => {
    if (!Assist || !assistMode) return '';
    if (!assistMode.allowed) return `<div class="meta">🔒 選牌輔助：${esc(ASSIST_OFF[assistMode.reason] || ASSIST_OFF.unknown)}（只在重播、朋友局、不計分局啟用）</div>`;
    if (!assistStats) return `<div class="meta">選牌輔助：卡片統計載入中或無法連線</div>`;
    return '';
  };

  const render = () => {
    if (!panel || !state) return;
    const body = panel.querySelector('.body');
    const mine = new Set(state.mine);
    const seen = new Set(state.seen);
    const order = state.playerOrder.length ? state.playerOrder : Object.keys(state.players);
    const holdings = computeHoldings();
    const { certain, possible, discarded } = holdings;
    pushGhosts(holdings);
    const heats = computeAssist(holdings);
    if (Assist) pushAssist(heats, holdings);
    const alerts = computeAlerts(holdings);
    trackAlerts(alerts);
    panel.querySelector('.alerts').innerHTML = alertsHtml(alerts);

    const playersHtml = order
      .map((pid) => {
        const p = state.players[pid] || { name: pid };
        const playedIds = Object.keys(state.played).filter((id) => state.played[id] === pid).sort((a, b) => typeRank(a) - typeRank(b));
        const certainIds = certain[pid] || [];
        const possibleCards = possible[pid] || [];
        const guessedIds = holdings.guessed[pid] || [];
        const guessClass = (id) => (holdings.byGuess.has(id) ? 'by-guess' : '');
        const guessNote = (id) => (holdings.byGuess.has(id) ? BY_GUESS() : '');
        const chips = [
          ...guessedIds.map((id) => cardChip(id, { status: 'guessed', cands: [pid], tip: guessTip(id) })),
          ...playedIds.map((id) =>
            cardChip(id, {
              status: 'played',
              extraClass: seen.has(id) && !mine.has(id) ? 'seen' : '',
              tip: pid === state.myId ? myLabel(id) : playedLabel(id, pid),
              round: pid === state.myId ? myLabel(id) : playedLabel(id, pid),
            })
          ),
          ...certainIds.map((id) =>
            cardChip(id, { status: 'certain', cands: [pid], extraClass: guessClass(id), tip: certainTip(id) + guessNote(id) })
          ),
          ...possibleCards.map(({ id, cands }) =>
            cardChip(id, { status: 'possible', cands, extraClass: guessClass(id), tip: possibleTip(id, cands, holdings.choiceOf) + guessNote(id) })
          ),
        ].join('');
        const counts = [
          `${BADGE.played}${playedIds.length}`,
          pid === state.myId ? '' : `${BADGE.certain}${certainIds.length}`,
          pid === state.myId ? '' : `${BADGE.possible}${possibleCards.length}`,
          guessedIds.length ? `${BADGE.guessed}${guessedIds.length}` : '',
        ].filter(Boolean).join(' ');
        return `<h5><span class="dot" style="background:#${esc(p.color || '999')}"></span><span class="pname">${esc(p.name)}</span>${
          pid === state.myId ? '（我）' : ''
        }<span class="counts">${counts}</span></h5>
          <div class="list">${chips || '<span class="empty">無</span>'}</div>`;
      })
      .join('');

    const draftStatus = state.draftOver ? '輪抽結束' : state.seen.length ? '輪抽中' : '未記錄到輪抽';
    const notes = [];
    if (state.isBeginner) notes.push('初學者模式：沒有職業卡 / 次要發展卡');
    if (state.isSpectator) notes.push('觀戰中：看不到輪抽和手牌');
    if (state.isReplay) notes.push('重播模式');
    if (state.playerOrder.length > 2 && state.seen.length && !state.directionKnown) notes.push('傳牌方向未確認，暫定傳給下一位');

    body.innerHTML = `
      <div class="meta">牌桌 #${esc(state.tableId)} · ${draftStatus} · 看過 ${state.seen.length} 張</div>
      ${notes.map((n) => `<div class="meta">⚠ ${esc(n)}</div>`).join('')}
      ${assistNoteHtml()}
      ${reviewHtml()}
      ${paceHtml()}
      ${comboTableHtml(holdings)}
      ${myCombosHtml()}
      ${heatTableHtml(heats)}
      <div class="legend">
        <span><i class="badge b-played">${BADGE.played}</i>已打出</span>
        <span><i class="badge b-certain">${BADGE.certain}</i>確定在手上</span>
        <span><i class="badge b-possible">${BADGE.possible}</i>可能在手上</span>
        <span><i class="badge b-guessed">${BADGE.guessed}</i>你的猜測</span>
      </div>
      <h4>玩家（滑鼠移到牌上看候選；綠框 = 我在輪抽看過）</h4>
      ${playersHtml}
      ${discarded.length ? `<h4>已被棄（${discarded.length}）</h4>${byType(discarded)}` : ''}
      <h4>我的牌（${state.mine.length}）</h4>
      ${state.mine.length ? byType(state.mine) : '<div class="empty">無</div>'}
    `;
    localizeTree(body);
  };

  const loadPos = () => {
    try {
      return JSON.parse(localStorage.getItem('agr-rec-pos')) || null;
    } catch (e) {
      return null;
    }
  };
  const savePos = (pos) => {
    try {
      localStorage.setItem('agr-rec-pos', JSON.stringify(pos));
    } catch (e) {}
  };

  // ---------- simplified / traditional ----------
  // UI strings are written in Traditional Chinese; in Simplified mode they're converted
  // character by character. Card and player names are left as BGA provides them.

  const T2S = Object.fromEntries(
    [...'來来傳传匯汇學学張张戰战時时暫暂業业棄弃沒没無无發发確确紀纪結结給给綠绿職职觀观記记認认讀读資资輪轮這这過过還还錄录換换體体簡简選选顯显隱隐測测個个對对誰谁錯错兩两剛刚動动叢丛圍围場场塊块幾几廄厩後后擴扩擋挡數数於于東东樹树欄栏種种積积糧粮連连邊边釣钓開开間间階阶隨随項项頂顶順顺頭头類类馬马魚鱼與与蓋盖藝艺蘆芦裡里豬猪買买費费貼贴農农當当疊叠磚砖專专滿满別别著着採采佔占並并臨临礦矿灘滩賣卖養养標标題题麥麦葦苇訓训術术隊队柵栅檢检軸轴鍵键賽赛節节關关競竞討讨']
      .reduce((pairs, c, i, arr) => (i % 2 ? pairs : [...pairs, [c, arr[i + 1]]]), [])
  );

  const detectLang = () => {
    try {
      const saved = localStorage.getItem('agr-rec-lang');
      if (saved === 'cn' || saved === 'tw') return saved;
    } catch (e) {}
    return /^zh-(cn|sg|hans)/i.test(navigator.language || '') ? 'cn' : 'tw';
  };
  let lang = detectLang();

  // Taiwan vs mainland wording that a character mapping alone wouldn't fix.
  const PHRASES = [
    ['匯出', '导出'],
    ['紀錄', '记录'],
    ['資料', '数据'],
    ['收合', '收起'],
    ['滑鼠', '鼠标'],
  ];

  const conv = (s) => {
    if (lang !== 'cn') return s;
    for (const [tw, cn] of PHRASES) s = s.split(tw).join(cn);
    return s.replace(/[一-鿿]/g, (c) => T2S[c] || c);
  };

  const localizeTree = (root) => {
    if (lang !== 'cn') return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.parentElement.closest('.card, .pname')) n.nodeValue = conv(n.nodeValue);
    }
  };

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `agricola-${state.tableId}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const mountPanel = () => {
    if (panel) return;
    const host = document.createElement('div');
    host.id = 'agr-rec-host';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${STYLE}</style>
      <div class="wrap">
        <div class="head"><b data-tw="🌾 記牌器"></b>
          <button data-act="lang" data-tw="切換繁體 / 簡體"></button>
          <button data-act="board" data-tw="在農場上顯示 / 隱藏推測的牌">🃏</button>
          <button data-act="resync" data-tw="重新讀取牌桌資料">↻</button>
          <button data-act="export" data-tw="匯出 JSON">⤓</button>
          <button data-act="reset" data-tw="清除本桌紀錄">✕</button>
          <button data-act="toggle" data-tw="收合">▾</button>
        </div>
        <div class="alerts"></div>
        <div class="body"></div>
      </div>`;
    document.body.appendChild(host);
    panel = root.querySelector('.wrap');

    const localizeHeader = () => {
      for (const el of root.querySelectorAll('[data-tw]')) {
        if (el.tagName === 'BUTTON') el.title = conv(el.dataset.tw);
        else el.textContent = conv(el.dataset.tw);
      }
      root.querySelector('[data-act="lang"]').textContent = lang === 'cn' ? '繁' : '简';
      root.querySelector('[data-act="board"]').style.opacity = boardOverlay ? '1' : '.4';
    };
    localizeHeader();

    const pos = loadPos() || { left: 12, top: 80 };
    panel.style.left = pos.left + 'px';
    panel.style.top = pos.top + 'px';

    // Collapsed by default: the board overlay is the main view. Stored on its own key so an
    // older saved "expanded" position doesn't override the new default.
    let collapsed = true;
    try {
      collapsed = localStorage.getItem('agr-rec-collapsed') !== 'no';
    } catch (err) {}
    panel.classList.toggle('collapsed', collapsed);

    // toggle 不冒泡，用 capture 接
    root.querySelector('.body').addEventListener(
      'toggle',
      (e) => {
        const k = e.target.dataset && e.target.dataset.rv;
        if (k) reviewOpen[k] = e.target.open;
      },
      true
    );

    // 熱度模式切換（面板內容每次重畫，所以掛在 .body 上）
    root.querySelector('.body').addEventListener('click', (e) => {
      const m = e.target.dataset && e.target.dataset.heat;
      if (!m || m === heatMode) return;
      heatMode = m;
      try {
        localStorage.setItem('agr-rec-heat', m);
      } catch (err) {}
      render();
    });

    root.querySelector('.head').addEventListener('click', (e) => {
      const act = e.target.dataset && e.target.dataset.act;
      if (act === 'toggle') {
        panel.classList.toggle('collapsed');
        try {
          localStorage.setItem('agr-rec-collapsed', panel.classList.contains('collapsed') ? 'yes' : 'no');
        } catch (err) {}
      } else if (act === 'board') {
        boardOverlay = !boardOverlay;
        try {
          localStorage.setItem('agr-rec-board', boardOverlay ? 'on' : 'off');
        } catch (err) {}
        localizeHeader();
        render();
      } else if (act === 'lang') {
        lang = lang === 'cn' ? 'tw' : 'cn';
        try {
          localStorage.setItem('agr-rec-lang', lang);
        } catch (err) {}
        localizeHeader();
        render();
      } else if (act === 'export') {
        exportJson();
      } else if (act === 'resync') {
        window.postMessage({ source: SOURCE, kind: 'requestSnapshot' }, window.location.origin);
      } else if (act === 'reset') {
        if (window.confirm(conv('清除這桌的記牌紀錄？'))) {
          const keep = { tableId: state.tableId, myId: state.myId };
          state = Object.assign(emptyState(), keep);
          resetAlerts();
          save();
          window.postMessage({ source: SOURCE, kind: 'requestSnapshot' }, window.location.origin);
        }
      }
    });

    // Drag by the header.
    const head = root.querySelector('.head');
    head.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      const startX = e.clientX - panel.offsetLeft;
      const startY = e.clientY - panel.offsetTop;
      const move = (ev) => {
        pos.left = Math.max(0, Math.min(window.innerWidth - 60, ev.clientX - startX));
        pos.top = Math.max(0, Math.min(window.innerHeight - 30, ev.clientY - startY));
        panel.style.left = pos.left + 'px';
        panel.style.top = pos.top + 'px';
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        savePos(pos);
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
  };

  // Lets background.js notice source edits (dev auto-reload). After the extension
  // reloads, this script is orphaned and sendMessage throws, so stop pinging.
  let devPing = null;
  const startDevPing = () => {
    if (devPing) return;
    // Builds without the dev background worker (e.g. Firefox) have nobody to ping.
    try {
      if (!ext.runtime.getManifest().background) return;
    } catch (e) {
      return;
    }
    devPing = setInterval(() => {
      try {
        ext.runtime.sendMessage({ type: 'agr-dev-check' }).catch(() => {});
      } catch (e) {
        clearInterval(devPing);
      }
    }, 3000);
  };

  // ---------- message pump ----------

  const handle = async ({ kind, payload }) => {
    if (kind === 'snapshot') {
      // A replay always starts again from move 1 and re-sends every notif, so it starts from a
      // clean state: loading the save would give the whole final hand from the first pick on.
      // Its own key, so it never overwrites the record of the live game at the same table.
      const key = `agr:${payload.tableId}:${payload.myId}${payload.isReplay ? ':replay' : ''}`;
      if (key !== storageKey) {
        storageKey = key;
        resetAlerts();
        const saved = payload.isReplay ? null : await load(key);
        // Older saves have an incompatible draft model; start fresh rather than misreport.
        state = Object.assign(emptyState(), saved && saved.version === emptyState().version ? saved : null);
      }
      applySnapshot(payload);
      mountPanel();
      startDevPing();
    } else if (kind === 'notif') {
      if (!state) return; // snapshot always comes first; ignore strays
      applyNotif(payload);
    } else if (kind === 'cardData') {
      if (!state) return;
      for (const c of payload.cards) state.cardData[c.id] = c;
    } else if (kind === 'guess') {
      // From the ✎ buttons on the board overlay (inject.js).
      if (!state) return;
      setGuess(payload.id, payload.pid || null);
    } else if (kind === 'assistMode') {
      assistMode = payload;
      if (assistOn() && !assistStats) assistStats = await Assist.loadCardStats(ext);
      if (assistOn() && !playStats && Assist.loadPlayStats) playStats = await Assist.loadPlayStats(ext);
      if (!state) return;
    } else if (kind === 'review') {
      reviewEvents = (payload && payload.events) || null;
      if (!state) return;
    } else if (kind === 'round') {
      gameRound = Number(payload && typeof payload === 'object' ? payload.round : payload) || 0;
      gameAcc = (payload && payload.acc) || {};
      gameTaken = (payload && payload.taken) || [];
      gameWork = payload && typeof payload.work === 'boolean' ? payload.work : null;
      if (!state || !assistOn()) return;
    } else if (kind === 'boardState') {
      boardState = payload || {};
      boardReady = true;
      if (!state || !assistOn()) return; // 只影響熱度：停用時不用重畫
    }
    if (state) pruneGuesses().forEach(showToast);
    save();
    render();
  };

  // Short notice at the top of the page, e.g. when a play contradicts one of my guesses.
  const showToast = (text) => {
    console.log('[agr-rec]', text);
    const root = panel && panel.getRootNode && panel.getRootNode();
    if (!root || !root.appendChild) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    root.appendChild(el);
    setTimeout(() => el.remove(), 7000);
  };

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.source !== SOURCE) return;
    if (!['snapshot', 'notif', 'cardData', 'guess', 'assistMode', 'boardState', 'round', 'review'].includes(e.data.kind)) return;
    queue = queue.then(() => handle(e.data)).catch((err) => console.warn('[agr-rec] handler error', err));
  });
})();
