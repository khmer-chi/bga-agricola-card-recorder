// 選牌輔助（isolated world，載入在 content.js 之前）：
//  - 行動格熱度：依這場輪抽推論的手牌與已打出的卡，算每個行動格對各玩家的重要程度
//  - 卡片統計：從 agricola-bga.taiwan.im 的 API 取競技場選牌價值、打出率、直接得分
// 只放純計算與 API 快取；畫面由 content.js（面板）與 inject.js（版圖疊加）負責。
// 是否啟用由 inject.js 判斷（重播、朋友局、不計分局才啟用；排名賽與競技場停用）。
(() => {
  const API_BASE = 'https://agricola-bga.taiwan.im/api/v1';
  const CACHE_KEY = 'agr-assist-cards';
  const CACHE_TTL = 12 * 60 * 60 * 1000;

  // 熱度權重：對手已打出的卡最確定，推論出的手牌依確定程度遞減；state = 農場狀態造成的需求
  const WEIGHT = { played: 1, certain: 0.7, guessed: 0.7, possible: 0.3, mine: 1, minePlayed: 1, state: 1 };
  // 兩種熱度：
  //  - now（現況）：只算已經打出的卡與農場狀態 → 這格現在就有人要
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
      out.push({ pid, status: 'state', actionNames: ['Urgent Wish for Children'], label: `可迫切生育（家人 ${s.family} < ${MAX_FAMILY}）` });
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

  // ---------- 卡片統計 API ----------

  const fetchAllCards = async () => {
    const res = await fetch(`${API_BASE}/cards`, { credentials: 'omit' });
    if (!res.ok) throw new Error(`API ${res.status}`);
    const { cards } = await res.json();
    const meta = await fetch(`${API_BASE}/meta`, { credentials: 'omit' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const stats = {};
    for (const c of cards) {
      stats[c.id] = {
        zh: c.zh,
        descEn: c.descEn,
        vPct: c.s ? c.s.vPct : null,
        playRate: c.s ? c.s.playRate : null,
        points: c.s ? c.s.points : null,
        round: c.s ? c.s.round : null,
        vSeen: c.s ? c.s.vSeen : 0,
      };
    }
    return { stats, meta, fetchedAt: Date.now() };
  };

  // ext = chrome / browser；先用快取（12 小時內），過期或沒有才打 API；API 失敗就沿用舊快取
  const loadCardStats = async (ext) => {
    let cached = null;
    try {
      cached = (await ext.storage.local.get(CACHE_KEY))[CACHE_KEY] || null;
    } catch (e) {}
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) return cached;
    try {
      const fresh = await fetchAllCards();
      try {
        await ext.storage.local.set({ [CACHE_KEY]: fresh });
      } catch (e) {}
      return fresh;
    } catch (e) {
      console.warn('[agr-rec] card stats API failed', e);
      return cached;
    }
  };

  const api = { WEIGHT, NOW_STATUSES, ALIASES, buildTokenIndex, spacesForCard, stateDemands, computeHeat, loadCardStats, API_BASE };
  globalThis.AgrAssist = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
