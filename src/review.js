// 賽後檢討（isolated world，載入在 content.js 之前）：把 review-log.js 送來的事件算成節奏對照、關鍵時刻、時間軸。
// 只用在已結束的牌桌（重播）。
// 只寫紀錄裡看得到的先後，不推測因果。
(() => {
  const RENOVATE_SPACES = new Set(['ActionHouseRedevelopment', 'ActionFarmRedevelopment']);
  const GROW_SPACES = new Set(['ActionWishChildren', 'ActionUrgentWishChildren']);
  const HOUSE = { Wood: '木房', Clay: '磚房', Stone: '石房' };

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

  const api = { HOUSE, build };
  globalThis.AgrReview = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
