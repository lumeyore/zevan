<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**面向多 AI 用戶端的本機 MCP 閘道。**

集中管理 Claude Code、Cursor、Codex 等用戶端的 MCP 服務，提供專案層級隔離、工具按需載入以及處理程序按需休眠。

<p>
  <img src="https://img.shields.io/badge/version-v0.2.4-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#安全與相容"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#安全與相容"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · **繁體中文** · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · [Español](./README.es.md)

<a href="#快速上手">快速上手</a> · <a href="#核心能力">核心能力</a> · <a href="#介面預覽">介面預覽</a> · <a href="#支援的用戶端">支援的用戶端</a> · <a href="#安全與相容">安全與相容</a>

<img src="./images/en/overview-light.png" width="880" alt="總覽 · 即時路由與託管狀態" />

</div>

---

## Zevan 解決什麼問題

同時使用 Claude Code、Cursor、Codex 等多個 AI 用戶端時，MCP 設定通常會面臨三個問題：

- **設定分散**：各用戶端的設定檔路徑、格式與欄位結構各不相同，每增改一項上游服務，都需要在多個檔案中逐一同步。
- **無關專案服務干擾**：多數用戶端預設在所有工作階段載入同一份使用者層級 MCP 清單，導致僅適用於單一專案的資料庫、文件或內部工具被帶入無關工作區的對話中。
- **工具膨脹與處理程序常駐**：接入的上游增多後，大量工具的完整參數定義會在每輪對話中直接載入上下文；本機 `stdio` 子處理程序與 Docker 容器也會在無呼叫時持續駐留並佔用記憶體。

Zevan 在用戶端與上游服務之間引入一層本機 MCP 閘道，將用戶端接入、服務設定與處理程序生命週期分開管理。

## 架構概覽

Zevan 核心使用 Rust 撰寫，桌面端基於 Tauri 2，預設在本機迴路位址 `http://127.0.0.1:18765/gateway` 提供統一的 HTTP MCP 入口。各 AI 用戶端只需保留一筆指向 Zevan 的設定，所有上游 MCP 服務均於桌面閘道集中維護，儲存後即時生效。

![Zevan 架構圖](./images/en/architecture.png)

## 快速上手

### 1. 安裝並啟動

