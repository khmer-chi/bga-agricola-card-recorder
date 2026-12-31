// 賽後檢討的頁面端（MAIN world，載入在 inject.js 之前）：把重播的 g_gamelogs 濃縮成事件，由 inject.js 送給 content.js。
// 跟 review.js 分成兩個檔：同一個檔同時列在 MAIN 和 isolated 兩組 content_scripts 時，Chrome 只會注入一次。
(() => {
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

  const api = { extract };
  globalThis.AgrReviewLog = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
