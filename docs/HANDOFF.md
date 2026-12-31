# 交接文件

給接手這個專案的人（或新的 Claude Code 對話）：讀完這份就能接著開發。使用者看的說明在 [README.md](../README.md)。

## 這是什麼

BGA（Board Game Arena）農家樂的瀏覽器擴充功能（Chrome MV3，另有 Firefox 版）。它在**競技場**輪抽時記下看過、傳出的牌，推論每張牌在哪位對手手上，並畫在對手農場下方。使用者偏好：

- 介面與說明用**繁體中文**，另有簡體版（面板依瀏覽器語言自動切換，README 另有 `README.zh-CN.md`）。
- 卡牌叫法用 BGA 正式名稱：**職業卡、次要發展卡、主要發展卡**（不要用「小發明」）。
- 輪次標籤**以玩家（我）的角度**寫：「我第5輪傳出 4選1」「我第N輪選」「首選」「我沒看過」。
- 只有遊戲中**真正打出的卡**是正常亮度，所有推測的牌（★ / ? / ✎）都調暗。
- 改完功能要**用重播實際驗證**，沒問題才推上 GitHub。

## 檔案

| 檔案 | 說明 |
|---|---|
| `manifest.json` | Chrome 版 |
| `manifest.firefox.json` | Firefox 版（128+，`world: "MAIN"`），`scripts/build-firefox.sh` 組到 `dist/` 並打包 |
| `src/inject.js` | 頁面 MAIN world：讀 `gameui`、攔截通知、傳完整卡牌資料、在農場上畫推測牌 / 輪次標籤 / ✎ 按鈕 |
| `src/assist.js` | 選牌輔助的純計算：行動格名稱 / 別名對應、熱度、卡片統計 API（`agricola-bga.taiwan.im/api/v1/cards`，快取 12 小時）。載入在 content.js 之前，掛在 `globalThis.AgrAssist`；不存在時 content.js 照舊運作（離線測試就是這樣跑的） |
| `src/alerts.js` | 對手提醒：卡片清單與純計算，見下方 |
| `src/content.js` | isolated world：記牌狀態、推論、存檔（`chrome.storage.local`）、浮動面板（shadow DOM）、簡繁轉換 |
| `src/background.js` | 只在 Chrome「載入未封裝項目」時有用：偵測檔案變動，自動重新載入擴充功能並重整 BGA 分頁 |
| `tests/` | 離線測試，見下方 |

兩支腳本用 `window.postMessage`（`source: 'agr-rec'`）溝通：inject → content 送 `snapshot`、`notif`、`cardData`、`guess`；content → inject 送 `ghosts`（農場推測牌、中央區塊、輪次標籤、按鈕文字）和 `requestSnapshot`。

## BGA 內部（實測過）

- 進行中的牌桌（`/tableview?table=N`）遊戲在 `iframe#gameIframe` 裡，`gameui` 在 iframe；重播（`/archive/replay/...`）的 `gameui` 在最上層。所以腳本都設 `all_frames`。
- `gameui.gamedatas.playerCards[]`：id 像 `C75_Firewood`，`type` 是 occupation / minor / major。輪抽中眼前的牌堆在 `players[me].hand`，location 是 `draft`。**`gamedatas` 不會隨輪抽更新**，一定要靠通知。
- 通知格式：
  - `newDraftPile` = `{cards, turn, type: {occupation:1, minor:1}}`
  - `addCardToDraftSelection` / `removeCardFromDraftSelection` = `{cardId, pos}`（沒有 card 物件）
  - `confirmDraftSelection` = `{card, player_id}`
  - `draftWaiting` = `{predecessorId}`（傳牌給我的人，用來判斷方向）
  - `draftProgress` = `{allTurns, total}`
  - `buyAndPassCard`：`args.player_id` 是打出的人、`player_id2` 是收到的人，`card.pId` 不可靠
  - 買**主要發展卡**也會送 `buyCard`，不能當成輪抽來的牌
