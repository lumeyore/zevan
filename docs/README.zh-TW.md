<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**面向 AI 用戶端的本機能力中樞**

<p>
  <a href="https://github.com/lumeyore/zevan/releases"><img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#用戶端與平台"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#運作原理"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · **繁體中文** · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · [Español](./README.es.md)

Zevan 是一款桌面應用程式，集中管理 Claude Code、Cursor、Codex 等用戶端使用的 MCP 服務與技能。服務只需設定一次，技能只保存一份，都可以依專案分配。本機處理程序與 Docker 容器用到時啟動，閒置後回收。

<p><img src="./images/overview-light.png" alt="Zevan 總覽頁，顯示用戶端、閘道與 MCP 服務之間的即時路由" width="880" /></p>

</div>

## 為什麼需要它

| 現在 | 用 Zevan |
| --- | --- |
| 每個用戶端各有一份 MCP 設定，路徑和格式都不同，改一個服務要改好幾處 | 設定只寫一份，用戶端都連同一個入口 |
| 同一個技能複製在幾個目錄裡，改了一份，其餘還是舊版 | 技能庫裡維護一份，用軟連結裝到各用戶端，改一處即同步 |
| 專案 A 的資料庫工具，也會出現在專案 B 的工作階段裡 | 服務關聯到專案，由 AI 掛載目前專案的工具 |
| 本機服務和容器沒人呼叫也佔著記憶體 | 交給 Zevan 啟停，用到時啟動，閒置後回收 |

## 快速開始

1. 從 [GitHub Releases](https://github.com/lumeyore/zevan/releases) 下載安裝檔並啟動。閘道預設監聽 `http://127.0.0.1:18765/gateway`。
2. 掃描本機已有的 MCP 設定與技能，選擇要匯入的項目。
3. 開啟「用戶端接入」，為用戶端產生入口權杖，點擊「一鍵接入」。寫入前可預覽 Diff，原設定會備份到 `~/.zevan/backups/client-configs/`。

> [!NOTE]
> 單獨匯入本機技能時，原目錄會替換為指向技能庫的軟連結。批次匯入時，此選項預設不勾選。

也可以手動設定。多數用戶端使用下方格式，各用戶端的準確片段可在「用戶端接入 → 檢視設定片段」複製：

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": { "Authorization": "Bearer <你的入口權杖>" }
    }
  }
}
```

### 命令列

安裝檔隨附 `zevan` 指令，可在「設定 → 命令列與 AI」加入 `PATH`。它連線至執行中的 Zevan，加上 `--json` 可輸出 JSON，方便指令碼與 AI 呼叫。

```bash
# 登記專案，再新增一個僅供該專案使用的服務；--test 會先測試連線，失敗則不新增
zevan project add my-app --root /path/to/my-app
zevan mcp add context7 --url https://mcp.context7.com/mcp --scope project:my-app --test

