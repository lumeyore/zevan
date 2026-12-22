<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**AI 클라이언트를 위한 로컬 기능 허브**

<p>
  <a href="https://github.com/lumeyore/zevan/releases"><img src="https://img.shields.io/badge/version-v0.3.0-4d6bfe" alt="version"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#클라이언트-및-플랫폼"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#동작-방식"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · **한국어** · [Deutsch](./README.de.md) · [Français](./README.fr.md) · [Español](./README.es.md)

Zevan은 Claude Code, Cursor, Codex 등 여러 클라이언트에서 쓰는 MCP 서비스와 스킬을 통합 관리하는 데스크톱 앱입니다. 서비스는 한 번만 설정하고 스킬은 하나만 보관하면 되며, 둘 다 프로젝트별로 배정할 수 있습니다. 로컬 프로세스와 Docker 컨테이너는 필요할 때 시작하고 유휴 상태가 되면 회수합니다.

<p><img src="./images/en/overview-light.png" alt="Zevan 개요 화면, 클라이언트·게이트웨이·MCP 서비스 간 실시간 라우팅 표시" width="880" /></p>

</div>

## 왜 필요한가

| 기존 방식 | Zevan 사용 시 |
| --- | --- |
| 클라이언트마다 MCP 설정 경로와 형식이 달라 서비스 하나를 바꿔도 여러 곳을 수정해야 함 | 설정은 한 번만 작성하고, 모든 클라이언트가 같은 진입점에 연결 |
| 같은 스킬을 여러 디렉터리에 복사해 두어 한 곳을 수정해도 나머지는 구버전으로 남음 | 스킬 라이브러리에서 원본 하나만 관리하고 심볼릭 링크로 각 클라이언트에 설치해 수정 즉시 동기화 |
| 프로젝트 A의 데이터베이스 도구가 프로젝트 B 세션에도 그대로 나타남 | 서비스를 프로젝트에 연결해 AI가 현재 프로젝트의 도구를 마운트 |
| 로컬 서비스와 컨테이너가 호출되지 않아도 메모리를 계속 차지함 | Zevan이 시작과 중지를 관리해 필요할 때 띄우고 유휴 시 회수 |

## 빠른 시작

1. [GitHub Releases](https://github.com/lumeyore/zevan/releases)에서 설치 패키지를 내려받아 실행합니다. 게이트웨이는 기본적으로 `http://127.0.0.1:18765/gateway`에서 수신합니다.
2. 로컬에 있는 기존 MCP 설정과 스킬을 스캔해 가져올 항목을 선택합니다.
3. 「클라이언트 연결」을 열어 클라이언트용 진입 토큰을 생성하고 「원클릭 연결」을 클릭합니다. 쓰기 전에 Diff를 미리 볼 수 있으며 원본 설정은 `~/.zevan/backups/client-configs/`에 백업됩니다.

> [!NOTE]
> 로컬 스킬을 개별 가져오기하면 원래 디렉터리가 스킬 라이브러리를 가리키는 심볼릭 링크로 바뀝니다. 일괄 가져오기에서는 이 옵션이 기본적으로 선택 해제되어 있습니다.

직접 설정할 수도 있습니다. 대부분의 클라이언트는 아래 형식을 사용하며, 클라이언트별 정확한 스니펫은 「클라이언트 연결 → 구성 스니펫 보기」에서 복사할 수 있습니다.

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": { "Authorization": "Bearer <진입 토큰>" }
    }
  }
}
```

### 명령줄

설치 패키지에는 `zevan` 명령이 포함되어 있으며 「설정 → CLI 및 AI」에서 `PATH`에 추가할 수 있습니다. 실행 중인 Zevan에 연결되며 `--json` 옵션을 붙이면 JSON으로 출력해 스크립트나 AI에서 다루기 편합니다.

```bash
# 프로젝트를 등록한 뒤 해당 프로젝트 전용 서비스를 추가합니다. --test는 먼저 연결을 확인하고 실패하면 추가하지 않습니다
zevan project add my-app --root /path/to/my-app
zevan mcp add context7 --url https://mcp.context7.com/mcp --scope project:my-app --test