- 競技場 4 人局：開局一疊 18 張（9 職業卡 + 9 次要發展卡），7 輪，每輪各拿 1 張，最後每疊剩 4 張被棄。傳牌方向整場固定（傳給 `playerorder` 下一位）。新牌堆一定在我確認選牌之後才送到。
- 卡牌畫面：`gameui.tplPlayerCard(card)` 產生 BGA 的卡牌 HTML；`gameui._cardStorage` 是完整卡牌資料的快取，但**重新整理後只剩場上和自己手上的牌**，所以 extension 自己存 `cardData`。放大用 `zoomOnCard(id)`，懸停提示用 `addCustomTooltip(id, html)`。
- 玩家區塊高度是 JS 算的固定值，加了卡要呼叫 `gameui.updatePlayerBoardScale()`，不然會蓋到下一列。
- `#player-boards`、`#player-boards-left-column` 是 `pointer-events: none`，放在裡面的東西要自己設回 `auto`。
- 重播的 `window.g_gamelogs` 有**所有玩家的私人頻道**（`/player/p<id>`），可以當輪抽的正確答案。

## 選牌輔助

- **啟用條件**（inject.js `detectAssistMode`）：一律打 `/table/table/tableinfos.html?id=`（帶 `bgaConfig.requestToken`）。`status` 是 `finished` / `archive`（已結束）→ 啟用（重播）；進行中（`play`）**絕不當重播**，不看網址也不看 `gameui.archive_uuid`（2026-12-31 進行中的競技場曾因此沒停用），改看 `options['201'].value`：`2` 競技場 → 停用；`unranked == 1` 或 `201 == 1`（友好模式）→ 啟用；其他（計分局）→ 停用；失敗 → 停用。**排名賽不要放寬這個條件。**
- 行動格：`gamedatas.cards` 是 `{ visible: [...], help: [...] }`，visible = 已在版圖上的，help = 還沒翻開的回合卡（`location: "turn_N"`），兩個加起來就是全部行動格（4 人局 30 個），由 inject.js `actionSpaces()` 讀出（`tests/inject-test.js` 有測）。DOM 元素 id 相同（`.action-card-holder`）。同名可能有兩個（`ActionLessons`、`ActionLessons4`）。熱度徽章 `z-index` 要大於 BGA `.action-card` 的 10，不然會被蓋住。
- 熱度兩種模式（`assist.js` `computeHeat` 的 `scope`）：`now` 現況只算 `NOW_STATUSES`（對手 `played`、我 `minePlayed`、農場 `state` = 可自然生育；迫切生育是 `stateUrgent`，只進大局）；`all` 大局全算。content.js 兩種都算，版圖徽章用面板選的 `heatMode`（localStorage `agr-rec-heat`，預設 now）。
- 卡片效果文字（英文 `desc`）用 `__Farmland__` 標行動格或動作；動作類的對應在 `assist.js` 的 `ALIASES`。
- 農場狀態從畫面讀（`gamedatas.meeples` 不會隨遊戲更新）：還沒出生的家人在 `#reserve_<pid>_farmer`，家人數 = 5 − 數量 − 臨時工人（工作許可 D22：從備用區先停在 `#turn_N`，用完才回備用區；放到行動格後和家人分不出來，`data-x` 為空也可能是後來出生的家人，所以 `trackTempWorkers` 看過他停在 `#turn_N` 就記住。限制：他上場的那回合才重新整理頁面，會暫時多算一位）；房間是 `#board-<pid>` 裡的 `meeple-roomWood/Clay/Stone`。inject.js 每 2 秒讀一次，有變才送 `boardState`。生育條件在 `assist.js` 的 `stateDemands`。
- 輪抽牌包的卡在 `#draft-container`，元素 id 就是卡片 id。
- 組合（`assist.js` `comboPair` / `comboFor`，content.js `computeCombos`）：牌包 `state.currentPile` 的每張卡對我的 `state.mine` + 我打出的牌。**以 taiwan.im 的搭配評分為準**（API 卡片的 `combo`：文字規則找候選 + 多 agent 評分，`r` 3 引擎級 / 2 強搭配 / 1 小幫助，評 0 的已拿掉；沒評過的 `r: null`，分數用規則 `sc` 壓到 0.4–1.9）。A、B 任一張的 `combo` 列表有對方就用；兩張都有 `combo` 欄位但沒列 → 0。只有舊快取（沒有 `combo` 欄位）時才退回舊規則：共用行動格 0.6、產→用 0.5、路線 0.4。總分 = 最好配對 + 其他 × 0.25，`COMBO_MIN` 0.5 才顯示，≥ 2 用深色徽章。
- 對手要（`assist.js` `comboAgainst`，content.js `computeOppCombos`）：牌包每張卡對每位對手的 已打出（w 1）/ 確定、猜測（w 0.7）的牌，取 `comboPair × w` 最好的一組，≥ `OPP_COMBO_MIN` 1.4 才標（等於只標強搭配以上；「可能」不算）。statSpec 多 `opp: { text, color }`，inject.js 畫紅色 `.agr-stat-opp`。
- 我的組合（`assist.js` `combosWithin`，content.js `myCombosHtml`）：`myComboIds()` 兩兩配對，≥ 1 的前 8 組，整局都顯示。
- 牌包內的組合（`assist.js` `pilePairs`，content.js `pilePairsHtml`）：`state.currentPile` 兩兩配對，≥ 2 才列。類型不同（或該類配額 ≥ 2）→ both；同類型時 take = vPct 高的，牌包在 `currentTurn + 人數` 輪回來（要 ≤ `draftTotal`），回來時該類剩 `同類張數 − 人數 × 配額`；有剩而且 leave 前面更好的同類牌 ≥ `(人數 − 1) × 配額` → wheel，否則 unlikely；不會回來或沒剩 → once。
- 潛力：API 卡片的 `boost = { max, strong }`（搭檔的最高評分、評分 ≥ 2 的數量），`max ≥ 3` 或 `strong ≥ 3` 才在表上顯示。快取 key `agr-assist-cards-v4`（多存 `boost`、`type`）。
- 卡名：很多 BGA 通知的卡片物件沒有 `name`，inject.js `slimCard` 留 null，content.js `remember` 也不讓「名字 = id」蓋掉之前的名字；`cardName` 依序用 BGA 名字 → API `zh` → id。
- 同格疊加、犁田鏈：以前插件自己補下限（`selfTriggers` / `spaceStacks` / `chainPair`），2026-12-01 移到 taiwan.im 後端公式（`agricola-crawler-v2` `src/analysis/chainValue.ts`：A 每次觸發的價值 × B 讓持有者多去那格／多犁的田，從 log 算），插件拿掉這些規則，`comboPair` 只用 API 評分（沒評過的才用舊的文字規則）。快取 key `agr-assist-cards-v7`。
- 打法提示（`assist.js` `playHint` / `spaceUsable` / `loadPlayStats`，content.js `playSpec`）：taiwan.im `/api/v1/play`（crawler `pnpm analyze:play`，扣掉玩家實力的「多拿幾分」）。`first[回合][格]` 是這回合第一個工人放這格 vs 同出手順位、同樣有沒有相關卡的其他人（分層差，往 0 收縮）；有 `noCard` / `withCard`、累積格 `amount: { cut, low, high }`。`playHint(play, id, round, { rel, amount })`：rel = 我已打出的卡有沒有提到這格（用大局熱度的 `minePlayed` 判斷），amount = 這格現在累積幾個；回傳的 `n` 是所用那一組的人數，`allN` / `share` / `raw` 是全部人的（API 的子組只有 `n`、`diff`、`lo`、`hi`），提示文字（content.js `playCountLine`）分開標示；只有對方那組有資料時不算顯著。95% 區間不含 0 才在行動格右上角畫 `.agr-play`（`p-good` / `p-bad`）；我這回合已放過工人（`placed` > 0）`playSpec` 就回傳空的、全部不標，下一回合歸零再出現；不是工作階段（`round.work === false`）也全部不標，否則回家／收成時工人已歸零、回合數還沒加，會標到上一回合的數字（都不影響節奏檢查）；`spaceUsable` 擋掉用不到的格和已經有工人的格（`taken`；被拿走後累積量變 0，會錯套「堆得少」的數字）。窄格（< 90px）加 `p-narrow`，徽章掛在下緣，避免壓到熱度和格名。快取 key `agr-assist-play-v2`，跟卡片一樣看 `/meta` 的 `dataVersion`。
- 節奏檢查（`assist.js` `milestonesDone` / `paceCheck`，content.js `paceHtml`）：`behind[時機].rounds[r]` = 到第 r 回合結束還沒做到的人（`late` 佔比）vs 已做到；我還沒做到、`late ≤ 0.6` 且 `hi < 0` 才列。
- 回合與農場（inject.js，重播實測過）：`readRound` = 已翻開的回合卡數（`.turn-action-container` 裡有 `.action-card-holder`），輪抽時 0；`acc` = 各格 `.resource-holder[data-n]`，`taken` = 已有工人的格，`work` = 是不是工作階段（BGA 階段列 `#game-flow-panel .gf-ph` 亮（`.on`）的是第 2 格；沒收成的回合只有 3 格；讀不到 = null，徽章照標；gamestate 名稱在工作和收成會重複，不能用），有變才送 `round`（`{ round, acc, taken, work }`）。`readBoardState` 每位玩家：`family`、`rooms`、`roomType`（Wood/Clay/Stone）、`fields`（`.meeple-field`）、`fences`（`.meeple-fence`）、`sown`（板上有 `.meeple-grain/.meeple-vegetable`）、`placed`（`.farmer-holder .meeple-farmer[data-color=玩家顏色]:not(.child)`）。
- 重播一律從空狀態開始（storage key 加 `:replay`，不讀也不覆蓋實戰紀錄），所以重播第 1 輪不會有組合。
- 訊息：inject → content `assistMode`；content → inject `assist`（`{enabled, heat: {actionId: {text, level, tip, mine}}, stats: {cardId: {text, level, tip}}}`）。

