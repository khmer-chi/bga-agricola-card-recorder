// 對手提醒（isolated world，載入在 content.js 之前）：對手能做到「看版圖想不到」的事。
//  - 清單是人工讀過每張卡的效果整理的，不靠文字規則猜；網站出新牌組時要手動補
//  - 只放清單與純計算；提醒列、跳提示、輪抽標籤由 content.js 接線，啟用條件跟選牌輔助相同
(() => {
  const KINDS = { renovate: '翻修', growth: '生人', cut: '插隊', shared: '不怕佔', extra: '多工人', convert: '換資源', room: '空房間' };
  const MAX_FAMILY = 5;

  // 每張卡：種類 → 說明。其他欄位：
  //  once    打出當下就用完：在手上時要提醒，打出後不再列
  //  pending 跟 once 一起用：打出當下還沒發生（之後某回合才發生）→ 打出時跳一次提示
  //  until   最後一個有用的回合，過了就不列
  //  stone   能換到 / 買到石頭（標「換石頭」：可以突然湊齊翻修材料）
  //  house   只有這種房子能用（Wood / Clay）；rooms 只有剛好幾間房能用。不符合就不列
  const CARDS = {
    // ---- 翻修：不用去翻修格，或木房能直接翻成石房 ----
    D13_Trowel: { renovate: '隨時可翻修成石房，木屋也能直接翻，不用放工人' },
    E13_StoneHouseReconstruction: { renovate: '隨時可把磚房翻修成石房，不用放工人' },
    E87_MasterRenovator: { renovate: '第 7、9 回合工作階段結束時可翻修，不用放工人', until: 9 },
    D23_PioneeringSpirit: { renovate: '第 3–5 回合這張卡是他專用的翻修格', until: 5 },
    B128_Plumber: { renovate: '用「主要發展」（發展技術）格之後可以接著翻修' },
    B87_Cottager: { renovate: '用「臨時工」格時可以翻修（或蓋 1 間房）' },
    A87_Conservator: { renovate: '去翻修時，木房可以直接翻成石房', house: 'Wood' },
    C13_WoodSlideHammer: { renovate: '有 5 間木房時，第一次翻修可直接翻成石房，少付 2 石頭', house: 'Wood' },
    A13_RenovationCompany: { renovate: '打出時可以免建材翻修', once: true },
    B1_UpscaleLifestyle: { renovate: '打出時拿 5 黏土並可翻修', once: true },
    B88_EstablishedPerson: { renovate: '剛好 2 間房時，打出就免建材翻修', once: true, rooms: 2 },
    D2_DwellingPlan: { renovate: '打出時可以翻修', once: true },
    E2_RenovationMaterials: { renovate: '打出時免費翻修成磚房', once: true, house: 'Wood' },
    E94_Prophet: { renovate: '打出時可以翻修', once: true },

    // ---- 生人：不用去生育格，或房間不夠也能生 ----
    A21_FamilyFriendHome: { growth: '房間比家人多時，再蓋房就能順便生人' },
    A93_BedMaker: { growth: '蓋房時可付 1 木材 1 小麥順便生人' },
    B92_LittleStickKnitter: { growth: '第 5 回合起，用「羊市場」格時可以順便生人（要有空房間）' },
    C21_HeartofStone: { growth: '礦場翻開時直接生人，不用放工人（要有空房間）', until: 11 },
    C92_AutumnMother: { growth: '每次收成前可付 3 食物生人（要有空房間）' },
    D10_StorksNest: { growth: '每回合回家時可付 1 食物生人（要有空房間）' },
    C24_BedintheGrainField: { growth: '下次收成開始時生人（要有空房間）', once: true, pending: true },
    B127_Seducer: { growth: '第 5 回合起打出時，付石頭、小麥、蔬菜、羊各 1 就能生人，不用空房間', once: true },
    C127_Lover: { growth: '打出時付食物（剩幾回合付幾個）就能生人，不用空房間', once: true },
    E151_DeliveryNurse: { growth: '三種動物都有時，沒空房間也能用生育格（整場一次）' },
    E92_FieldDoctor: { growth: '2 間房被 4 塊田圍住時，沒空房間也能用生育格（整場一次）' },
    A10_WoodenShed: { growth: '這張卡多住 1 人，不用蓋房就有空位' },
    A85_Homekeeper: { growth: '磚房或石房其中一間可多住 1 人（要貼著田和牧場）' },
    B85_FarmHand: { growth: '2×2 的田中間蓋馬廄，可多住 1 人' },
    C10_BunkBeds: { growth: '有 4 間房就能住 5 人' },
    C85_DenBuilder: { growth: '住磚房或石房時，付 1 小麥 2 食物就多住 1 人' },
    D85_Reader: { growth: '打出 7 張職業卡後多住 1 人' },
    E85_MasterTanner: { growth: '卡上的食物等於房間數時多住 1 人' },

    // ---- 放工人，分三種（2026-12-31 使用者定義）----
    //  cut 插隊：馬上再放一個工人，或一個工人連用兩格，別人來不及搶
    //  shared 不怕佔：格子有人也能用。這不算插隊
    //  extra 多工人：那回合多一個工人或多放一次，但不是馬上連放
    A26_SleepingCorner: { shared: '生育格有別人也能用', growth: '自然生育被佔了也擋不住他' },
    E21_SheepRug: { shared: '生育格有別人也能用', growth: '自然生育被佔了也擋不住他' },
    C129_SecondSpouse: { shared: '迫切生育格有別人也能用（對方是那回合的第一個工人時）', growth: '迫切生育被佔了也擋不住他' },
    A28_ForestSchool: { shared: '技能培訓格有人也能用' },
    B129_Seatmate: { shared: '第 13 回合的那一格，被他左右兩家佔了也能用' },
    E129_Imitator: { shared: '有工人在「臨時工」時，第 1–9 回合的非累積格有人也能用' },
    E150_RockBeater: { shared: '同時給石頭和其他建材的格，有別人也能用' },
    A25_Bassinet: { shared: '每回合第一個被用的非累積格，只有 1 人時他也能放' },
    D151_SpinDoctor: { cut: '用「賣藝」格後馬上再放一個工人，有人的格也能放', shared: '多放的那個工人可以放到有人的格' },
    A94_LazySowman: { cut: '放棄播種就能馬上再放一個工人，有人的格也能放', shared: '多放的那個工人可以放到有人的格' },
    D24_BrotherlyLove: { cut: '剛好 4 個家人時，第 3、4 個工人連放，可放同一格' },
    A129_Swagman: { cut: '「擴建農場」和「小麥種子」用了一格就能接著用另一格，有人也可以', shared: '接著用的那一格有人也能用' },
    B24_Lasso: { cut: '有用到羊、豬、牛市場時，可連放兩個工人' },
    B94_StockProtector: { cut: '用「建造柵欄」格後馬上再放一個工人' },
    C93_InnerDistrictsDirector: { cut: '用「森林」或「黏土坑」格後可馬上再放一個工人' },
    C130_OutskirtsDirector: { cut: '用「樹林」或「泥坑」格後可馬上再放一個工人' },
    C42_RavenousHunger: { cut: '用「蔬菜種子」格後可馬上再放一個工人到累積格' },
    D103_CanalBoatman: { cut: '用「釣魚」或「蘆葦灘」格後可付 1 食物，馬上再放一個工人到這張卡' },
    C22_BasketChair: { cut: '打出時把第一個工人移到卡上，馬上再放一個', once: true },
    D93_SheepInspector: { extra: '每回合一次，付 1 羊 2 食物叫回一個工人，等於多放一次' },
    D94_HenpeckedHusband: { extra: '第 2 個工人蓋房時叫回第 1 個，等於多放一次' },
    D150_GodlySpouse: { extra: '第 2 個工人生人時叫回第 1 個，等於多放一次' },
    E93_Motivator: { extra: '農場沒有空格時，每回合多一個工人' },
    A92_AdoptiveParents: { extra: '付 1 食物，剛出生的家人當回合就能放' },
    A22_Telegram: { extra: '之後某一回合多一個工人', once: true, pending: true },
    D22_WorkPermit: { extra: '之後某一回合多一個工人', once: true, pending: true },
    E125_DelayedWayfarer: { extra: '打出的那回合，大家放完後他還能多放一個工人', once: true, pending: true },
    E10_StrawHat: { extra: '第 3、6 回合結束時，「犁田」上的工人可移到空格再用一次', until: 6 },
    B130_FullPeasant: { cut: '「糧食生產」和「建造柵欄」都空著時，付 1 食物一個工人用兩格' },
    B150_LargeScaleFarmer: { cut: '「擴建農場」和「主要發展」都空著時，付 1 食物一個工人用兩格' },
    B152_JuniorArtist: { cut: '用「臨時工」後付 1 食物，同一個工人接著用空的賣藝格或技能培訓格' },
    C23_JobContract: { cut: '「臨時工」和旁邊的技能培訓格都空著時，一個工人用兩格' },

    // ---- 換資源：平常隨時（或每回合開始）能換；能換到石頭的連收成、放工人時才能換的也列 ----
    A102_Grocer: { convert: '隨時付 1 食物買卡上最上面的資源' },
    B104_SheepWalker: { convert: '隨時 1 羊換 1 豬、1 蔬菜或 1 石頭', stone: true },
    B32_Kettle: { convert: '隨時把小麥換成食物' },
    B69_PottersMarket: { convert: '隨時 3 黏土 2 食物換接下來兩回合各 1 蔬菜' },
    B80_HardPorcelain: { convert: '隨時 2／3／4 黏土換 1／2／3 石頭', stone: true },
    B83_MuddyPuddles: { convert: '隨時付 1 黏土拿卡上最上面的動物或食物' },
    C50_StableYard: { convert: '隨時 1 羊 1 豬換 1 牛' },
    C57_Crudite: { convert: '隨時把田裡疊著的蔬菜換 4 食物' },
    C139_BasketmakersWife: { convert: '隨時 1 蘆葦換 2 食物' },
    D114_SeedTrader: { convert: '隨時買卡上的小麥（2 食物）或蔬菜（3 食物）' },
    D122_ClayCarrier: { convert: '每回合一次，隨時 2 食物買 2 黏土' },
    D124_Emissary: { convert: '隨時用不同種類的資源各換 1 石頭', stone: true },
    D162_ClayFirer: { convert: '隨時 2 黏土換 1 石頭、3 黏土換 2 石頭', stone: true },
    A76_Cob: { convert: '每回合開始時 1 小麥換 2 黏土 1 食物（要有黏土）' },
    C103_GreenGrocer: { convert: '每回合開始時可換一次：動物、蔬菜、食物、小麥' },
    E102_Acquirer: { convert: '每回合開始時付食物（等於家人數）買任一種資源', stone: true },
    C143_StoneBuyer: { convert: '打出時 1 食物買 2 石頭，之後每回合可 2 食物買 1 石頭', stone: true },
    C124_StoneImporter: { convert: '每次收成可付 1–4 食物買 2 石頭', stone: true },
    C82_HardwareStore: { convert: '用「臨時工」後可付 2 食物買木材、黏土、蘆葦、石頭各 1', stone: true },
    C126_Excavator: { convert: '用「臨時工」後可 1 食物買 1 石頭', stone: true },
    D125_ForestTrader: { convert: '用木材或黏土累積格時可買 1 個建材（石頭 2 食物）', stone: true },
    C80_RockyTerrain: { convert: '每次犁田可 1 食物買 1 石頭', stone: true },
    B82_ValueAssets: { convert: '每次收成後可買 1 個建材（石頭 2 食物）', stone: true },
    E142_Smuggler: { convert: '收成時可用 1 小麥換 1 石頭、1 木材換 1 小麥', stone: true },
    B123_RoofBallaster: { convert: '打出時付 1 食物，每間房拿 1 石頭', once: true, stone: true },
    D6_PetrifiedWood: { convert: '打出時最多 3 木材換 3 石頭', once: true, stone: true },
    E106_EmergencySeller: { convert: '打出時把建材換成食物', once: true },
  };

  // 打出後就不能再翻修的卡
  const NO_RENOVATE = new Set(['A10_WoodenShed', 'B33_Mantlepiece']);
  const CARD_KINDS = ['renovate', 'growth', 'cut', 'shared', 'extra', 'convert'];

  /** 顯示用的標籤：能換到石頭的「換資源」標成「換石頭」 */
  const labelOf = (a, id = a.cardId) => (a.kind === 'convert' && CARDS[id] && CARDS[id].stone ? '換石頭' : KINDS[a.kind]);

  /** 這張卡的種類與說明：[{ kind, note }]；不在清單裡 → [] */
  const tagsFor = (id) => {
    const c = Object.prototype.hasOwnProperty.call(CARDS, id) ? CARDS[id] : null;
    return c ? CARD_KINDS.filter((k) => c[k]).map((kind) => ({ kind, note: c[kind] })) : [];
  };

  const hasRoom = (s) => !!s && s.family != null && s.rooms != null && s.family < MAX_FAMILY && s.rooms > s.family;

  // 這個種類對這位對手現在還有沒有用（農場狀態讀不到就當有用）
  const applies = (card, kind, s, round, noRenovate) => {
    if (card.until && round > card.until) return false;
    if (kind === 'renovate') {
      if (noRenovate || (s && s.roomType === 'Stone')) return false;
      if (s && s.roomType && card.house && s.roomType !== card.house) return false;
      if (s && s.rooms && card.rooms && s.rooms !== card.rooms) return false;
    }
    if (kind === 'growth' && s && s.family >= MAX_FAMILY) return false;
    return true;
  };

  /**
   * 所有對手的提醒。
   * played: { cardId: pid }；certain / guessed: { pid: [cardId] }；board: { pid: { family, rooms, roomType } }
   * 回傳 [{ key, pid, kind, note?, cardId?, status: played|certain|guessed|state, listed, family?, rooms? }]
   * listed = false：打出後才發生的一次性卡，只在打出時跳提示，不列在提醒列。
   */
  const opponentAlerts = ({ order, myId, played = {}, certain = {}, guessed = {}, board = {}, round = 0 }) => {
    const out = [];
    for (const pid of order) {
      if (pid === myId) continue;
      const s = board[pid];
      if (hasRoom(s)) out.push({ key: `${pid}:room`, pid, kind: 'room', status: 'state', listed: true, family: s.family, rooms: s.rooms });
      const playedIds = Object.keys(played).filter((id) => played[id] === pid);
      const noRenovate = playedIds.some((id) => NO_RENOVATE.has(id));
      const add = (id, status) => {
        for (const { kind, note } of tagsFor(id)) {
          const card = CARDS[id];
          const used = status === 'played' && card.once;
          if ((used && !card.pending) || !applies(card, kind, s, round, noRenovate)) continue;
          out.push({ key: `${pid}:${id}:${kind}`, pid, kind, note, cardId: id, status, listed: !used });
        }
      };
      playedIds.forEach((id) => add(id, 'played'));
      (certain[pid] || []).forEach((id) => add(id, 'certain'));
      (guessed[pid] || []).forEach((id) => add(id, 'guessed'));
    }
    return out;
  };

  /**
   * 哪些是「剛發生」的（要跳提示）。第一次看到的只當基準；卡片和空房間分開建基準，
   * 因為農場狀態比快照晚到（boardReady = 收到過 boardState）。
   * 空房間補滿後會忘掉，下次再多出來會再提醒；打出的卡只提醒一次。
   */
  const createTracker = () => {
    let cards = null;
    let rooms = null;
    return {
      reset() {
        cards = null;
        rooms = null;
      },
      update(alerts, boardReady) {
        const fresh = [];
        const played = alerts.filter((a) => a.status === 'played');
        if (cards) fresh.push(...played.filter((a) => !cards.has(a.key)));
        cards = new Set([...(cards || []), ...played.map((a) => a.key)]);
        if (boardReady) {
          const now = alerts.filter((a) => a.kind === 'room');
          if (rooms) fresh.push(...now.filter((a) => !rooms.has(a.key)));
          rooms = new Set(now.map((a) => a.key));
        }
        return fresh;
      },
    };
  };

  const api = { KINDS, CARDS, NO_RENOVATE, labelOf, tagsFor, opponentAlerts, createTracker };
  globalThis.AgrAlerts = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