# 모든 프로젝트에서 사용하도록 바꾸고 서비스 목록을 확인합니다
zevan mcp scope context7 global
zevan mcp list
```

전체 명령은 `zevan guide`에서 확인할 수 있습니다. AI가 서비스와 스킬을 직접 관리하게 하려면 클라이언트에 내장 `zevan-cli` 스킬을 설치하면 됩니다.

## 동작 방식

클라이언트는 Zevan에만 연결하고, Zevan이 호출을 알맞은 MCP 서비스로 전달합니다. 서비스는 전역으로 두거나 하나 이상의 프로젝트에 연결할 수 있습니다. 둘 다 선택하지 않으면 「미바인딩」으로 분류되어 어떤 클라이언트에도 노출되지 않습니다.

**프로젝트 라우팅**. AI가 볼 수 있는 도구는 클라이언트가 연결한 진입점에 따라 달라집니다.

| 진입점 | 사용 가능한 도구 | 적합한 상황 |
| --- | --- | --- |
| `/gateway` | 처음에는 전역 서비스만 노출됩니다. AI가 작업 디렉터리에 따라 `zevan__use_project`를 호출하면 해당 프로젝트의 서비스가 추가됩니다 | 일상적인 사용, 설정 하나로 모든 프로젝트 대응 |
| `/gateway?project=<id>` | 해당 프로젝트의 서비스만 노출되며 전역 서비스는 제외됩니다 | 엄격한 격리가 필요한 프로젝트 |

기본 진입점은 무관한 도구를 줄여 주지만 접근 제어는 아닙니다. AI는 등록된 어떤 프로젝트든 마운트할 수 있습니다.

**프로세스 시작 및 중지**. `stdio` 서비스는 필요할 때 시작하고 유휴 상태가 지나면 프로세스 트리 전체를 회수합니다. 로컬 HTTP/SSE 서비스도 Zevan에 위임해 관리할 수 있으며 로컬 바이너리, Python, Node.js, Docker 이미지, 기존 컨테이너, Docker Compose를 지원합니다. 마찬가지로 호출 시 깨어나고 유휴 시 절전되며, 기본 유휴 시간은 10분입니다.

**온디맨드 로딩**. 서비스의 도구가 너무 많을 때 이 옵션을 켤 수 있습니다. 도구가 8개를 넘는 서비스는 프록시 도구 하나로 접히고, AI가 필요할 때 펼쳐서 조회합니다. 자주 쓰는 도구는 고정해 둘 수 있으며, 이 옵션은 기본적으로 꺼져 있습니다.

## 주요 기능

### MCP 서비스 관리

개별 도구를 따로 켜거나 끄고, 이름과 설명을 바꿀 수 있으며, 특정 서비스를 볼 수 있는 클라이언트를 제한할 수도 있습니다. 화면에서 도구를 바로 시험 실행할 수 있고 오류가 나면 해당 서비스의 `stderr`를 확인할 수 있습니다.

<p align="center"><img src="./images/en/services-tools.png" alt="MCP 서비스 목록, 전역·프로젝트·미바인딩별 그룹화와 도구 수·컨텍스트 추정치·메모리 사용량 표시" width="860" /></p>

### 스킬 라이브러리

각 클라이언트의 스킬 디렉터리를 스캔해 이름이 같은 스킬을 찾아내고, 같은 디렉터리인지, 내용이 같은지, 내용이 다른지 구분합니다. 내용이 다르면 비교한 뒤 원하는 버전을 골라 가져올 수 있습니다.

스킬은 공용 디렉터리 `~/.agents/skills`, 지정한 클라이언트 또는 지정한 프로젝트에 설치할 수 있습니다. 프로젝트에 설치할 때는 `.git/info/exclude`를 자동으로 관리하므로 저장소에서 Git이 이미 추적 중인 스킬에는 영향을 주지 않습니다. Zevan에서 스킬을 편집하거나 업데이트하면 이전 버전이 남아 비교하고 되돌릴 수 있습니다.

<p align="center"><img src="./images/en/skills-library.png" alt="스킬 라이브러리 카드 보기, 그룹·태그 및 클라이언트별 설치 상태 표시" width="860" /></p>

### 온라인 마켓

내장 데이터 소스 9개를 제공하며 직접 추가할 수도 있습니다.

- **스킬**: ModelScope, SkillHub, ClawHub, CocoLoop, Skill0, Vercel, Cloudflare
- **MCP 서비스**: MCP Registry, ModelScope

가져오기 전에 스킬 파일을 미리 볼 수 있습니다. MCP 서비스는 전송 방식과 실행 인자를 자동으로 채워 주며 빠진 필수 항목을 안내합니다.

### 통계, 로그 및 백업

개요 페이지에서 24시간, 7일, 30일 단위로 호출량을 집계하고, 가장 많이 쓴 서비스·도구·클라이언트와 각 서비스가 차지하는 컨텍스트 추정치를 보여 줍니다. 모든 호출은 로그에 남아 필터링하거나, 마스킹된 인자와 결과를 확인하거나, 그 자리에서 다시 실행할 수 있습니다.

설정과 스킬은 WebDAV, S3 호환 스토리지 또는 GitHub 비공개 저장소에 백업할 수 있으며 로컬 암호화와 자동 동기화를 지원합니다.

<p align="center"><img src="./images/en/overview-stats.png" alt="호출 통계 화면, 호출량·Top 5 순위 및 MCP 컨텍스트 분포 표시" width="860" /></p>

## 클라이언트 및 플랫폼

아래 16개 클라이언트는 원클릭 연결을 지원하며 사용자 수준과 프로젝트 수준 설정을 스캔해 가져올 수 있습니다.

Claude Code · Codex · Cursor · Antigravity · VS Code · Windsurf · Trae / Trae CN · Gemini CLI · OpenCode · ZCode · Qoder · WorkBuddy · CodeBuddy · Kiro CLI · Kimi Code · Pi

DeepSeek Harness, Cline, Zed는 구성 스니펫을 제공하므로 직접 붙여 넣어야 합니다. 이 가운데 DeepSeek Harness는 프로젝트 수준 설정 스캔 및 가져오기를 지원합니다.

| 플랫폼 | 아키텍처 | 설치 패키지 | 의존성 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | `-setup.exe`, `-portable.exe` | WebView2 런타임 |
| macOS | Apple Silicon / Intel | `.dmg` | 없음 |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, `.AppImage` | WebKitGTK 및 트레이 런타임 라이브러리 |

<details>
<summary><b>게이트웨이 매개변수 및 호환성</b></summary>

- **프로토콜**: 게이트웨이는 MCP `2025-03-26` 및 `2026-07-28`과 호환되며 `stdio`, Streamable HTTP, 레거시 HTTP+SSE 서비스를 연결할 수 있습니다.
- **온디맨드 로딩**: 진입점 뒤에 `?tools=on-demand`를 붙이면 강제로 접고, `?tools=all`을 붙이면 모두 펼칩니다. Claude Code, Codex, Antigravity, Cursor, Qoder, Pi, OpenCode, Kiro CLI, Kimi Code, ZCode는 자체 도구 검색을 지원하므로 `?tools=on-demand`를 명시하지 않으면 항상 전체 도구를 받습니다.
- **세션 중 변경**: 「프리픽스 캐시 보호」를 켜면 도구 목록 변경이 새 세션이나 수동으로 「동기화」를 클릭할 때 적용됩니다.
- **데이터 디렉터리**: 기본값은 `~/.zevan/`이며 `ZEVAN_HOME`으로 바꿀 수 있습니다. 업그레이드 시 데이터를 자동 마이그레이션하며, 구버전에서 신버전 데이터를 열면 읽기 전용으로 동작합니다.
- **안정 인터페이스**: `/gateway` 매개변수, 메타 도구, `config.json` 및 `global.json` 필드, `zevan` 명령 인자. `/api/v1/*`는 내장 UI 전용이며 변경될 수 있습니다.

</details>

<details>
<summary><b>보안 및 개인정보</b></summary>

- **네트워크**: 게이트웨이는 `127.0.0.1`에서만 수신하며 모든 요청의 `Host`와 `Origin`을 검증합니다. 마켓 탐색, 원격 백업, 원격 MCP 서비스 호출 시에는 해당 외부 주소에 접속합니다.
- **토큰**: 진입 토큰은 `/gateway`에만 접근할 수 있습니다. 관리 API는 별도의 토큰을 사용하며 요청 헤더로만 전달되어 URL이나 로그에 남지 않습니다.
- **프로젝트 격리**: `/gateway?project=<id>`는 등록되지 않은 프로젝트 ID를 거부합니다. 각 서비스마다 접근을 허용할 클라이언트를 지정할 수도 있습니다.
- **마스킹**: 호출 기록, 실행 로그, 기본 내보내기 설정 패키지에서는 자격 증명이 자동으로 가려집니다.
- **백업 암호화**: 선택적으로 `Argon2id + AES-256-GCM`을 사용해 로컬에서 암호화한 뒤 업로드할 수 있습니다.
- **제거**: 먼저 「구성 스냅샷」에서 클라이언트 설정을 복원하고, 스킬 라이브러리를 가리키는 심볼릭 링크와 보관할 파일을 확인한 뒤 `~/.zevan/`를 삭제하세요.

</details>

## 개발

Zevan은 Rust와 Tauri 2로 개발되었습니다. 소스에서 빌드하려면 Rust `1.98.1`, Node.js 22+, pnpm 12가 필요합니다.

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop

# 데스크톱 UI 없이 게이트웨이만 실행
cargo run -p zevan-core --bin zevan-gateway -- --data-dir <디렉터리>
```

코드를 제출하기 전에 [CONTRIBUTING.md](./CONTRIBUTING.md)를 읽어 주세요. 버그 제보와 제안은 [GitHub Issues](https://github.com/lumeyore/zevan/issues)에 올려 주시고, 로그나 설정을 첨부하기 전에 토큰과 로컬 경로를 제거해 주세요. 보안 취약점은 [SECURITY.md](../SECURITY.md) 절차에 따라 비공개로 제보해 주세요. 버전 변경 내역은 [CHANGELOG.md](../CHANGELOG.md)에서 확인할 수 있습니다.

## 라이선스

[MIT](../LICENSE). 서드파티 구성 요소 라이선스는 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)에서 확인할 수 있습니다.
