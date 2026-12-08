<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**面向多 Agent 的桌面 MCP 閘道。**

集中管理分散於 Claude Code、Cursor、Codex 等用戶端的 MCP 服務，一次設定，多端共用。

<p>
  <img src="https://img.shields.io/badge/version-v0.2.1-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#相容性"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#相容性"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · **繁體中文** · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Français](./README.fr.md) · [Español](./README.es.md)

<a href="#介面預覽">介面預覽</a> · <a href="#安裝">安裝</a> · <a href="#支援的用戶端">支援的用戶端</a> · <a href="#安全性">安全性</a> · <a href="#相容性">相容性</a>

<img src="./images/en/overview-light.png" alt="總覽 · 即時路由與託管執行狀態" />

</div>

---

## Zevan 解決什麼問題？

不同 Agent 各自維護獨立的 MCP 設定，每次新增或調整服務都必須在各個用戶端重複修改；同時，多數 Agent 會在所有工作階段載入同一份設定，使單一專案專用的 MCP 也被其他工作區載入，佔用模型上下文視窗。

Zevan 在本機提供統一的 MCP 閘道入口，每個 Agent 只需接入一次，所有上游服務皆於單一主控台維護並跨端共用。閘道會依目前專案隔離上游服務，自動辨識工作區並按需路由對應工具，避免無關工具進入其他工作階段。

![Zevan 架構圖](./images/en/architecture.png)

## 為什麼用 Zevan