## 賽後檢討

- `src/review-log.js`（MAIN，`AgrReviewLog`）：inject.js 用 `extract(g_gamelogs)` 濃縮成事件、送 `review`。`src/review.js`（isolated，`AgrReview`）：content.js `reviewHtml` 用 `build` 算節奏對照、關鍵時刻、時間軸。
- 兩道關卡：inject.js 只在 `detectAssistMode` 回 `replay`（BGA 說已結束）才送；content.js 也要 `assistMode.reason === 'replay'` 才畫。紀錄不是從第 1 回合開始就不做。
- 紀錄格式（2026-12-31 實測）：`startNewTurn` `{round}`；`placeFarmer` `{card, player_id}`；`renovate` `{rooms: [{type: 'roomClay'}]}`；`growFamily` `{meeple}`；`construct` `{nb, rooms}`；`gainResources` `{resources, source}`、`exchange` `{resources, resources2, source}`，`source` 是**英文卡名**（所以事件留 `en` 來對）；重來的回合是 `clearTurn` `{notifIds}`，對應每筆的 `uid`。
- **同一個檔不要同時列在 MAIN 和 isolated 兩組 content_scripts**：Chrome 同一頁只注入一次，後面那組會少載（2026-12-31 賽後檢討因此沒出現，jsdom 測不到）。`tests/review-test.js` 會檢查 manifest。
- `tests/fixtures/review-arena.json` 是一場真實競技場的事件（玩家改成代號）。