# 改為所有專案可用，接著檢視服務清單
zevan mcp scope context7 global
zevan mcp list
```

完整指令請執行 `zevan guide`。若想讓 AI 直接管理服務與技能，可為用戶端安裝內建的 `zevan-cli` 技能。

## 運作原理

用戶端只連線到 Zevan，由 Zevan 將呼叫轉發給對應的 MCP 服務。服務可設為全域，也可關聯至一個或多個專案；兩者皆未勾選的歸為「未關聯」，不會暴露給任何用戶端。

**專案路由**。AI 能看到哪些工具，取決於用戶端連線的入口：

| 入口 | 可用的工具 | 適用情境 |
| --- | --- | --- |
| `/gateway` | 初始僅包含全域服務。AI 依工作目錄呼叫 `zevan__use_project` 後，加入該專案的服務 | 日常使用，一份設定涵蓋所有專案 |
| `/gateway?project=<id>` | 僅包含該專案的服務，不含全域服務 | 需要嚴格隔離的專案 |

預設入口能減少無關工具干擾，但不是存取控制邊界：AI 可掛載任何已登記的專案。

**處理程序啟停**。`stdio` 服務在用到時啟動，閒置後回收整個處理程序樹。本機 HTTP/SSE 服務可交由 Zevan 託管執行，支援本機程式、Python、Node.js、Docker 映像檔、現有容器與 Docker Compose，同樣按需喚醒、閒置休眠。閒置時間預設為 10 分鐘。

**按需載入**。服務的工具過多時，可開啟此選項：超過 8 個工具的服務會摺疊成一個代理工具，AI 需要時再展開查詢，常用工具可置頂保持展開。此選項預設關閉。

## 主要功能

### MCP 服務管理

單一工具可獨立啟停、重新命名與修改描述，也可限定哪些用戶端能看見特定服務。支援在介面中直接試執行工具，發生錯誤時可檢視該服務的 `stderr`。

<p align="center"><img src="./images/services-tools.png" alt="MCP 服務清單，依全域、專案與未關聯分組，顯示工具數、上下文估算與記憶體佔用" width="860" /></p>

### 技能庫

掃描各用戶端的技能目錄，找出同名技能，並區分為同一個目錄、內容相同或內容不同。內容不同時可先比對差異，再選擇版本匯入。

技能可安裝到通用目錄 `~/.agents/skills`、指定用戶端或指定專案。安裝到專案時會自動維護 `.git/info/exclude`，不影響儲存庫中已由 Git 追蹤的技能。在 Zevan 中編輯或更新技能會保留歷史版本，支援比對與還原。

<p align="center"><img src="./images/skills-library.png" alt="技能庫卡片檢視，顯示分組、標籤與各用戶端的安裝狀態" width="860" /></p>

### 線上市場

內建 9 個資料來源，也可自行新增：

- **技能**：ModelScope、SkillHub、ClawHub、CocoLoop、Skill0、Vercel、Cloudflare
- **MCP 服務**：MCP Registry、ModelScope

匯入前可預覽技能檔案。MCP 服務會自動帶入傳輸方式與啟動參數，並提示缺少的必填項目。

### 統計、日誌與備份

總覽頁依 24 小時、7 天與 30 天統計呼叫量，列出最常用的服務、工具與用戶端，並估算各服務佔用的上下文。每次呼叫都會留下日誌，可篩選、檢視遮罩後的參數與結果，或原地重新執行。

設定與技能可備份至 WebDAV、S3 相容儲存或 GitHub 私有儲存庫，支援本機加密與自動同步。

<p align="center"><img src="./images/overview-stats.png" alt="呼叫統計頁，顯示呼叫量、Top 5 排行與 MCP 上下文分布" width="860" /></p>

## 用戶端與平台

以下 16 款用戶端支援一鍵接入，並可掃描匯入使用者層級與專案層級設定：

Claude Code · Codex · Cursor · Antigravity · VS Code · Windsurf · Trae / Trae CN · Gemini CLI · OpenCode · ZCode · Qoder · WorkBuddy · CodeBuddy · Kiro CLI · Kimi Code · Pi

DeepSeek Harness、Cline 與 Zed 提供設定片段供手動貼上；其中 DeepSeek Harness 支援掃描匯入專案層級設定。

| 平台 | 架構 | 安裝檔 | 相依環境 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | `-setup.exe`、`-portable.exe` | WebView2 執行階段 |
| macOS | Apple Silicon / Intel | `.dmg` | 無 |
| Linux | x64 / ARM64 | `.deb`、`.rpm`、`.AppImage` | WebKitGTK 與系統匣執行函式庫 |

<details>
<summary><b>閘道參數與相容性</b></summary>

- **協定**：閘道相容 MCP `2025-03-26` 與 `2026-07-28`，可接入 `stdio`、Streamable HTTP 與舊版 HTTP+SSE 服務。
- **按需載入**：在入口位址後方加上 `?tools=on-demand` 可強制摺疊，加上 `?tools=all` 可強制全部展開。Claude Code、Codex、Antigravity、Cursor、Qoder、Pi、OpenCode、Kiro CLI、Kimi Code 與 ZCode 內建工具搜尋，除非明確加上 `?tools=on-demand`，否則始終收到全部工具。
- **工作階段中的變更**：開啟「前綴快取保護」後，工具清單的變動會等到新工作階段或手動點擊「同步」時才生效。
- **資料目錄**：預設為 `~/.zevan/`，可用 `ZEVAN_HOME` 修改。升級時自動遷移資料；舊版本開啟新版資料時為唯讀。
- **穩定介面**：`/gateway` 參數、中繼工具、`config.json` 與 `global.json` 欄位、`zevan` 命令參數。`/api/v1/*` 僅供內建介面使用，可能變動。

</details>

<details>
<summary><b>安全與隱私</b></summary>

- **網路**：閘道僅監聽 `127.0.0.1`，並驗證每個請求的 `Host` 與 `Origin`。瀏覽市場、遠端備份與呼叫遠端 MCP 服務時會連線至對應的外部位址。
- **權杖**：入口權杖僅能存取 `/gateway`。管理介面使用另一組權杖，僅透過請求標頭傳遞，不會出現在 URL 或日誌中。
- **專案隔離**：`/gateway?project=<id>` 會拒絕未登記的專案 ID。每個服務也可設定允許存取的用戶端。
- **遮罩**：呼叫紀錄、執行日誌與預設匯出的設定包會自動遮蔽憑證。
- **備份加密**：可選用 `Argon2id + AES-256-GCM`，於本機加密後再上傳。
- **移除**：先在「設定快照」中還原用戶端設定，檢查指向技能庫的軟連結與需要保留的檔案，再刪除 `~/.zevan/`。

</details>

## 開發

Zevan 使用 Rust 與 Tauri 2 開發。從原始碼建置需要 Rust `1.98.1`、Node.js 22+ 與 pnpm 12：

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop

# 只執行閘道，不啟動桌面介面
cargo run -p zevan-core --bin zevan-gateway -- --data-dir <目錄>
```

提交程式碼前請閱讀 [CONTRIBUTING.md](./CONTRIBUTING.md)。問題與建議請提交至 [GitHub Issues](https://github.com/lumeyore/zevan/issues)，附上日誌或設定前請移除權杖與本機路徑。安全漏洞請依 [SECURITY.md](../SECURITY.md) 私密通報。版本變更見 [CHANGELOG.md](../CHANGELOG.md)。

## 授權條款

[MIT](../LICENSE)。第三方元件授權聲明見 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
