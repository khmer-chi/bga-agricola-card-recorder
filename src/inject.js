// Runs in the page's MAIN world. Reads BGA's `gameui`, hooks notifications,
// and forwards a minimal, serializable view to content.js via postMessage.
(() => {
  if (window.__agrRecInjected) return;
  window.__agrRecInjected = true;

  const SOURCE = 'agr-rec';
  const TRACKED = new Set([
    'newDraftPile',
    'addCardToDraftSelection',
    'removeCardFromDraftSelection',
    'confirmDraftSelection',
    'clearDraftPools',
    'draftIsOver',
    'draftWaiting', // args.predecessorId: who passes to me -> pass direction
    'draftProgress',
    'buyCard',
    'buyAndPassCard',
    'buyAndDestroyCard',
    'refreshHand',
    'livingHandOfferCreated',
    'livingHandPicked',
    'livingHandPassDecision',
  ]);
  const CARD_ID = /^[A-E]\d+_/;

  // Raw log of tracked notifs, inspectable from DevTools for debugging.
  window.__agrRecLog = [];

  const post = (kind, payload) => window.postMessage({ source: SOURCE, kind, payload }, window.location.origin);

  const tr = (s) => {
    try {
      return typeof window._ === 'function' ? window._(s) : s;
    } catch (e) {
      return s;
    }
  };

  const slimCard = (c) =>
    c && typeof c === 'object' && c.id
      ? {
          id: c.id,
          // 很多通知只帶 id / 位置沒有名字：留 null，免得把之前記到的名字蓋成 id
          name: c.name ? tr(c.name) : null,
          type: c.type || null,
          deck: c.deck || null,
          numbering: c.numbering || null,
          pId: c.pId != null ? String(c.pId) : null,
          location: c.location || null,
        }
      : null;

  // Collect every card-like object (id like "C75_Firewood") anywhere inside a value.
  const findCards = (val, out = [], depth = 0) => {
    if (!val || typeof val !== 'object' || depth > 5) return out;
    if (typeof val.id === 'string' && CARD_ID.test(val.id)) {
      out.push(slimCard(val));
      return out;
    }
    for (const v of Array.isArray(val) ? val : Object.values(val)) findCards(v, out, depth + 1);
    return out;
  };

  // Every action space of this game, for the heat map. gamedatas.cards is
  // { visible: [...], help: [...] }: visible = spaces already on the board,
  // help = round cards not revealed yet (location "turn_N"). Older shapes kept the
  // cards directly as values, so accept both.
  const actionSpaces = (cards) => {
    const seen = new Map();
    for (const v of Object.values(cards || {})) {
      for (const c of Array.isArray(v) ? v : [v]) {
        if (c && typeof c.id === 'string' && /^Action/.test(c.id) && !seen.has(c.id)) {
          seen.set(c.id, { id: c.id, name: c.name || c.id, zh: tr(c.name || c.id) });
        }
      }
    }
    return [...seen.values()];
  };

  const snapshot = (g) => {
    const d = g.gamedatas;
    const players = {};
    for (const p of Object.values(d.players || {})) {
      players[String(p.id)] = { id: String(p.id), name: p.name, color: p.color, no: Number(p.no) };
    }
    const me = String(g.player_id);
    return {
      tableId: String(g.table_id),
      myId: me,
      isSpectator: !!g.isSpectator,
      // Replays run inside /archive/archive/frame.html (older links: /archive/replay/...).
      // 只看網址：archive_uuid / instantaneousMode 在進行中的對局也可能有值，會害紀錄存到重播那份
      isReplay: /^\/archive\//.test(window.location.pathname),
      isBeginner: !!d.isBeginner,
      playerOrder: (d.playerorder || []).map(String),
      players,
      playerCards: (d.playerCards || []).map(slimCard).filter((c) => c && CARD_ID.test(c.id)),
      hand: findCards(d.players && d.players[me] && d.players[me].hand),
      draft: findCards(d.draft),
      draftTurn: d.draftPlayerTurns && d.draftPlayerTurns[me] != null ? Number(d.draftPlayerTurns[me]) : null,
      draftTotal: d.draftTotalTurns != null ? Number(d.draftTotalTurns) : null,
      // e.g. { occupation: 1, minor: 1 }: how many of each type a player takes per draft turn
      draftQuota: (d.gamestate && d.gamestate.args && d.gamestate.args.type) || null,
      actions: actionSpaces(d.cards),
    };
  };

  // ---------- 選牌輔助：只在重播、朋友局、不計分局啟用 ----------
  // 排名賽與競技場的進行中對局一律停用（BGA 不允許對局中使用外部輔助）。判斷不出來時也停用。
  // 一律以 BGA 回的牌桌狀態為準：已結束（finished / archive）才算重播。不能只看網址或 gameui.archive_uuid，
  // 進行中的競技場曾經因此被當成重播（2026-12-31）。
  const ENDED = new Set(['finished', 'archive']);
  const fetchTableInfo = async (g) => {
    const token = (window.bgaConfig && window.bgaConfig.requestToken) || '';
    const res = await fetch(`/table/table/tableinfos.html?id=${encodeURIComponent(g.table_id)}`, {
      headers: { 'x-request-token': token, 'x-requested-with': 'XMLHttpRequest' },
      credentials: 'include',
    });
    const j = await res.json();
    return j && Number(j.status) === 1 && j.data ? j.data : null;
  };
  const detectAssistMode = async (g) => {
    try {
      const d = await fetchTableInfo(g);
      if (!d || !d.status) return { allowed: false, reason: 'unknown' };
      if (ENDED.has(String(d.status))) return { allowed: true, reason: 'replay' };
      const mode = String((d.options && d.options['201'] && d.options['201'].value) ?? '');
      if (mode === '2') return { allowed: false, reason: 'arena' };
      if (String(d.unranked) === '1') return { allowed: true, reason: 'unranked' };
      if (mode === '1') return { allowed: true, reason: 'friendly' };
      return { allowed: false, reason: 'ranked' };
    } catch (e) {
      return { allowed: false, reason: 'unknown' };
    }
  };

  const ASSIST_STYLE = `
    /* z-index above BGA's .action-card (10), below its help marker (900) */
    .agr-heat { position: absolute; top: 2px; left: 2px; z-index: 20; min-width: 22px; padding: 0 5px; border-radius: 9px;
      font: bold 12px/18px sans-serif; text-align: center; color: #fff; background: #8a7a5c; box-shadow: 0 1px 3px rgba(0,0,0,.45);
      pointer-events: auto; cursor: help; white-space: nowrap; }
    .agr-heat.h1 { background: #c9952b; color: #2b1d05; }
    .agr-heat.h2 { background: #d9682b; }
    .agr-heat.h3 { background: #b02e1f; }
    .agr-heat.mine-only { background: #2f5d8a; }
    .agr-play { position: absolute; top: 2px; right: 2px; z-index: 20; padding: 0 5px; border-radius: 9px;
      font: bold 11px/18px sans-serif; white-space: nowrap; color: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.45); }
    /* 窄格（釣魚、樹林…約 60px）：右上角會壓到熱度和格名，改掛在下緣 */
    .agr-play.p-narrow { top: auto; right: auto; bottom: -10px; left: 50%; transform: translateX(-50%); }
    .agr-play.p-good { background: #3a7d44; }
    .agr-play.p-bad { background: #9b5a4a; }
    .agr-heat .agr-heat-mine { margin-left: 4px; padding: 0 4px; border-radius: 7px; background: #2f5d8a; color: #fff; font-size: 11px; }
    .agr-stat { position: absolute; left: 50%; bottom: -10px; transform: translateX(-50%); z-index: 6; padding: 0 6px; border-radius: 8px;
      font: bold 11px/17px sans-serif; white-space: nowrap; color: #fff; background: #6b6b6b; box-shadow: 0 1px 3px rgba(0,0,0,.4);
      pointer-events: auto; cursor: help; }
    .agr-stat.s-high { background: #3a7d44; }
    .agr-stat.s-mid { background: #8a7a5c; }
    .agr-stat.s-low { background: #9b5a4a; }
    .agr-stat .agr-stat-combo { margin-left: 4px; padding: 0 4px; border-radius: 7px; background: #8e6bb8; color: #fff; }
    .agr-stat .agr-stat-combo.c-high { background: #6a3d9a; }
    .agr-stat .agr-stat-opp { margin-left: 4px; padding: 0 4px; border-radius: 7px; background: #b23a2e; color: #fff; border-left: 4px solid var(--agr-opp, #b23a2e); }
    /* 自己一行，徽章才不會更寬 */
    .agr-stat .agr-stat-alert { display: block; margin: 0 -6px; padding: 0 6px; border-radius: 8px 8px 0 0; background: #d9682b; color: #fff; text-align: center; }
    .agr-stat-host { position: relative; }
  `;
  let assistSpec = null; // { heat: {actionId: {text, level, tip, mine}}, stats: {cardId: {text, level, tip}} }

  // 每位玩家的家人數與房間數，從畫面讀（gamedatas.meeples 不會隨遊戲更新）。
  //  - 還沒出生的家人在 #reserve_<pid>_farmer，家人數 = 5 − 這裡的數量 − 臨時工人
  //  - 臨時工人（工作許可）：從備用區拿出來，先停在未來的回合格 #turn_N 上，那回合用完再回備用區。
  //    放到行動格後和真的家人長得一樣（data-x 也不能分），所以看過他停在 #turn_N 就記住，回備用區才忘掉
  //  - 房間是 #board-<pid> 裡的 meeple-roomWood / roomClay / roomStone（roomType 取材質）
  //  - 田 meeple-field、柵欄 meeple-fence、板上有 meeple-grain / vegetable = 播過種
  //  - placed：這回合已放到行動格上的工人（.farmer-holder 裡 data-color 是他的顏色，不算剛出生的 .child）
  const tempWorkers = new Set(); // 臨時工人的 meeple id
  const trackTempWorkers = () => {
    for (const el of document.querySelectorAll('.meeple-farmer[data-id]')) {
      if (el.closest('[id^="reserve_"]')) tempWorkers.delete(el.dataset.id);
      else if (el.closest('.turn-action-container') && !el.closest('.action-card-holder')) tempWorkers.add(el.dataset.id);
    }
  };
  const readBoardState = (g) => {
    trackTempWorkers();
    const out = {};
    for (const [pid, p] of Object.entries((g.gamedatas && g.gamedatas.players) || {})) {
      const reserve = document.getElementById(`reserve_${pid}_farmer`);
      const board = document.getElementById(`board-${pid}`);
      if (!reserve || !board) continue;
      const temps = p.color
        ? [...document.querySelectorAll(`.meeple-farmer[data-id][data-color="${CSS.escape(String(p.color))}"]`)].filter((el) => tempWorkers.has(el.dataset.id)).length
        : 0;
      const room = board.querySelector('[class*="meeple-room"]');
      const type = room && [...room.classList].find((c) => c.startsWith('meeple-room'));
      out[pid] = {
        family: 5 - reserve.querySelectorAll('.meeple-farmer').length - temps,
        rooms: board.querySelectorAll('[class*="meeple-room"]').length,
        roomType: type ? type.slice('meeple-room'.length) : null,
        fields: board.querySelectorAll('.meeple-field').length,
        fences: board.querySelectorAll('.meeple-fence').length,
        sown: !!board.querySelector('.meeple-grain, .meeple-vegetable'),
        placed: p.color
          ? document.querySelectorAll(`.farmer-holder .meeple-farmer[data-color="${CSS.escape(String(p.color))}"]:not(.child)`).length
          : 0,
      };
    }
    return out;
  };
  // 現在第幾回合：已翻開的回合卡數（#turn_N 裡有行動格）；輪抽時是 0。
  // acc：各累積格現在堆了幾個（.resource-holder 的 data-n）
  // taken：已經有工人的行動格
  // work：現在是不是工作階段。看 BGA 的階段列（準備 › 工作 › 回家（› 收成））亮的是不是第 2 格，跟語言無關；
  //       讀不到就 null。不用 gamestate 名稱：confirmTurn、resolveChoice 等在工作和收成階段都會出現
  const readWork = () => {
    const phases = [...document.querySelectorAll('#game-flow-panel .gf-ph')];
    const on = phases.filter((el) => el.classList.contains('on'));
    if (phases.length < 3 || phases.length > 4 || on.length !== 1) return null;
    return phases.indexOf(on[0]) === 1;
  };
  const readRound = () => {
    const round = [...document.querySelectorAll('.turn-action-container')].filter((el) => el.querySelector('.action-card-holder')).length;
    const acc = {};
    for (const el of document.querySelectorAll('.action-card-holder > .resource-holder[data-n]')) {
      const id = el.parentElement.id;
      if (id && /^Action/.test(id)) acc[id] = Number(el.dataset.n) || 0;
    }
    const taken = [...document.querySelectorAll('.action-card-holder')]
      .filter((el) => el.id && el.querySelector('.farmer-holder .meeple-farmer'))
      .map((el) => el.id);
    return { round, acc, taken, work: readWork() };
  };
  let lastRound = '';
  const postRound = () => {
    const r = readRound();
    const key = JSON.stringify(r);
    if (key === lastRound) return;
    lastRound = key;
    post('round', r);
  };
  let lastBoardState = '';
  const postBoardState = (g) => {
    const s = readBoardState(g);
    const key = JSON.stringify(s);
    if (key === lastBoardState || key === '{}') return;
    lastBoardState = key;
    post('boardState', s);
  };

  const applyAssist = () => {
    if (!document.getElementById('agr-assist-style')) {
      const st = document.createElement('style');
      st.id = 'agr-assist-style';
      st.textContent = ASSIST_STYLE;
      document.head.appendChild(st);
    }
    const heat = (assistSpec && assistSpec.heat) || {};
    const stats = (assistSpec && assistSpec.stats) || {};
    for (const el of document.querySelectorAll('.agr-heat')) {
      const host = el.parentElement;
      if (!host || !heat[host.id]) el.remove();
    }
    for (const el of document.querySelectorAll('.agr-stat')) {
      const host = el.parentElement;
      if (!host || !stats[host.id]) el.remove();
    }
    const play = (assistSpec && assistSpec.play) || {};
    for (const el of document.querySelectorAll('.agr-play')) {
      const host = el.parentElement;
      if (!host || !play[host.id]) el.remove();
    }
    for (const [id, p] of Object.entries(play)) {
      const host = document.getElementById(id);
      if (!host) continue;
      if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
      let el = host.querySelector(':scope > .agr-play');
      if (!el) {
        el = document.createElement('div');
        host.appendChild(el);
      }
      el.className = `agr-play ${p.level}${host.offsetWidth && host.offsetWidth < 90 ? ' p-narrow' : ''}`;
      el.textContent = p.text;
      el.title = p.tip;
    }
    for (const [id, h] of Object.entries(heat)) {
      const host = document.getElementById(id);
      if (!host) continue; // round card not revealed yet: panel only
      if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
      let el = host.querySelector(':scope > .agr-heat');
      if (!el) {
        el = document.createElement('div');
        el.className = 'agr-heat';
        host.appendChild(el);
      }
      el.className = `agr-heat ${h.level}`;
      el.innerHTML = `${esc(h.text)}${h.mine ? `<span class="agr-heat-mine">${esc(h.mine)}</span>` : ''}`;
      el.title = h.tip;
    }
    for (const [id, s] of Object.entries(stats)) {
      for (const host of document.querySelectorAll(`[id="${CSS.escape(id)}"]`)) {
        if (!host.closest('#draft-container, #hand-container')) continue;
        host.classList.add('agr-stat-host');
        let el = host.querySelector(':scope > .agr-stat');
        if (!el) {
          el = document.createElement('div');
          el.className = 'agr-stat';
          host.appendChild(el);
        }
        el.className = `agr-stat ${s.level}`;
        el.innerHTML = `${s.alert ? `<span class="agr-stat-alert">⚠ ${esc(s.alert)}</span>` : ''}${esc(s.text)}${s.combo ? `<span class="agr-stat-combo ${s.combo.level}">${esc(s.combo.text)}</span>` : ''}${
          s.opp ? `<span class="agr-stat-opp" style="--agr-opp:#${/^[0-9a-f]{6}$/i.test(s.opp.color) ? s.opp.color : 'b23a2e'}">${esc(s.opp.text)}</span>` : ''
        }`;
        el.title = s.tip;
      }
    }
  };

  const slimArgs = (args) => {
    const out = {};
    for (const [k, v] of Object.entries(args || {})) {
      if (k === 'card') out.card = slimCard(v);
      else if (k === 'cards' || k === 'hand') out[k] = findCards(v);
      else if (k === 'type' && v && typeof v === 'object') out.type = { ...v }; // newDraftPile pick quota
      else if (v == null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = v;
    }
    if (out.player_id != null) out.player_id = String(out.player_id);
    return out;
  };

  // Full card objects (with desc, costs, ...) so the board overlay can render cards that
  // BGA no longer has cached after a reload. `description` is derived HTML; tplPlayerCard
  // rebuilds it from `desc`.
  const fullCards = (val) => {
    const out = [];
    const walk = (v, depth) => {
      if (!v || typeof v !== 'object' || depth > 5) return;
      if (typeof v.id === 'string' && CARD_ID.test(v.id)) {
        if (v.desc) {
          const c = JSON.parse(JSON.stringify(v));
          delete c.description;
          out.push(c);
        }
        return;
      }
      for (const x of Array.isArray(v) ? v : Object.values(v)) walk(x, depth + 1);
    };
    walk(val, 0);
    return out;
  };
  const postCardData = (val) => {
    const cards = fullCards(val);
    if (cards.length) post('cardData', { cards });
  };

  const hook = (g) => {
    const q = g.notifqueue;
    const orig = q.dispatchNotification;
    q.dispatchNotification = function (notif) {
      try {
        if (notif && TRACKED.has(notif.type)) {
          window.__agrRecLog.push(notif);
          postCardData(notif.args);
          post('notif', { type: notif.type, args: slimArgs(notif.args), uid: notif.uid || null });
        }
      } catch (e) {
        console.warn('[agr-rec] notif hook error', e);
      }
      return orig.apply(this, arguments);
    };
  };

  // ---------- board overlay ----------
  // Draws the cards each opponent certainly / possibly holds next to their played cards,
  // using BGA's own card template, with a status badge in the top-right corner.

  const GHOST_STYLE = `
    .agr-ghost { position: relative; }
    /* Every inferred card is faded; only cards actually played in the game look normal. */
    .agr-ghost .player-card-resizable { opacity: .55; filter: saturate(.6); }
    /* zoomOnCard() clones the card as "<id>_animated": show the zoomed copy at full strength. */
    .agr-ghost[id$="_animated"] .player-card-resizable { opacity: 1; filter: none; }
    .agr-ghost.agr-possible { outline: 2px dashed #8a7a5c; outline-offset: -2px; border-radius: 8px; }
    .agr-ghost.agr-certain { outline: 2px solid #b03a2e; outline-offset: -2px; border-radius: 8px; }
    .agr-badge { position: absolute; top: -6px; right: -6px; z-index: 5; width: 22px; height: 22px; border-radius: 50%;
      color: #fff; font: bold 14px/22px sans-serif; text-align: center; box-shadow: 0 1px 3px rgba(0,0,0,.4); pointer-events: none; }
    .agr-round { position: absolute; top: -6px; left: -6px; z-index: 5; padding: 0 5px; border-radius: 8px; background: #6b4f2a;
      color: #fff; font: bold 11px/16px sans-serif; white-space: nowrap; box-shadow: 0 1px 3px rgba(0,0,0,.4); pointer-events: none; }
    .agr-played-host { position: relative; }
    .agr-round.agr-played-round { background: #2f5d8a; }
    .agr-round.agr-first-pick { background: #c9952b; color: #2b1d05; }
    .agr-ghost.agr-guessed { outline: 3px solid #7b4bb3; outline-offset: -2px; border-radius: 8px; }
    .agr-ghost.agr-by-guess { outline: 2px dashed #7b4bb3; outline-offset: -2px; border-radius: 8px; }
    .agr-ghost.agr-by-guess .agr-badge, .agr-badge.b-guessed { background: #7b4bb3; }
    .agr-guess-btn { position: absolute; bottom: 4px; right: 4px; z-index: 6; display: none; padding: 1px 7px; border-radius: 10px;
      background: #7b4bb3; color: #fff; font: bold 12px/18px sans-serif; cursor: pointer; white-space: nowrap;
      box-shadow: 0 1px 3px rgba(0,0,0,.4); }
    .agr-ghost:hover .agr-guess-btn, .agr-ghost.agr-guessed .agr-guess-btn { display: block; }
    .agr-guess-menu { position: absolute; bottom: 26px; right: 4px; z-index: 7; padding: 4px; border-radius: 8px; background: #fbf6ea;
      border: 1px solid #7b4bb3; box-shadow: 0 2px 8px rgba(0,0,0,.35); font: 12px sans-serif; color: #2b2116; }
    .agr-guess-menu div { padding: 3px 8px; border-radius: 5px; cursor: pointer; white-space: nowrap; }
    .agr-guess-menu div:hover { background: #e8dcf5; }
    .agr-guess-menu .agr-guess-menu-title { cursor: default; font-weight: bold; color: #7b4bb3; }
    .agr-guess-menu .agr-guess-menu-title:hover { background: none; }
    .agr-badge.b-certain { background: #b03a2e; }
    .agr-badge.b-possible { background: #8a7a5c; }
    .agr-ghost-tip { font-weight: bold; margin-bottom: 4px; }
    /* Inferred cards get their own block under the player's played cards (cards-wrapper). */
    .agr-board-ghosts { position: relative; display: flex; flex-wrap: wrap; gap: 6px; padding: 16px 5px 6px; margin-top: 6px;
      border-top: 2px dashed rgba(107, 79, 42, .55); pointer-events: all; }
    .agr-board-ghosts-title { position: absolute; top: -10px; left: 8px; padding: 0 6px; border-radius: 6px;
      background: rgba(251, 246, 234, .92); color: #4a3720; font: bold 11px/18px sans-serif; }
    #agr-pool { clear: both; margin: 8px 6px 12px; padding: 8px 10px 10px; border: 2px dashed #8a7a5c; border-radius: 10px;
      background: rgba(251, 246, 234, .55); }
    #agr-pool .agr-pool-title { font: bold 14px sans-serif; color: #4a3720; margin-bottom: 10px; }
    #agr-pool .agr-pool-cards { display: flex; flex-wrap: wrap; gap: 14px 8px; }
    /* Shrunk: these say least about any one opponent; hovering still shows the full card. */
    #agr-pool .agr-pool-cards .player-card { zoom: .6; }
    /* Each pool card sits in an unzoomed wrapper holding its tag, badge and ✎ button, so
       they keep their size and their click targets line up (nested zoom breaks hit testing). */
    #agr-pool .agr-pool-item { position: relative; }
    #agr-pool .agr-pool-item:hover .agr-guess-btn { display: block; }
    /* BGA sets pointer-events: none on the player-boards layout, so the pool must opt back in. */
    #agr-pool { pointer-events: auto; }
  `;
  const GHOST_BADGE = { certain: '★', possible: '?', guessed: '✎' };
  let guessLabels = { guess: '✎', unguess: '✕', pick: '' };

  const sendGuess = (id, pid) => window.postMessage({ source: SOURCE, kind: 'guess', payload: { id, pid } }, window.location.origin);

  // The ✎ button: on a player's board it guesses that player; in the shared pool it opens a
  // menu of the candidates; on a guessed card it clears the guess.
  const addGuessButton = (el, { id, status, cands }, pid) => {
    const btn = document.createElement('div');
    btn.className = 'agr-guess-btn';
    btn.textContent = status === 'guessed' ? guessLabels.unguess : guessLabels.guess;
    btn.addEventListener('click', (evt) => {
      evt.stopPropagation(); // don't zoom the card
      if (status === 'guessed') return sendGuess(id, null);
      if (pid) return sendGuess(id, pid);
      // The button may have been moved to a wrapper (pool cards): put the menu next to it.
      const host = btn.parentElement;
      const old = host.querySelector('.agr-guess-menu');
      if (old) return old.remove();
      const menu = document.createElement('div');
      menu.className = 'agr-guess-menu';
      menu.innerHTML = `<div class="agr-guess-menu-title">${esc(guessLabels.pick)}</div>`;
      for (const c of cands || []) {
        const row = document.createElement('div');
        row.textContent = c.name;
        row.addEventListener('click', (e2) => {
          e2.stopPropagation();
          sendGuess(id, c.pid);
        });
        menu.appendChild(row);
      }
      host.appendChild(menu);
    });
    el.appendChild(btn);
  };

  let ghostSpec = {}; // pid -> [{ id, status, tip, round, card }]
  let poolSpec = []; // [{ id, status, tip, card }]: cards any opponent may hold
  let poolTitle = '';
  let playedTags = {}; // card id -> round label for real cards opponents have played

  // Tags BGA's real played cards with the draft round they were taken in. BGA may create
  // the card element after our message (slide animation), so this is re-run periodically.
  const applyPlayedTags = () => {
    for (const tag of document.querySelectorAll('.agr-played-round')) {
      const host = tag.parentElement;
      if (!host || playedTags[host.id] !== tag.textContent) tag.remove();
    }
    for (const [id, label] of Object.entries(playedTags)) {
      const el = document.getElementById(id);
      if (!el || !el.closest('[id^="cards-wrapper-"], [id^="action-cards-group-"], #hand-container')) continue;
      if (el.querySelector(':scope > .agr-played-round')) continue;
      el.classList.add('agr-played-host');
      const tag = document.createElement('div');
      tag.className = 'agr-round agr-played-round' + (label === FIRST_PICK[0] || label === FIRST_PICK[1] ? ' agr-first-pick' : '');
      tag.textContent = label;
      el.appendChild(tag);
    }
  };
  const FIRST_PICK = ['首選', '首选'];

  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const removeGhosts = (g) => {
    for (const el of document.querySelectorAll('.agr-ghost')) {
      try {
        if (g.removeTooltip) g.removeTooltip(el.id);
      } catch (e) {}
      el.remove();
    }
    const pool = document.getElementById('agr-pool');
    if (pool) pool.remove();
    for (const block of document.querySelectorAll('.agr-board-ghosts')) block.remove();
  };

  // Appends one inferred card, drawn with BGA's own template, to `container`.
  const addGhost = (g, container, item, pid = null) => {
    const { id, status, tip, round, card, byGuess } = item;
    if (document.getElementById(id)) return; // BGA already shows the real card
    try {
      const c = { ...card, mini: true, location: 'inPlay' };
      const tmp = document.createElement('div');
      tmp.innerHTML = g.tplPlayerCard(c).trim();
      const el = tmp.firstElementChild;
      el.id = 'agr-ghost-' + id;
      el.dataset.id = 'agr-ghost-' + id;
      el.classList.add('agr-ghost', 'agr-' + status, 'mini');
      if (byGuess) el.classList.add('agr-by-guess');
      const badge = document.createElement('div');
      badge.className = 'agr-badge b-' + status;
      badge.textContent = GHOST_BADGE[status] || '';
      el.appendChild(badge);
      if (round) {
        // The draft turn in which this player would have taken the card.
        const tag = document.createElement('div');
        tag.className = 'agr-round';
        tag.textContent = round;
        el.appendChild(tag);
      }
      if (status === 'possible' || status === 'guessed') addGuessButton(el, item, pid);
      container.appendChild(el);
      // Same hover tooltip and click-to-zoom as BGA wires up for real cards in addCard().
      const tooltip = `<div class="agr-ghost-tip">${esc(tip)}</div>` + g.tplPlayerCard({ ...card }, true);
      if (g.addCustomTooltip) g.addCustomTooltip(el.id, tooltip);
      else if (g.addTooltipHtml) g.addTooltipHtml(el.id, tooltip);
      if (g.zoomOnCard) {
        el.dataset.zoomWired = '1';
        el.style.cursor = 'zoom-in';
        el.addEventListener('click', (evt) => {
          evt.stopPropagation();
          g.zoomOnCard(el.id);
        });
      }
    } catch (e) {
      console.warn('[agr-rec] ghost render failed', id, e);
    }
  };

  const renderGhosts = (g) => {
    if (!document.getElementById('agr-ghost-style')) {
      const st = document.createElement('style');
      st.id = 'agr-ghost-style';
      st.textContent = GHOST_STYLE;
      document.head.appendChild(st);
    }
    removeGhosts(g);
    for (const [pid, items] of Object.entries(ghostSpec)) {
      const wrapper = document.getElementById('cards-wrapper-' + pid);
      if (!wrapper || !items.length) continue;
      const block = document.createElement('div');
      block.id = 'agr-board-' + pid;
      block.className = 'agr-board-ghosts';
      block.innerHTML = `<div class="agr-board-ghosts-title">${esc(guessLabels.board || '')}</div>`;
      wrapper.after(block);
      for (const item of items) addGhost(g, block, item, pid);
    }
    // Cards any opponent may hold: one shared block under the central action board.
    const column = document.getElementById('player-boards-left-column');
    if (column && poolSpec.length) {
      const pool = document.createElement('div');
      pool.id = 'agr-pool';
      pool.innerHTML = `<div class="agr-pool-title">? ${esc(poolTitle)}</div><div class="agr-pool-cards"></div>`;
      column.appendChild(pool);
      const cards = pool.querySelector('.agr-pool-cards');
      for (const item of poolSpec) {
        const wrap = document.createElement('div');
        wrap.className = 'agr-pool-item';
        cards.appendChild(wrap);
        addGhost(g, wrap, item);
        const el = wrap.querySelector('.agr-ghost');
        if (!el) {
          wrap.remove();
          continue;
        }
        // Lift the overlays out of the zoomed card (see the .agr-pool-item CSS).
        for (const part of el.querySelectorAll(':scope > .agr-badge, :scope > .agr-round, :scope > .agr-guess-btn')) wrap.appendChild(part);
      }
    }
    // Player boards have a JS-computed fixed height; recompute it so extra cards push the
    // next row down instead of overlapping it.
    try {
      if (g.updatePlayerBoardScale) g.updatePlayerBoardScale();
    } catch (e) {}
  };

  // BGA sometimes rebuilds the player boards; put the ghosts back if they disappear.
  const ghostCount = () => Object.values(ghostSpec).reduce((n, items) => n + items.length, 0) + poolSpec.length;
  const keepGhosts = (g) =>
    setInterval(() => {
      if (ghostCount() && document.querySelectorAll('.agr-ghost').length === 0) renderGhosts(g);
      applyPlayedTags();
      if (assistSpec) applyAssist(); // BGA re-renders draft piles and hands
      postBoardState(g);
      postRound();
    }, 2000);

  let tries = 0;
  const timer = setInterval(() => {
    const g = window.gameui;
    if (g && g.game_name && g.game_name !== 'agricola') return clearInterval(timer);
    if (g && g.gamedatas && g.notifqueue && g.player_id) {
      clearInterval(timer);
      hook(g);
      post('snapshot', snapshot(g));
      postCardData([g.gamedatas.playerCards, g.gamedatas.players[g.player_id] && g.gamedatas.players[g.player_id].hand, g.gamedatas.draft]);
      keepGhosts(g);
      detectAssistMode(g).then((mode) => {
        post('assistMode', mode);
        // 賽後檢討：只有 BGA 說已結束的牌桌才送（重播的 g_gamelogs 一打開就有整場）
        if (mode.reason !== 'replay' || !window.AgrReviewLog || !Array.isArray(window.g_gamelogs)) return;
        const events = window.AgrReviewLog.extract(window.g_gamelogs).map((e) => (e.en ? { ...e, name: tr(e.en) } : e));
        if (events.length) post('review', { events });
      });
      window.addEventListener('message', (e) => {
        if (e.source !== window || !e.data || e.data.source !== SOURCE) return;
        // Let content.js ask for a fresh snapshot (e.g. after a manual resync).
        if (e.data.kind === 'requestSnapshot') post('snapshot', snapshot(g));
        if (e.data.kind === 'assist') {
          assistSpec = e.data.payload && e.data.payload.enabled ? e.data.payload : null;
          applyAssist();
        }
        if (e.data.kind === 'ghosts') {
          const next = { byPlayer: e.data.payload.byPlayer || {}, pool: e.data.payload.pool || [], title: e.data.payload.poolTitle || '' };
          const unchanged = JSON.stringify(next) === JSON.stringify({ byPlayer: ghostSpec, pool: poolSpec, title: poolTitle });
          ghostSpec = next.byPlayer;
          poolSpec = next.pool;
          poolTitle = next.title;
          playedTags = e.data.payload.playedTags || {};
          if (e.data.payload.guessLabels) guessLabels = e.data.payload.guessLabels;
          applyPlayedTags();
          if (!unchanged || document.querySelectorAll('.agr-ghost').length !== ghostCount()) renderGhosts(g);
        }
      });
      console.log('[agr-rec] hooked table', g.table_id);
    } else if (++tries > 240) {
      clearInterval(timer); // not a game page
    }
  }, 500);
})();