## 對手提醒

- `src/alerts.js`（`globalThis.AgrAlerts`，不存在時 content.js 照舊）：人工整理的卡片清單 `CARDS` + 純計算；放工人的卡分三種（使用者定義）：`cut` 插隊 = 馬上再放一個或一個工人連用兩格；`shared` 不怕佔 = 格子有人也能用，**不算插隊**；`extra` 多工人 = 多放一次但不是馬上連放。`stone: true` 的換資源卡標「換石頭」；啟用條件用 content.js 的 `assistOn()`。新牌組要手動補清單，並更新 `tests/fixtures/alert-cards.json`（網站 `/cards` 的節錄，測試用來核對 id 與效果文字）。
- 欄位：`once` 打出就用完、`pending` 打出後才發生（只跳提示不列）、`until` 最後有用的回合、`house` / `rooms` 限制。石房不列翻修、5 個家人不列生人、打出木棚屋 / 壁爐架後不列翻修。
- 跳提示的基準在 `createTracker`：第一次看到的不跳；卡片與空房間分開建基準（boardState 比快照晚到）；清除紀錄、換牌桌會重設；800ms 內的合併成一則。
- 限制：提供住房的卡（木棚屋、雙層床…）只列卡，不會算進「空房間」。傳給下家的次要發展卡只算在第一個打出的人身上。
- `background.js` 會在 `src/` 變動（包括切分支）時重整 BGA 分頁：使用者正在對局時不要改檔或切分支。

## 推論規則

