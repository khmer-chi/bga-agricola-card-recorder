// 選牌輔助（isolated world，載入在 content.js 之前）：
//  - 行動格熱度：依這場輪抽推論的手牌與已打出的卡，算每個行動格對各玩家的重要程度
//  - 卡片統計：從 agricola-bga.taiwan.im 的 API 取競技場選牌價值、打出率、直接得分
// 只放純計算與 API 快取；畫面由 content.js（面板）與 inject.js（版圖疊加）負責。
// 是否啟用由 inject.js 判斷（重播、朋友局、不計分局才啟用；排名賽與競技場停用）。
(() => {
  const API_BASE = 'https://agricola-bga.taiwan.im/api/v1';
  const CACHE_KEY = 'agr-assist-cards-v7'; // v7：拿掉 trig / plow / fieldTrig / extra（改用網站公式）；v4 boost；v3 combo
  const CACHE_TTL = 12 * 60 * 60 * 1000;

  // 熱度權重：對手已打出的卡最確定，推論出的手牌依確定程度遞減；state = 農場狀態造成的需求
  const WEIGHT = { played: 1, certain: 0.7, guessed: 0.7, possible: 0.3, mine: 1, minePlayed: 1, state: 1, stateUrgent: 1 };
  // 兩種熱度：
  //  - now（現況）：只算已經打出的卡與農場狀態（可自然生育）→ 這格現在就有人要
  //    迫切生育（家人 < 5）前期人人都符合，放在現況只是固定雜訊，所以只算進大局（stateUrgent）
  //  - all（大局）：再加上推論出的手牌（確定 / 猜測 / 可能）與我手上還沒打的牌
  const NOW_STATUSES = new Set(['played', 'minePlayed', 'state']);
  const MAX_FAMILY = 5;

  /**
   * 農場狀態造成的需求（不靠卡片）：
   *  - 自然生育：家人 < 5 且房間 > 家人
   *  - 迫切生育：家人 < 5（不需要空房間）
   * boardState: { [pid]: { family, rooms } }
   * 回傳 heat 用的 contributions：[{ pid, status: 'state', actionNames, label }]
   */
  const stateDemands = (boardState) => {
    const out = [];
    for (const [pid, s] of Object.entries(boardState || {})) {
      if (!s || s.family == null || s.rooms == null || s.family >= MAX_FAMILY) continue;
      if (s.rooms > s.family) {
        out.push({ pid, status: 'state', actionNames: ['Wish for Children'], label: `可生育（房間 ${s.rooms} > 家人 ${s.family}）` });
      }
      out.push({ pid, status: 'stateUrgent', actionNames: ['Urgent Wish for Children'], label: `可迫切生育（家人 ${s.family} < ${MAX_FAMILY}）` });
    }
    return out;
  };

  // 卡片效果文字裡的 __X__ 不一定是行動格名稱；動作類的對應到會提供該動作的行動格。
  // 值是行動格的英文名稱（BGA gamedatas.cards 的 name），比對時忽略大小寫。
  const ALIASES = {
    'bake bread': ['Grain Utilization'],
    sow: ['Grain Utilization', 'Cultivation'],
    'minor improvement': ['Meeting place', 'Improvements', 'House Redevelopment'],
    'major improvement': ['Improvements', 'House Redevelopment'],
    'major or minor improvement': ['Improvements', 'House Redevelopment', 'Meeting place'],
    'minor/major improvement': ['Improvements', 'House Redevelopment', 'Meeting place'],
    'build fences': ['Fencing', 'Farm Redevelopment'],
    'build rooms': ['Farm Expansion'],
    'building rooms': ['Farm Expansion'],
    'build wood rooms': ['Farm Expansion'],
    'build stables': ['Farm Expansion'],
    'family growth': ['Wish for Children', 'Urgent Wish for Children'],
    'family growth with room only': ['Wish for Children'],
    'family growth even without room': ['Urgent Wish for Children'],
    renovation: ['House Redevelopment', 'Farm Redevelopment'],
    quarry: ['Western Quarry', 'Eastern Quarry'],
    'grain/vegetable seeds': ['Grain Seeds', 'Vegetable Seeds'],
  };

  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

  // actions: [{ id: 'ActionFarmland', name: 'Farmland', zh: '犁田' }]
  // 回傳 token（小寫）→ 行動格 id 陣列
  const buildTokenIndex = (actions) => {
    const byName = {};
    for (const a of actions || []) (byName[norm(a.name)] = byName[norm(a.name)] || []).push(a.id);
    const index = { ...byName };
    for (const [token, names] of Object.entries(ALIASES)) {
      const ids = names.flatMap((n) => byName[norm(n)] || []);
      if (ids.length) index[token] = [...new Set(ids)];
    }
    return index;
  };

  // 卡片（英文效果文字）會用到哪些行動格
  const spacesForCard = (descLines, tokenIndex) => {
    const out = new Set();
    for (const line of descLines || []) {
      for (const m of String(line).matchAll(/__(.+?)__/g)) for (const id of tokenIndex[norm(m[1])] || []) out.add(id);
    }
    return [...out];
  };

  /**
   * 行動格熱度。
   * contributions: [{ cardId, pid, status }]，status = played | certain | guessed | possible | mine（我手上） | minePlayed（我打出）
   *   或農場狀態：[{ pid, status: 'state', actionNames, label }]（見 stateDemands）
   * descOf(cardId) → 英文效果文字陣列
   * 回傳 { [actionId]: { total, byPlayer: {pid: 分數}, mine, cards: [{cardId?, label?, pid, status, w}] } }
   * total 只算對手；自己的需求放在 mine。
   * scope = 'now' 只算 NOW_STATUSES；'all'（預設）全部都算。
   */
  const computeHeat = ({ actions, contributions, descOf, myId, scope = 'all' }) => {
    const tokenIndex = buildTokenIndex(actions);
    const heat = {};
    for (const a of actions || []) heat[a.id] = { total: 0, byPlayer: {}, mine: 0, cards: [] };
    for (const { cardId, pid, status, actionNames, label } of contributions) {
      const w = WEIGHT[status] || 0;
      if (!w || (scope === 'now' && !NOW_STATUSES.has(status))) continue;
      const targets = actionNames
        ? [...new Set(actionNames.flatMap((n) => tokenIndex[norm(n)] || []))]
        : spacesForCard(descOf(cardId), tokenIndex);
      for (const actionId of targets) {
        const h = heat[actionId];
        if (!h) continue;
        h.cards.push(cardId ? { cardId, pid, status, w } : { label, pid, status, w });
        if (pid === myId) h.mine += w;
        else {
          h.byPlayer[pid] = (h.byPlayer[pid] || 0) + w;
          h.total += w;
        }
      }
    }
    return heat;
  };

  // ---------- 組合：輪抽時，牌包裡的牌跟我已選 / 已打出的牌搭不搭 ----------
  // 純規則推估（還沒有成對的對局統計）：
  //  1. 路線相近：API 的 routes（每條路線的傾向）先減掉全卡平均再算 cosine
  //  2. 用到同一個行動格：效果文字的 __行動格__ 對到同一格，每次去都兩張一起觸發
  //  3. 一張產、一張用：A 效果產出的資源剛好是 B 效果要花掉的（費用不算：建材到處都拿得到；食物也不算：每張都跟食物有關）
  const ROUTE_KEYS = ['cardScore', 'animals', 'crops', 'stoneHouse', 'family5'];
  const ROUTE_ZH = { cardScore: '卡片得分', animals: '動物', crops: '作物', stoneHouse: '石屋', family5: '五人家庭' };
  const RES = ['WOOD', 'CLAY', 'REED', 'STONE', 'GRAIN', 'VEGETABLE', 'FOOD', 'SHEEP', 'PIG', 'CATTLE'];
  const RES_ZH = { WOOD: '木材', CLAY: '黏土', REED: '蘆葦', STONE: '石頭', GRAIN: '穀物', VEGETABLE: '蔬菜', FOOD: '食物', SHEEP: '羊', PIG: '豬', CATTLE: '牛' };
  // 同路線只是傾向：單靠它（最多 0.4）不到顯示門檻 0.5，要有實際連動（共用行動格、產→用）才會出現組合
  const COMBO_W = { route: 0.4, space: 0.6, flow: 0.5, maxSpace: 1.2, maxFlow: 1, others: 0.25 };

  const resTokens = (text) => [...String(text).matchAll(/<([A-Z_]+)>/g)].map((m) => m[1]).filter((r) => RES.includes(r));
  const CONSUME = /\b(pay|pays|paying|exchange|exchanges|discard|return|spend|convert|turn)\b/i;
  const SPLIT = /\b(for|into|to receive|to get|and get|then get)\b/i;
  const PRODUCE = /\b(get|gets|receive|receives|gain|gains|harvest|take|takes)\b/i;

  // 一張卡的效果會產出 / 花掉哪些資源（從英文效果文字推估）
  const resourceFlows = (descLines) => {
    const produce = new Set();
    const consume = new Set();
    for (const line of descLines || []) {
      for (const sentence of String(line).split(/[.;]/)) {
        const c = sentence.match(CONSUME);
        if (c) {
          const rest = sentence.slice(c.index);
          const cut = rest.search(SPLIT);
          resTokens(cut < 0 ? rest : rest.slice(0, cut)).forEach((r) => consume.add(r));
          if (cut >= 0) resTokens(rest.slice(cut)).forEach((r) => produce.add(r));
          continue;
        }
        const p = sentence.match(PRODUCE);
        if (p) resTokens(sentence.slice(p.index)).forEach((r) => produce.add(r));
      }
    }
    return { produce, consume };
  };

  // 全卡 routes 的平均（拿來置中，不然每張都偏 family5，彼此看起來都很像）
  const routeMean = (stats) => {
    const sum = Object.fromEntries(ROUTE_KEYS.map((k) => [k, 0]));
    let n = 0;
    for (const s of Object.values(stats || {})) {
      if (!s || !s.routes) continue;
      n++;
      for (const k of ROUTE_KEYS) sum[k] += Number(s.routes[k]) || 0;
    }
    return Object.fromEntries(ROUTE_KEYS.map((k) => [k, n ? sum[k] / n : 0]));
  };

  const routeMatch = (ra, rb, mean) => {
    if (!ra || !rb) return null;
    const a = ROUTE_KEYS.map((k) => (Number(ra[k]) || 0) - mean[k]);
    const b = ROUTE_KEYS.map((k) => (Number(rb[k]) || 0) - mean[k]);
    const dot = a.reduce((t, x, i) => t + x * b[i], 0);
    const na = Math.hypot(...a);
    const nb = Math.hypot(...b);
    if (!na || !nb) return null;
    // 兩張卡都高於平均最多的那條路線，用來說明
    let best = null;
    ROUTE_KEYS.forEach((k, i) => {
      if (a[i] > 0 && b[i] > 0 && (!best || a[i] * b[i] > best.v)) best = { k, v: a[i] * b[i] };
    });
    return { cos: dot / (na * nb), route: best && best.k };
  };

  /**
   * 兩張卡的組合分數。ctx = { stats, descOf, tokenIndex, mean, nameOf, actionName }
   * 回傳 { score, reasons: [文字] }
   */
  // taiwan.im 的搭配：文字規則找候選 + 多 agent 評分（r：3 引擎級、2 強搭配、1 小幫助；評 0 的已拿掉）。
  // 沒評過的用規則分數 sc 壓到 0.4–1.9（跟網站排序一樣）。
  const TIER_ZH = { 3: '引擎級', 2: '強搭配', 1: '小幫助' };
  const ratedScore = (e) => (e.r != null ? e.r : Math.min(1.9, 0.4 + (e.sc || 0) * 0.4));
  const flipWhy = (w) => String(w).replace(/這張|對方/g, (m) => (m === '這張' ? '對方' : '這張'));
  const ratedPair = (a, b, ctx) => {
    const sa = (ctx.stats && ctx.stats[a]) || {};
    const sb = (ctx.stats && ctx.stats[b]) || {};
    if (!Array.isArray(sa.combo) && !Array.isArray(sb.combo)) return null; // 舊快取 / 離線：改用下面的規則
    let e = (sa.combo || []).find((x) => x.id === b);
    let why = e ? e.why : null;
    if (!e) {
      e = (sb.combo || []).find((x) => x.id === a);
      why = e ? (e.why || []).map(flipWhy) : null;
    }
    if (!e) return { score: 0, reasons: [] };
    const head = e.r != null ? `${TIER_ZH[e.r]}${e.note ? '：' + e.note : ''}` : '規則推估';
    const detail = e.r != null && e.note ? [] : (why || []).map((w) => w.replace(/這張/g, ctx.nameOf(a)).replace(/對方/g, ctx.nameOf(b)));
    return { score: ratedScore(e), reasons: [head, ...detail], rated: e.r != null };
  };

  // 同格疊加、犁田鏈以前是插件自己補的下限；現在 taiwan.im 公式算進去了（後端 src/analysis/chainValue.ts），直接用 API 的分數
  const comboPair = (a, b, ctx) => {
    const rated = ratedPair(a, b, ctx);
    if (rated) return rated;
    const sa = (ctx.stats && ctx.stats[a]) || {};
    const sb = (ctx.stats && ctx.stats[b]) || {};
    const reasons = [];
    let score = 0;

    const rm = routeMatch(sa.routes, sb.routes, ctx.mean);
    if (rm && rm.cos >= 0.5 && rm.route) {
      score += COMBO_W.route * rm.cos;
      reasons.push(`同走${ROUTE_ZH[rm.route]}路線`);
    }

    if (ctx.tokenIndex) {
      // 以「概念」計數（例如「播種」同時對到穀物利用與耕作，只算一次）
      const concepts = (id) =>
        new Set((ctx.descOf(id) || []).flatMap((l) => [...String(l).matchAll(/__(.+?)__/g)].map((m) => norm(m[1]))).filter((t) => ctx.tokenIndex[t]));
      const ca = concepts(a);
      const shared = [...concepts(b)].filter((t) => ca.has(t));
      if (shared.length) {
        score += Math.min(COMBO_W.maxSpace, COMBO_W.space * shared.length);
        const spaces = [...new Set(shared.flatMap((t) => ctx.tokenIndex[t]))];
        const names = [...new Set(spaces.map((id) => (ctx.actionName ? ctx.actionName(id) : id)))];
        reasons.push(`都用${names.join('、')}`);
      }
    }

    const fa = resourceFlows(ctx.descOf(a));
    const fb = resourceFlows(ctx.descOf(b));
    let flow = 0;
    for (const [from, to, f1, f2] of [[a, b, fa, fb], [b, a, fb, fa]]) {
      const named = [];
      for (const r of f1.produce) {
        if (r === 'FOOD' || !f2.consume.has(r)) continue;
        flow += COMBO_W.flow;
        named.push(RES_ZH[r]);
      }
      if (named.length) reasons.push(`${ctx.nameOf(from)}產${named.join('、')} → ${ctx.nameOf(to)}用`);
    }
    score += Math.min(COMBO_W.maxFlow, flow);
    return { score: Math.round(score * 10) / 10, reasons };
  };

  // 一張候選卡跟我所有已選 / 已打出的牌的組合。重點是「最好的那一組兩張」：
  // 總分 = 最好的配對 + 其他配對 × 0.25（手牌越多不會無限變大）
  const comboFor = (cardId, mineIds, ctx) => {
    const pairs = mineIds
      .filter((m) => m !== cardId)
      .map((m) => ({ with: m, ...comboPair(cardId, m, ctx) }))
      .filter((p) => p.score > 0)
      .sort((x, y) => y.score - x.score);
    const rest = pairs.slice(1).reduce((t, p) => t + p.score, 0);
    const total = pairs.length ? Math.round((pairs[0].score + COMBO_W.others * rest) * 10) / 10 : 0;
    return { total, pairs };
  };

  // 對手要不要這張：跟某位對手的牌（已打出 w=1、確定 / 猜測 0.7）最好的一組。
  // holdings = [{ id, w, status }]；回傳 { score, with, status, reasons } 或 null
  const comboAgainst = (cardId, holdings, ctx) => {
    let best = null;
    for (const h of holdings) {
      if (h.id === cardId) continue;
      const p = comboPair(cardId, h.id, ctx);
      const score = Math.round(p.score * h.w * 10) / 10;
      if (score > 0 && (!best || score > best.score)) best = { score, with: h.id, status: h.status, reasons: p.reasons };
    }
    return best;
  };

  // 一組牌彼此之間的組合（我的手牌 + 已打出），由強到弱
  const combosWithin = (ids, ctx, min = 1) => {
    const out = [];
    for (let i = 0; i < ids.length; i++)
      for (let j = i + 1; j < ids.length; j++) {
        const p = comboPair(ids[i], ids[j], ctx);
        if (p.score >= min) out.push({ a: ids[i], b: ids[j], ...p });
      }
    return out.sort((x, y) => y.score - x.score);
  };

  // 同一個牌包裡彼此搭配的兩張：能不能一起拿到？
  //   both：類型不同、各自還有配額 → 這一輪就能兩張都拿
  //   wheel：同類型，先拿選牌價值高的；牌包轉一圈回來時這類還有剩，而且其他對手有足夠多更好的同類牌可拿 → 可能繞回
  //   unlikely：會回來但前面好牌不夠多，大概會被拿走
  //   once：牌包不會再回到我手上（輪抽剩不到一圈）或回來時這類已經拿光 → 只能拿一張
  // opts = { pile, typeOf, vPct, quota: {type: n} | null, players, turn, total, min }
  const pilePairs = (opts, ctx) => {
    const { pile, typeOf, vPct, quota, players, turn, total, min = 2 } = opts;
    const q = (t) => (quota && quota[t] != null ? Number(quota[t]) : 1);
    const v = (id) => (vPct(id) == null ? 0 : vPct(id));
    const returnsAt = turn != null ? turn + players : null;
    const returns = returnsAt != null && total != null && returnsAt <= total;
    const out = [];
    for (let i = 0; i < pile.length; i++)
      for (let j = i + 1; j < pile.length; j++) {
        const p = comboPair(pile[i], pile[j], ctx);
        if (p.score < min) continue;
        const [take, leave] = v(pile[i]) >= v(pile[j]) ? [pile[i], pile[j]] : [pile[j], pile[i]];
        const t = typeOf(take);
        let mode;
        if (t !== typeOf(leave) && q(t) >= 1 && q(typeOf(leave)) >= 1) mode = 'both';
        else if (q(t) >= 2) mode = 'both';
        else {
          const sameType = pile.filter((id) => typeOf(id) === t);
          const leftWhenBack = sameType.length - players * q(t);
          if (!returns || leftWhenBack < 1) mode = 'once';
          else {
            // 對手（players - 1 人，各拿 q 張）先拿比 leave 好的同類牌
            const better = sameType.filter((id) => id !== take && id !== leave && v(id) > v(leave)).length;
            mode = better >= (players - 1) * q(t) ? 'wheel' : 'unlikely';
          }
        }
        out.push({ a: pile[i], b: pile[j], take, leave, mode, returnsAt: returns ? returnsAt : null, score: p.score, reasons: p.reasons });
      }
    const rank = { both: 0, wheel: 1, unlikely: 2, once: 3 };
    return out.sort((x, y) => y.score - x.score || rank[x.mode] - rank[y.mode]);
  };

  // ---------- 卡片統計 API ----------

  const fetchMeta = () => fetch(`${API_BASE}/meta`, { credentials: 'omit' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const fetchAllCards = async (knownMeta) => {
    const res = await fetch(`${API_BASE}/cards`, { credentials: 'omit' });
    if (!res.ok) throw new Error(`API ${res.status}`);
    const { cards } = await res.json();
    const meta = knownMeta || (await fetchMeta());
    const stats = {};
    for (const c of cards) {
      stats[c.id] = {
        zh: c.zh,
        type: c.type || null,
        descEn: c.descEn,
        vPct: c.s ? c.s.vPct : null,
        playRate: c.s ? c.s.playRate : null,
        points: c.s ? c.s.points : null,
        round: c.s ? c.s.round : null,
        vSeen: c.s ? c.s.vSeen : 0,
        routes: (c.s && c.s.routes) || null,
        cost: c.cost || null,
        boost: c.boost ? { max: Number(c.boost.max) || 0, strong: Number(c.boost.strong) || 0 } : null, // 搭配潛力：最高評分、強搭配以上的數量
        combo: (c.combo || []).map((x) => ({ id: x.id, r: x.r == null ? null : x.r, sc: x.sc || 0, note: x.note || '', why: x.why || [] })),
      };
    }
    return { stats, meta, fetchedAt: Date.now() };
  };

  // ext = chrome / browser；先用快取（12 小時內），但先問 /meta 的 dataVersion：網站部署了新資料就馬上重抓。
  // 過期或沒有才打 API；API 失敗就沿用舊快取
  const loadCardStats = async (ext) => {
    let cached = null;
    try {
      cached = (await ext.storage.local.get(CACHE_KEY))[CACHE_KEY] || null;
    } catch (e) {}
    let meta = null;
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) {
      meta = await fetchMeta();
      const version = meta && meta.dataVersion;
      if (!version || (cached.meta && cached.meta.dataVersion === version)) return cached;
    }
    try {
      const fresh = await fetchAllCards(meta);
      try {
        await ext.storage.local.set({ [CACHE_KEY]: fresh });
      } catch (e) {}
      return fresh;
    } catch (e) {
      console.warn('[agr-rec] card stats API failed', e);
      return cached;
    }
  };

  // ---------- 打法分析（taiwan.im /api/v1/play）：這回合第一個工人放哪格、這階段多去一次多拿幾分 ----------
  // 數字都已扣掉玩家實力（「比預期多拿幾分」），是相關不是因果。
  const PLAY_KEY = 'agr-assist-play-v2'; // v2：分層 + 收縮的 first、behind（節奏檢查）
  const STAGES = [[1, 4], [5, 7], [8, 9], [10, 11], [12, 13], [14, 14]];
  const stageOf = (r) => STAGES.findIndex(([a, b]) => r >= a && r <= b);
  const playKey = (id) => (id === 'ActionLessons4' ? 'ActionLessons' : id);
  // 顯著 = 95% 區間不含 0
  const significant = (x) => !!x && (x.lo > 0 || x.hi < 0);

  /**
   * 某格在第 round 回合的提示。first = 這回合第一個工人放這格 vs 同順位、同樣有沒有相關卡的其他人（已往 0 收縮）；
   * 知道我有沒有相關卡（rel）就改用那一組，知道這格現在累積多少（amount）就再改用高 / 低那一半（有資料才換）。
   * n 是所用那一組的人數（那組沒給就 null）；share、raw 資料只有全部人的，所以另外附上 allN（全部人的人數）一起看。
   * stage = 這階段每多去一次。
   */
  const playHint = (play, actionId, round, { rel = null, amount = null } = {}) => {
    if (!play || !round) return null;
    const id = playKey(actionId);
    const f = play.first && play.first[round] && play.first[round][id];
    const sp = play.spaces && play.spaces[id];
    const k = stageOf(round);
    const st = sp && sp.stages && k >= 0 ? sp.stages[k] : null;
    let first = null;
    if (f) {
      let pick = f;
      const basis = [];
      const byCard = rel === true ? f.withCard : rel === false ? f.noCard : null;
      if (byCard) {
        pick = byCard;
        basis.push(rel ? '有相關卡的人' : '沒相關卡的人');
      }
      if (amount != null && f.amount) {
        const half = amount >= f.amount.cut ? f.amount.high : f.amount.low;
        if (half) {
          pick = half;
          basis.length = 0; // 累積數量那組是全部人（不分有沒有卡）
          basis.push(amount >= f.amount.cut ? `累積 ≥ ${f.amount.cut} 時` : `累積 < ${f.amount.cut} 時`);
        }
      }
      // 知道我屬於哪一組、但那組人數不夠（例如幾乎只有手上有相關卡的人會去）→ 整體的數字不適用，不算顯著
      const otherOnly = rel != null && !byCard && !!(rel ? f.noCard : f.withCard) && pick === f;
      first = { diff: pick.diff, lo: pick.lo, hi: pick.hi, sig: significant(pick) && !otherOnly, n: pick.n ?? null, allN: f.n ?? null, share: f.share, raw: f.raw, basis: basis.join('') };
    }
    const stage = st ? { slope: st.slope, lo: st.lo, hi: st.hi, sig: significant(st), label: STAGES[k][0] === STAGES[k][1] ? `${STAGES[k][0]}` : `${STAGES[k][0]}–${STAGES[k][1]}` } : null;
    if (!first && !stage) return null;
    return { first, stage };
  };

  /** 這格對這個農場現在用不用得到（用不到就不標）：已經有工人（累積量也變 0，數字會錯）；生育要有空房間 / 家人 < 5，石房不用再翻修 */
  const spaceUsable = (actionId, s, taken = []) => {
    if (taken.includes(actionId)) return false;
    if (!s) return true;
    if (actionId === 'ActionWishChildren') return s.family < MAX_FAMILY && s.rooms > s.family;
    if (actionId === 'ActionUrgentWishChildren') return s.family < MAX_FAMILY;
    if (actionId === 'ActionHouseRedevelopment' || actionId === 'ActionFarmRedevelopment') return s.roomType !== 'Stone';
    return true;
  };

  // ---------- 節奏檢查：關鍵時機做到了沒（農場狀態從畫面讀） ----------
  const MILESTONES = {
    family3: '生第 3 人', family4: '生第 4 人', family5: '生第 5 人', room: '第一次蓋房',
    clay: '翻修成磚房', stone: '翻修成石房', plow: '第一次犁田', sow: '第一次播種', fence: '第一次蓋柵欄',
  };
  const milestonesDone = (s) => {
    const done = new Set();
    if (!s) return done;
    if (s.family >= 3) done.add('family3');
    if (s.family >= 4) done.add('family4');
    if (s.family >= 5) done.add('family5');
    if (s.rooms >= 3) done.add('room');
    if (s.roomType === 'Clay' || s.roomType === 'Stone') done.add('clay');
    if (s.roomType === 'Stone') done.add('stone');
    if (s.fields > 0) done.add('plow');
    if (s.sown) done.add('sow');
    if (s.fences > 0) done.add('fence');
    return done;
  };
  /**
   * 第 round 回合還沒做到、而且「到這回合結束還沒做到」的人不到 lateMax（多數人已經做到）、平均顯著吃虧 → 提醒。
   * 回傳 [{ k, zh, late, diff, lo, hi }]，最吃虧的在前。
   */
  const paceCheck = (play, s, round, lateMax = 0.6) => {
    if (!play || !play.behind || !s || !round) return [];
    const done = milestonesDone(s);
    const out = [];
    for (const k of Object.keys(MILESTONES)) {
      if (done.has(k)) continue;
      const row = play.behind[k] && play.behind[k].rounds && play.behind[k].rounds[round];
      if (!row || !(row.hi < 0) || row.late > lateMax) continue;
      out.push({ k, zh: MILESTONES[k], late: row.late, diff: row.diff, lo: row.lo, hi: row.hi });
    }
    return out.sort((a, b) => a.diff - b.diff);
  };

  const fetchPlay = () => fetch(`${API_BASE}/play`, { credentials: 'omit' }).then((r) => (r.ok ? r.json() : null));
  // 跟卡片資料一樣：12 小時內且網站 dataVersion 沒變就用快取，API 失敗沿用舊快取
  const loadPlayStats = async (ext) => {
    let cached = null;
    try {
      cached = (await ext.storage.local.get(PLAY_KEY))[PLAY_KEY] || null;
    } catch (e) {}
    let version = null;
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) {
      const meta = await fetchMeta();
      version = meta && meta.dataVersion;
      if (!version || cached.dataVersion === version) return cached;
    }
    try {
      const j = await fetchPlay();
      if (!j) throw new Error('no data');
      if (!version) {
        const meta = await fetchMeta();
        version = meta && meta.dataVersion;
      }
      const fresh = { first: j.first || {}, spaces: j.spaces || {}, behind: j.behind || {}, tables: j.tables || 0, dataVersion: version || null, fetchedAt: Date.now() };
      try {
        await ext.storage.local.set({ [PLAY_KEY]: fresh });
      } catch (e) {}
      return fresh;
    } catch (e) {
      console.warn('[agr-rec] play API failed', e);
      return cached;
    }
  };

  const api = { WEIGHT, NOW_STATUSES, ALIASES, resourceFlows, routeMean, routeMatch, comboPair, comboFor, comboAgainst, combosWithin, pilePairs, buildTokenIndex, spacesForCard, stateDemands, computeHeat, loadCardStats, playHint, spaceUsable, milestonesDone, paceCheck, MILESTONES, loadPlayStats, API_BASE };
  globalThis.AgrAssist = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
