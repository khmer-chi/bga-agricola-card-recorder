// 賽後檢討：只用在已結束的牌桌（重播）。兩個 world 都會載入：
//  - extract（inject.js 用）：把重播的 g_gamelogs 濃縮成事件
//  - build（content.js 用）：算出節奏對照、關鍵時刻、時間軸
// 只寫紀錄裡看得到的先後，不推測因果。
(() => {
  const RENOVATE_SPACES = new Set(['ActionHouseRedevelopment', 'ActionFarmRedevelopment']);
  const GROW_SPACES = new Set(['ActionWishChildren', 'ActionUrgentWishChildren']);
  const HOUSE = { Wood: '木房', Clay: '磚房', Stone: '石房' };
  const PLAY = new Set(['buyCard', 'buyAndPassCard', 'buyAndDestroyCard']);

  /**
   * logs = g_gamelogs：[{ data: [{ uid, type, args }] }]。回傳依時間排列的事件，每個都有 r（回合，開局前 0）、pid：
   *  card { id, en, type }、renovate { to, space }、grow { space }、room { nb }、stone { nb, src }
   * space = 這位玩家這一手放工人的格；最後放工人的不是他就是 null。src = 給石頭的卡（英文名）
   * 玩家重來一次的回合（clearTurn 的 notifIds）不算。
   */
  const extract = (logs) => {
    const all = (logs || []).flatMap((p) => (p && p.data) || []);
    // 紀錄不是從第 1 回合開始（不是完整的重播）→ 不做
    if (!all.some((d) => d.type === 'startNewTurn' && Number(d.args && d.args.round) === 1)) return [];
    const undone = new Set(all.filter((d) => d.type === 'clearTurn').flatMap((d) => ((d.args && d.args.notifIds) || []).map(String)));
    const out = [];
    let r = 0;
    let last = null; // 最近一次放工人 { pid, space }
    for (const d of all) {
      if (d.uid != null && undone.has(String(d.uid))) continue;
      const a = d.args || {};
      const pid = a.player_id != null ? String(a.player_id) : null;
      const space = last && last.pid === pid ? last.space : null;
      if (d.type === 'startNewTurn') {
        r = Number(a.round) || r;
        last = null;
      } else if (d.type === 'startReturnHome') last = null;
      else if (!pid) continue;
      else if (d.type === 'placeFarmer') last = { pid, space: (a.card && a.card.id) || null };
      else if (PLAY.has(d.type) && a.card && a.card.id) out.push({ t: 'card', r, pid, id: a.card.id, en: a.card.name || null, type: a.card.type || null });
      else if (d.type === 'renovate') {
        const room = (a.rooms || [])[0];
        if (room) out.push({ t: 'renovate', r, pid, to: String(room.type).replace(/^room/, ''), space });
      } else if (d.type === 'growFamily') out.push({ t: 'grow', r, pid, space });
      else if (d.type === 'construct') out.push({ t: 'room', r, pid, nb: Number(a.nb) || (a.rooms || []).length || 1 });
      else if (d.type === 'gainResources' || d.type === 'exchange') {
        const got = d.type === 'exchange' ? a.resources2 : a.resources;
        const nb = (Array.isArray(got) ? got : Object.values(got || {})).filter((x) => x && x.type === 'stone').length;
        if (nb && a.source) out.push({ t: 'stone', r, pid, nb, src: a.source });
      }
    }
    return out;
  };

  /**
   * opts = { order: [pid], myId, tagsFor(id) → [{ kind }], isStone(id) → 能換到石頭, isOnce(id) → 打出當下就用完 }
   * 回傳 { pace: [{ pid, room, clay, stone, family3, family4, family5 }], moments, timeline: [{ r, items }] }
   *  moments：對手靠關鍵卡之後做到的翻修 / 生人 [{ pid, steps: [事件], me: { house, family } }]，me = 我當時的狀況
   */
  const build = (events, { order, myId, tagsFor, isStone, isOnce }) => {
    const st = Object.fromEntries(order.map((pid) => [pid, { house: 'Wood', family: 2, cards: [], stones: [] }]));
    const pace = Object.fromEntries(order.map((pid) => [pid, { pid }]));
    const moments = [];
    const items = [];
    // 一次性的卡只跟打出的那一回合有關；換到的石頭可以留著，另外看 isStone
    const usable = (c, r) => !isOnce(c.id) || c.r === r;
    const first = (pid, k, r) => {
      if (pace[pid][k] == null) pace[pid][k] = r;
    };
    for (const e of events) {
      const s = st[e.pid];
      if (!s) continue;
      const kinds = e.t === 'card' ? tagsFor(e.id).map((t) => t.kind) : [];
      let x = e;
      let steps = null;
      if (e.t === 'card') {
        x = { ...e, kinds };
        s.cards.push(x);
        if (!kinds.length) continue;
      } else if (e.t === 'stone') {
        // 只留對得上「他打出的卡」的；主要發展卡、行動格給的不算
        const card = s.cards.find((c) => c.en === e.src);
        const same = card && s.stones.find((q) => q.id === card.id && q.r === e.r);
        if (same) same.nb += e.nb;
        else if (card) s.stones.push({ ...e, id: card.id });
        continue;
      } else if (e.t === 'room') first(e.pid, 'room', e.r);
      else if (e.t === 'renovate') {
        x = { ...e, viaSpace: RENOVATE_SPACES.has(e.space) };
        first(e.pid, e.to === 'Stone' ? 'stone' : 'clay', e.r);
        const toStone = e.to === 'Stone';
        steps = [...s.cards.filter((c) => (usable(c, e.r) && c.kinds.includes('renovate')) || (toStone && isStone(c.id))), ...(toStone ? s.stones : [])];
        s.house = e.to;
      } else if (e.t === 'grow') {
        s.family++;
        x = { ...e, n: s.family, viaSpace: GROW_SPACES.has(e.space) };
        first(e.pid, `family${s.family}`, e.r);
        steps = s.cards.filter((c) => usable(c, e.r) && c.kinds.includes('growth'));
      }
      items.push(x);
      if (steps && steps.length && e.pid !== myId) {
        const me = st[myId];
        moments.push({ pid: e.pid, steps: [...steps.sort((a, b) => a.r - b.r), x], me: me && { house: me.house, family: me.family } });
      }
    }
    const rounds = [...new Set(items.map((x) => x.r))].sort((a, b) => a - b);
    return { pace: order.map((pid) => pace[pid]), moments, timeline: rounds.map((r) => ({ r, items: items.filter((x) => x.r === r) })) };
  };

  const api = { HOUSE, extract, build };
  globalThis.AgrReview = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