- **候選範圍**：我在第 t 輪傳出的牌，第 k 位下家在第 t+k 輪才會看到。候選是下家 1…k，k = min(玩家數 − 1, 總輪數 − t)。牌堆傳回來時少了的牌一定被拿走了（returned）；沒傳回來的也可能被棄。
- **排除推論**：每人每輪每種牌只拿 1 張（quota 為 1 時）。同一疊牌裡，某人打出了一張同類型的牌，他就不可能持有其他張。猜測（✎）也會用同樣規則排除，但結果標成「依你的猜測」。
- **★ 確定** = 牌堆傳回來過，且候選只剩一人。未傳回的牌堆每種最後都有牌被棄，所以只能到「只剩某人，或已被棄」。
- **K選1**：同一位玩家、同一輪、同一種牌的候選張數。
- **打出的牌的輪次**：看過的牌可以精確算出；沒看過的牌，第 k 位下家只可能是第 1…k 輪選的。所以**下家**（k=1）打出我沒看過的牌一定是首選。注意不是上家：上家每輪都比我先挑每一疊牌。
- 一張牌只記**第一個打出的人**（輪抽拿到它的人），會傳給下家的次要發展卡被收到的人再打出時不覆蓋。

## 測試

```sh
npm test            # 重播回放（含猜對 / 猜錯 / 傳下家卡的情境）＋ 隨機模擬 ＋ 選牌輔助
npm run test:panel  # 需要先 npm install（jsdom）：在真 DOM 裡跑面板與簡繁切換
```

- `tests/replay-test.js`：用 `tests/fixtures/replay-933562596.json`（一場真實 4 人競技場，含全部玩家選牌），只把「我」收得到的通知餵給 content.js，再用全部玩家的選牌比對面板上每一個判斷、輪次、K選1、打出卡的標籤。環境變數：`GUESS=A5m:2`（猜 A5 是 order[2] 的）、`WRONG=1`（猜錯時只檢查真實推論）、`TRAVEL=E25m:1`（模擬傳下家卡被收到的人再打出）。
- `tests/sim.js`：隨機產生 2 / 3 / 4 人輪抽（正反方向）與出牌，檢查所有判斷。
- `tests/play-spec-test.js`：在 jsdom 裡載入 assist.js + content.js（假的 API 資料），檢查打法徽章的提示文字、放過工人後收起來、下一回合再出現。
- 新增測試牌局：開一場標準局的重播（選你自己的視角、停在第 1 步），在 DevTools 主控台貼上 `tests/dump-replay-snippet.js`，存成 `tests/fixtures/*.json`。

## 開發與驗證的眉角

- Chrome 載入未封裝後，改檔案會自動重新載入並重整 BGA 分頁（`background.js`），不用手動。
- 在真實重播上驗證：
  - 重播分頁在背景時 Chrome 會節流計時器，一步步點「下一步」會非常慢。用 `gameui.onArchiveToEnd({preventDefault(){}})` 跳到結束，或 `gameui.archiveGoToMove(n, true)` 跳到第 n 步（瞬間模式，不受節流影響）。輪抽在這場是第 32 步結束。
  - 同一場重播重複播放時，會沿用之前的存檔（依「牌桌 + 玩家」存）。想看乾淨狀態可以換別的玩家視角（網址的 `player=`）。
  - 重播停在輪抽時，畫面上的手牌和輪抽區也有同 id 的卡片元素，測試時小心 `getElementById` 拿錯。
  - 一定要用**真的滑鼠**測點擊。程式觸發的 `.click()` 會繞過 `pointer-events` 和巢狀 `zoom` 造成的點擊錯位（中央區塊曾經因此點不到）。
- Claude 的瀏覽器工具：`javascript_tool` 的輸出大約 1000 字元就截斷，含 `=` `&` `?` 的字串會被擋，大資料要分段（≤ 900 字元）並加校驗值。

## 還沒驗證 / 待辦

- 實戰中卡片滑入動畫後，打出卡的輪次標籤是否及時出現（程式每 2 秒補貼一次）。
- 「猜錯時跳出提示」只在離線測試確認過訊息，沒在真實頁面看過提示框。
- Firefox 版還沒實際在 Firefox 跑過；手機（Firefox for Android）版面一定需要調整。
- `livingHand*` 這類輪抽方式沒有支援。
