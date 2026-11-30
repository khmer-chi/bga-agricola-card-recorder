# CLAUDE.md

專案說明、檔案分工、推論規則都在 `docs/HANDOFF.md`，開始前先讀。

## Git 流程

- 新功能開分支做（例如 `feat/...`），做完、`npm test` 全過、commit 好之後：
  1. **直接合併進 `main`**（能 fast-forward 就 fast-forward），不開 PR，也不用先問。
  2. 在 `main` 上再跑一次 `npm test`。
  3. **直接 `git push origin main`**，不用先問。
  4. **推上去後把合併完的分支刪掉**（`git branch -d <分支>`，本機；有推到 origin 的也一併刪），不用先問。只用 `-d`，git 拒絕（沒合併完）就停下來回報，不要 `-D`。
- 不要 force push，不要改寫已經推上去的歷史。
- `package-lock.json` 沒有進版控，不要 commit 它。

## 測試

- `npm test` 跑全部（replay、sim、assist、inject、replay-state）。改到 `src/` 都要跑。
- 實際畫面：Chrome 以「載入未封裝項目」裝這個資料夾，改檔案後 `src/background.js` 會自動重新載入擴充功能並重整 BGA 牌桌分頁，不用手動。