前往 [GitHub Releases](https://github.com/lumeyore/zevan/releases) 下載對應平台的發行檔執行即可：Windows 提供 x64 / ARM64 的 NSIS 安裝程式與單檔可攜版，macOS 提供 Apple Silicon / Intel `.dmg`，Linux 提供 x64 / ARM64 的 `.deb`、`.rpm` 與單檔 `.AppImage`。啟動後，閘道預設監聽 `http://127.0.0.1:18765/gateway`。

### 2. 掃描並匯入現有設定

進入「設定匯入」點擊「開始掃描」，Zevan 會以唯讀方式辨識本機受支援用戶端的使用者層級與專案層級設定，不修改任何原始檔案。跨用戶端重複定義的服務會自動合併並標出欄位差異，確認後勾選匯入即可。未設定外部 MCP 或僅接入了 Zevan 的用戶端會歸入篩選列的「另有 N 端無可匯入項」，懸停可檢視具體用戶端名單以核對掃描範圍。

### 3. 產生權杖並接入用戶端

進入「用戶端接入」為目標用戶端產生獨立入口權杖，點擊「一鍵接入」。寫入前 Zevan 會先展示完整 Diff，依目標用戶端原生格式合併寫入 `zevan` 項目，並將原設定檔備份至 `~/.zevan/backups/client-configs/`；需要還原時可在「設定快照」中比對差異並一鍵還原。

如需手動設定，可在「用戶端接入 → 檢視設定片段」依用戶端複製；不同用戶端的欄位差異由 Zevan 自動對應，以下為標準 JSON 範例：

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": {
        "Authorization": "Bearer <你的入口權杖>"
      }
    }
  }
}
```

### 從原始碼建置與命令列模式

從原始碼建置需要 Rust `1.98.1`、Node.js 22+ 與 pnpm 12。啟動桌面端或內嵌 `/ui/` 管理介面之前，須先建置前端靜態產物：

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

如需以無介面命令列模式執行閘道，可執行 `cargo run -p zevan-core --bin zevan`，並可透過 `--data-dir <目錄>` 或 `ZEVAN_HOME` 環境變數指定獨立資料目錄。完整開發環境與貢獻約定請參閱 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 核心能力

### 集中管理與專案隔離

所有上游服務統一維護在 `~/.zevan/global.json` 中，不再依專案複製設定副本。每個服務僅設定一種生效範圍：**全域**、**指定專案**或**待關聯**，並支援同時關聯多個專案共用同一份設定與執行個體。移出服務或刪除專案時，服務本體均會保留；若最後一個關聯專案被移除，服務會自動轉為「待關聯」備用，不會暴露到全域。

接入層提供兩種入口：預設 `/gateway` 依目前工作目錄自動掛載對應專案的關聯服務；`/gateway?project=<id>` 為強隔離入口，僅暴露目標專案關聯的服務並排除全域服務，同時攔截未登記的專案 ID。

### 工具按需載入

接入多個上游後，單一工作階段常包含數十個工具定義，全部注入會在每輪對話中佔去大量上下文。全新安裝預設關閉「工具按需載入」，開箱直接暴露全部原生工具；需要節省上下文時，可在「設定 → 基礎執行」中開啟，並依單個 MCP 服務分別處理：工具數不超過 `8` 個的服務維持直接暴露原生工具，超過 `8` 個的服務收合為一個同名代理工具，在描述中列出該服務全部可見工具的名稱與用途，模型使用時再按需載入目標工具的完整參數 Schema。

Claude Code、Codex、Antigravity、Cursor、Qoder、pi、OpenCode、Kiro CLI、Kimi 與 ZCode 已內建工具搜尋，無論該開關是否開啟，都會始終收到全部原生工具；其餘用戶端（如 Windsurf、Trae、Gemini CLI、VS Code、CodeBuddy、WorkBuddy、Cline、Zed 等）跟隨全域開關。若需針對單一用戶端或偵錯工作階段覆蓋全域設定，可在閘道位址後方附加 `?tools=on-demand` 強制依服務收合，或附加 `?tools=all` 強制暴露全部原生工具。對於收合後的服務，亦可依近 30 天使用頻率一鍵推薦並釘選常用工具，使其直接對 AI 可見並即時預覽上下文開銷，或在服務與專案工具清單中手動釘選。

### 本機處理程序與 Docker 託管

對於本機 `stdio` 上游，Zevan 在首次呼叫時按需啟動子處理程序，支援依全域、專案或工作階段策略複用，在閒置或工作階段結束後自動回收整個處理程序樹。

對於監聽本機連接埠的 HTTP/SSE 服務，Zevan 同樣提供託管執行模式，涵蓋本機程式、Python、Node.js，以及 Docker 映像檔、現有容器與 Docker Compose 編排。託管服務支援首次呼叫自動喚醒與閒置自動休眠，休眠後釋放至 `0 MB`；側欄「資源佔用」依 `MB` 即時彙整 Zevan 本體與各活躍處理程序、容器的記憶體開銷，支援單獨或一鍵全部休眠。

### 常用控制與觀測

- **首次呼叫自動探測**：新加入或匯入的服務無需逐一手動測試連線，用戶端首次請求命中未探測上游時會自動探測並將工具目錄寫入本機快取。
- **前綴快取保護**：服務休眠與喚醒不改變用戶端看到的工具清單；開啟「前綴快取保護」後，對話中途的設定調整會延後至新工作階段生效，需要立即推送時可手動點擊「同步」。
- **工具層級自訂與試執行**：在「MCP 服務」與「專案管理」頁可逐項啟停工具、一鍵停用長期零呼叫的工具，並依全部預設或指定用戶端覆蓋工具別名與描述而不改動上游定義；清單內建單工具試執行，傳入 JSON 參數即可原地驗證回傳且不計入呼叫日誌。
- **即時路由、自動遮罩日誌與多語言介面**：「總覽」與專案詳情頁提供即時路由拓樸，呈現用戶端呼叫流向與服務狀態；「呼叫日誌」支援依專案、用戶端、服務與狀態篩選，檢視自動遮罩後的請求參數與回應結果並支援原地重新請求。桌面端、系統匣與原生對話框內建 8 種語言及跟隨系統模式，可在設定頁或 `Ctrl+K` / `⌘K` 面板中即時切換。

## 介面預覽

### MCP 服務

<p align="center"><img src="./images/en/services-tools.png" width="860" alt="單軌服務分組、多專案色標、單工具 Token 開銷估算與近 7 天呼叫次數" /><br /><sub>單軌服務分組、多專案色標、單工具 Token 開銷估算與近 7 天呼叫次數</sub></p>

### 專案管理

<p align="center"><img src="./images/en/projects-detail.png" width="860" alt="依工作區隔離專案服務，支援獨立接入與跨專案共用設定及執行個體" /><br /><sub>依工作區隔離專案服務，支援獨立接入與跨專案共用設定及執行個體</sub></p>

### 用戶端接入

<p align="center"><img src="./images/en/clients-access.png" width="860" alt="各用戶端獨立權杖、路由色標、即時活躍狀態與一鍵接入" /><br /><sub>各用戶端獨立權杖、路由色標、即時活躍狀態與一鍵接入</sub></p>

### 呼叫日誌

<p align="center"><img src="./images/en/logs-list.png" width="860" alt="多維度篩選呼叫紀錄，呈現閘道內建按需載入與各上游呼叫耗時" /><br /><sub>多維度篩選呼叫紀錄，呈現閘道內建按需載入與各上游呼叫耗時</sub></p>

### 基礎執行設定

<p align="center"><img src="./images/en/settings-runtime.png" width="860" alt="工具按需載入開關、前綴快取保護與呼叫參數／結果自動遮罩" /><br /><sub>工具按需載入開關、前綴快取保護與呼叫參數／結果自動遮罩</sub></p>

## 支援的用戶端

Zevan 內建 19 款主流 AI 用戶端的設定支援，其中 16 款支援一鍵合併寫入以及使用者層級、專案層級唯讀掃描匯入：

| 用戶端 | 一鍵接入 | 設定掃描匯入 |
| --- | --- | --- |
| Claude Code | ✓ | ✓ |
| Codex | ✓ | ✓ |
| Cursor | ✓ | ✓ |
| Antigravity | ✓ | ✓ |
| VS Code | ✓ | ✓ |
| Windsurf | ✓ | ✓ |
| Trae / Trae CN | ✓ | ✓ |
| Gemini CLI | ✓ | ✓ |
| OpenCode | ✓ | ✓ |
| ZCode | ✓ | ✓ |
| Qoder | ✓ | ✓ |
| WorkBuddy | ✓ | ✓ |
| CodeBuddy | ✓ | ✓ |
| Kiro CLI | ✓ | ✓ |
| Kimi Code | ✓ | ✓ |
| Pi | ✓ | ✓ |
| DeepSeek Harness | 僅設定片段 | 僅專案層級 |
| Cline | 僅設定片段 | — |
| Zed | 僅設定片段 | — |

各用戶端的設定檔路徑、格式與欄位約定均由 Zevan 自動對應，無需手動處理。「用戶端接入」頁同時提供可直接複製的全域規則片段，加入 `AGENTS.md` 或 `CLAUDE.md` 後可穩定引導用戶端依目錄呼叫 `zevan__use_project` 與 `zevan__call_tool`。

## 安全與相容

### 安全邊界

| 風險點 | 處理方式 |
| --- | --- |
| **權杖越權** | 入口權杖僅能存取 `/gateway`；管理介面 `/api/v1/*` 要求獨立的管理權杖，且僅透過請求標頭傳遞，不出現在 URL 參數或日誌中。 |
| **非本機與跨站請求** | 閘道僅監聽本機迴路位址 `127.0.0.1`，所有請求均經過 `Host` 與 `Origin` 驗證。 |
| **跨專案與跨用戶端越權** | `/gateway` 依目錄掛載專案工具，`/gateway?project=<id>` 強隔離單一專案並攔截未登記 ID；每個上游均可依「全部可見」或「指定可見」設定用戶端白名單。 |
| **憑證外洩與展示資訊混入** | 呼叫內容、執行日誌與預設匯出的設定包自動遮罩憑證；備註、路由色標等純展示欄位不進入 MCP 協定回應。 |

本機設定、SQLite 資料庫 `zevan.db`、設定快照與日誌預設存放於 `~/.zevan/`，可透過 `ZEVAN_HOME` 環境變數變更儲存路徑。移除前可先在「設定快照」中一鍵還原用戶端設定，隨後刪除資料目錄即可完成清理。

### 平台與協定

| 平台 | 支援架構 | 發行格式 | 說明 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS 安裝程式（`-setup.exe`）、單檔可攜版（`-portable.exe`） | 桌面端依賴系統 WebView2 執行階段 |
| macOS | Apple Silicon / Intel | `.dmg` | 原生 WebKit，支援簽章驗證的應用程式內更新 |
| Linux | x64 / ARM64 | `.deb`、`.rpm`、單檔 `.AppImage` | 桌面端依賴系統 WebKitGTK 與系統匣執行函式庫 |

閘道對外提供純 HTTP MCP 入口，相容 MCP `2025-03-26` 與 `2026-07-28`；上游支援 `stdio`、Streamable HTTP 與舊版 HTTP+SSE。`/gateway` 入口參數、內建中繼工具語意、`config.json` / `global.json` 欄位及 `zevan` 命令列參數屬於穩定介面，結構演進透過自動遷移處理並於 [CHANGELOG.md](../CHANGELOG.md) 中說明；`/api/v1/*` 僅供內建管理介面使用，可能隨版本調整。

Zevan 定位為單一使用者本機 MCP 閘道，現階段不支援區域網路或公網遠端部署、多租戶帳號體系、非 MCP 協定代理及 MCP 服務市集。

## 參與貢獻

問題回報與功能建議請透過 [GitHub Issues](https://github.com/lumeyore/zevan/issues) 提交，附帶日誌或設定前請移除權杖與本機路徑資訊；安全漏洞請遵循 [SECURITY.md](../SECURITY.md) 私密通報。參與程式碼或文件貢獻請閱讀 [CONTRIBUTING.md](./CONTRIBUTING.md)，版本變更紀錄請見 [CHANGELOG.md](../CHANGELOG.md)。

本專案採用 [MIT License](../LICENSE) 開源授權，第三方元件授權聲明見 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