- **只維護一份上游設定。** 各類上游服務統一在桌面主控台新增、編輯與啟停，用戶端只需保留一筆指向本機閘道的項目，儲存後立即生效。
- **依專案按需載入工具。** 預設入口啟動時僅暴露**全域**工具與已登記專案索引，進入對應工作區後再按需掛載專案專屬工具，無關工具不進入模型上下文。
- **按需啟動並自動回收處理程序。** 本機 `stdio` 上游在首次呼叫時才啟動子處理程序，支援依全域、專案或工作階段策略共用，閒置或工作階段結束後自動回收處理程序樹。
- **託管本機服務，用時喚醒、閒時休眠。** 本機程式、Python、Node.js 與 Docker（映像檔託管、現有容器、Compose 編排）提供的 HTTP/SSE 服務皆可交由 Zevan **託管執行**，首次呼叫時自動啟動，閒置後轉為**已休眠**釋放記憶體；側欄「**資源佔用**」彙整 Zevan 與各服務記憶體用量，可單獨或一鍵全部休眠。
- **支援一鍵接入主流 Agent 並保留設定快照。** 依用戶端格式合併寫入 `zevan` 項目，寫入前自動備份原設定檔，隨時可在「設定快照」檢視差異並一鍵還原。→ [支援的用戶端](#支援的用戶端)
- **依用戶端區分權杖與可見範圍。** 為各用戶端建立獨立入口權杖，在即時拓撲與日誌中區分呼叫來源，並將上游限制為**全部可見**或**指定可見**。→ [安全性](#安全性)
- **即時視覺化工具路由鏈路。** 總覽與專案管理頁以動態連線呈現各用戶端連向哪些全域或專案上游、正在呼叫哪個工具，**執行中**、**已休眠**、**已就緒**、**待連線**、**離線**與**已停用**狀態一目了然。
- **Rust 原生核心，常駐輕量。** 閘道核心以 Rust 撰寫，桌面端基於 Tauri 2，背景常駐記憶體開銷極低。
- **不打亂模型的前綴快取。** 服務休眠與喚醒不會改變用戶端看到的工具清單；開啟「**前綴快取保護**」後，對話中途的設定變動也會等到新工作階段再生效，降低快取失效帶來的額外開銷。

## 介面預覽

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-light.png" alt="總覽 · 即時路由與託管執行狀態" /><br />
      <sub>總覽 · 即時路由與託管執行狀態</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-dark.png" alt="總覽 · 深色主題" /><br />
      <sub>總覽 · 深色主題</sub>
    </td>
  </tr>
</table>

<details>
<summary>展開檢視更多功能介面截圖</summary>

#### 總覽浮層

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-context.png" alt="目前上下文 Token 拆解：全域常駐與專案按需" /><br />
      <sub>目前上下文 Token 拆解：全域常駐與專案按需</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-resource.png" alt="側欄資源佔用明細與一鍵休眠" /><br />
      <sub>側欄資源佔用明細與一鍵休眠</sub>
    </td>
  </tr>
</table>

#### MCP 服務

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/services-tools.png" alt="工具級 Token 估算、7 天呼叫統計與停用零呼叫工具" /><br />
      <sub>工具級 Token 估算、7 天呼叫統計與停用零呼叫工具</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/services-managed.png" alt="Docker Compose 託管執行與按需休眠策略" /><br />
      <sub>Docker Compose 託管執行與按需休眠策略</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/services-add-managed.png" alt="新增服務與本機處理程序或容器託管執行設定" width="50%" /><br />
      <sub>新增服務與本機處理程序或容器託管執行設定</sub>
    </td>
  </tr>
</table>

#### 專案管理

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/projects-list.png" alt="多專案卡片與活躍工作階段狀態" /><br />
      <sub>多專案卡片與活躍工作階段狀態</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/projects-detail.png" alt="專案專屬服務與獨立接入設定" /><br />
      <sub>專案專屬服務與獨立接入設定</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/projects-routing.png" alt="專案即時路由與跨專案隔離" width="50%" /><br />
      <sub>專案即時路由與跨專案隔離</sub>
    </td>
  </tr>
</table>

#### 用戶端接入與設定快照

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/clients-access.png" alt="多端權杖、路由色標與可見範圍" /><br />
      <sub>多端權杖、路由色標與可見範圍</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/clients-setup-diff.png" alt="一鍵接入設定預檢與完整 Diff" /><br />
      <sub>一鍵接入設定預檢與完整 Diff</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/clients-snapshots.png" alt="歷史設定快照對比與一鍵還原" width="50%" /><br />
      <sub>歷史設定快照對比與一鍵還原</sub>
    </td>
  </tr>
</table>

#### 設定匯入

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/import-supported.png" alt="19 款主流 AI 用戶端自動辨識" /><br />
      <sub>19 款主流 AI 用戶端自動辨識</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/import-scan-diff.png" alt="唯讀掃描去重合併與多端差異 Diff" /><br />
      <sub>唯讀掃描去重合併與多端差異 Diff</sub>
    </td>
  </tr>
</table>

#### 呼叫日誌

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/logs-list.png" alt="多維度篩選與即時呼叫紀錄" /><br />
      <sub>多維度篩選與即時呼叫紀錄</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/logs-inspector.png" alt="脫敏詳情檢查器與原地重放" /><br />
      <sub>脫敏詳情檢查器與原地重放</sub>
    </td>
  </tr>
</table>

#### 設定與快速跳轉

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/settings-runtime.png" alt="基礎執行、自動遮罩與前綴快取保護" /><br />
      <sub>基礎執行、自動遮罩與前綴快取保護</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/command-palette-dark.png" alt="Ctrl+K 全域快速跳轉面板" /><br />
      <sub>Ctrl+K 全域快速跳轉面板</sub>
    </td>
  </tr>
</table>

</details>

## 支援的用戶端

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

欄位格式差異會依用戶端自動產生，其中 Antigravity 與 Windsurf 使用 `serverUrl`。

## 其他功能

| 功能 | 說明 |
| --- | --- |
| **連線測試與單工具試執行** | 儲存前可先測試連線並取得工具清單；在工具清單中可直接輸入 JSON 參數試執行，結果不計入呼叫日誌與統計。 |
| **呼叫日誌與稽核排查** | 支援依用戶端、服務、狀態等條件篩選歷史呼叫，檢視耗時、錯誤與自動遮罩後的請求和回傳內容，並可原地重放。 |
| **遠端探測與離線重檢** | 自動監測全域與活躍專案的遠端服務狀態；服務**離線**後於背景定期重試，也可手動一鍵重新檢查。 |
| **按需載入路由規則** | 「用戶端接入」頁提供現成的用戶端全域規則片段，貼入 `AGENTS.md` 或 `CLAUDE.md` 即可穩定觸發 `zevan__use_project` 與 `zevan__call_tool`。 |
| **設定遷移與應用內更新** | 支援匯出已脫敏的設定備份包，匯入前可先預覽差異；桌面版自動檢查新版本，驗證簽章後直接下載更新。 |
| **工具 Token 估算與自訂** | 估算每個服務與工具佔用的上下文 Token；可依預設或指定用戶端**自訂**工具別名與描述，不改動上游原始定義。 |
| **前綴快取保護** | 開啟後對話中途不再推送工具清單變動，降低模型前綴快取失效，需要時手動同步即可。 |
| **多語言介面** | 內建英文、簡體中文、繁體中文、日文、韓文、德文、法文與西班牙文 8 種語言及跟隨系統模式，涵蓋主控台、系統匣與原生對話框，可在設定頁或 `Ctrl+K` 命令面板即時切換。 |

## 安裝

前往 [GitHub Releases](https://github.com/lumeyore/zevan/releases) 下載對應平台發行檔即可執行：Windows 提供 x64 / ARM64 的 NSIS 安裝程式與單檔可攜版，macOS 提供 Apple Silicon / Intel `.dmg`，Linux 提供 x64 / ARM64 的 `.deb`、`.rpm` 與單檔 `.AppImage`。閘道預設監聽 `http://127.0.0.1:18765/gateway`，首次啟動後可在「設定匯入」掃描本機設定，或在「MCP 服務」手動新增，再到「用戶端接入」產生權杖並點擊「一鍵接入」。

如需手動設定，可在「用戶端接入 → 檢視設定片段」依用戶端直接複製；以下為通用 JSON 範例，Antigravity 與 Windsurf 須將 `url` 改為 `serverUrl`：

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

### 從原始碼建置

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

環境需求、命令列模式、測試門檻與貢獻流程請參閱 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 安全性

| 風險項目 | Zevan 的處理方式 |
| --- | --- |
| **權杖越權** | 入口權杖僅能存取 `/gateway`，管理介面 `/api/v1/*` 僅接受獨立管理權杖且只透過請求標頭傳遞。 |
| **非本機與跨站請求** | 閘道僅監聽本機迴路 `127.0.0.1`，所有請求均經過 `Host` 與 `Origin` 驗證。 |
| **專案工具串擾** | 預設 `/gateway` 依工作區按需載入專案工具，`/gateway?project=<id>` 僅暴露目標專案專屬服務並攔截未登記專案。 |
| **日誌與匯出外洩憑證** | 呼叫內容、執行日誌與預設匯出的設定包皆自動遮罩憑證，備註與色標等展示欄位不會進入 MCP 協定回應。 |

本機設定、資料庫 `zevan.db`、快照與日誌預設存放於 `~/.zevan/`，可透過 `ZEVAN_HOME` 環境變數覆蓋；移除前可先於「設定快照」還原用戶端設定，徹底清除時刪除該目錄即可。

## 相容性

| 平台 | 支援架構 | 發行格式 | 說明 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS 安裝程式（`-setup.exe`）、單檔可攜版（`-portable.exe`） | 桌面版依賴系統 WebView2 執行階段 |
| macOS | Apple Silicon / Intel | `.dmg` | 原生 WebKit，支援應用內簽章更新 |
| Linux | x64 / ARM64 | `.deb`、`.rpm`、單檔 `.AppImage` | 桌面版依賴系統 WebKitGTK 與系統匣函式庫 |

- 閘道對外僅提供純 HTTP MCP 入口，相容 MCP `2025-03-26` 與 `2026-07-28`；上游支援 `stdio`、Streamable HTTP 與舊版 HTTP+SSE。
- **介面穩定性分級**：`/gateway` 入口與查詢參數、內建中繼工具（`zevan__use_project` 與 `zevan__call_tool`）名稱與語意、`config.json` 與 `global.json` 設定欄位及 `zevan` 命令列參數屬穩定介面，結構異動會走版本遷移並記錄於 `CHANGELOG.md`；`/api/v1` 管理介面屬內部介面，僅供內建主控台使用，可能隨版本調整。

## 授權條款

問題回報與功能建議請至 [GitHub Issues](https://github.com/lumeyore/zevan/issues)，安全漏洞請依 [SECURITY.md](../SECURITY.md) 私密通報。

採用 [MIT](../LICENSE) 授權，第三方開源元件授權聲明見 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
