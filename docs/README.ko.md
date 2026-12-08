<div align="center">

# <img src="../apps/zevan-desktop/icons/128x128.png" alt="Zevan" width="32" height="32" align="absmiddle" />&nbsp; Zevan

**멀티 Agent를 위한 데스크톱 MCP 게이트웨이.**

Claude Code, Cursor, Codex 등 여러 클라이언트에 흩어져 있는 MCP 서비스를 한곳에서 통합 관리하고, 한 번의 설정으로 모든 클라이언트에서 공유하세요.

<p>
  <img src="https://img.shields.io/badge/version-v0.2.1-4d6bfe" alt="version">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="license"></a>
  <a href="#호환성"><img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4d6bfe" alt="platform"></a>
  <a href="#호환성"><img src="https://img.shields.io/badge/MCP-2025--03--26%20%7C%202026--07--28-339933" alt="MCP"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX-DO-FFB003.svg" alt="LINUX DO"></a>
</p>

[English](../README.md) · [简体中文](./README.zh-CN.md) · [繁體中文](./README.zh-TW.md) · [日本語](./README.ja.md) · **한국어** · [Deutsch](./README.de.md) · [Français](./README.fr.md) · [Español](./README.es.md)

<a href="#화면-미리보기">화면 미리보기</a> · <a href="#설치">설치</a> · <a href="#지원-클라이언트">지원 클라이언트</a> · <a href="#보안">보안</a> · <a href="#호환성">호환성</a>

<img src="./images/en/overview-light.png" alt="개요 · 실시간 라우팅 및 관리형 실행 상태" />

</div>

---

## Zevan이 해결하는 문제

각 AI Agent의 MCP 구성은 서로 독립적이어서 서비스를 추가하거나 변경할 때마다 모든 클라이언트에서 같은 설정을 반복 수정해야 합니다. 게다가 대부분의 클라이언트에서는 MCP 설정이 모든 세션에 공유되기 때문에, 특정 프로젝트 전용 MCP 도구까지 다른 프로젝트 세션에 함께 로드되어 컨텍스트 윈도우를 차지합니다.

Zevan은 로컬에 통합 MCP 게이트웨이 진입점을 제공합니다. 각 클라이언트는 게이트웨이에 한 번만 연결하면 되고, 업스트림 서비스는 한곳에서 유지 관리하며 여러 클라이언트에서 공유할 수 있습니다. 게이트웨이는 현재 작업 중인 프로젝트별로 업스트림 서비스를 격리하고 필요한 도구를 자동으로 라우팅하여, 무관한 도구가 다른 세션에 유입되지 않도록 차단합니다.

![Zevan 아키텍처 다이어그램](./images/en/architecture.png)

## 왜 Zevan인가요

- **업스트림 구성을 단 한 곳에서 유지.** 모든 업스트림 서비스를 데스크톱 관리 콘솔에서 추가·수정·전환하며, 각 클라이언트는 로컬 게이트웨이를 가리키는 항목 하나만 유지하면 저장 즉시 반영됩니다.
- **프로젝트별 온디맨드 도구 로드.** 기본 진입점은 초기에 전역 도구와 등록된 프로젝트 인덱스만 노출하며, 해당 워크스페이스에 진입했을 때 프로젝트 전용 도구를 마운트해 무관한 도구가 모델 컨텍스트로 들어가지 않게 합니다.
- **필요 시 프로세스 기동 및 자동 회수.** 로컬 `stdio` 업스트림은 첫 호출 시에만 하위 프로세스를 시작하며, 전역·프로젝트·세션 단위 공유 정책을 지원하고 유휴 상태나 세션 종료 시 프로세스 트리를 자동 정리합니다.
- **로컬 HTTP/SSE 서비스 관리형 실행.** 로컬 바이너리, Python, Node.js, Docker(이미지 관리형 실행, 기존 컨테이너, Compose 구성) 기반 HTTP/SSE 서비스도 Zevan이 직접 관리형 실행으로 제어할 수 있습니다. 첫 호출 시 자동으로 깨어나 실행 중 상태가 되고, 유휴 시간이 지나면 절전 중 상태로 전환해 메모리를 회수합니다. 사이드바 「메모리 사용량」 패널에서 Zevan과 각 서비스의 메모리를 한눈에 확인하고 개별 또는 전체 절전으로 전환할 수 있습니다.
- **주요 Agent 원클릭 연결 및 구성 스냅샷 보관.** 클라이언트별 형식에 맞춰 `zevan` 항목을 병합 기록하며, 쓰기 전 원본 구성 파일을 자동 백업합니다. 「구성 스냅샷」에서 언제든 변경 내역을 비교하고 한 번에 롤백할 수 있습니다. → [지원 클라이언트](#지원-클라이언트)
- **클라이언트별 토큰 분리 및 표시 범위 제어.** 클라이언트마다 전용 진입 토큰을 발급해 라우팅 토폴로지와 로그에서 호출 출처를 구분하고, 업스트림별로 전체 허용 또는 지정 허용 화이트리스트를 설정할 수 있습니다. → [보안](#보안)
- **실시간 도구 라우팅 시각화.** 개요와 프로젝트 화면에서 각 클라이언트가 어떤 전역 또는 프로젝트 업스트림에 연결되어 어떤 도구를 호출 중인지 동적 연결선으로 표시하여 라우팅 경로와 상태(준비됨·미연결·오프라인·비활성 등)를 즉시 파악할 수 있습니다.
- **Rust 네이티브 경량 상주.** 게이트웨이 코어는 Rust로 작성되었고 데스크톱 앱은 Tauri 2 기반이라 상시 실행 시에도 메모리 점유가 매우 낮습니다.
- **모델 프리픽스 캐시 유지.** 서비스 절전 전환과 재기동이 클라이언트에 노출되는 도구 목록을 바꾸지 않습니다. 「프리픽스 캐시 보호」를 켜면 대화 도중의 구성 변경도 새 세션부터 반영되어 캐시 무효화로 인한 추가 비용을 줄입니다.

## 화면 미리보기

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-light.png" alt="개요 · 실시간 라우팅 및 관리형 실행 상태" /><br />
      <sub>개요 · 실시간 라우팅 및 관리형 실행 상태</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-dark.png" alt="개요 · 다크 테마" /><br />
      <sub>개요 · 다크 테마</sub>
    </td>
  </tr>
</table>

<details>
<summary>더 많은 기능 화면 스크린샷 펼치기</summary>

#### 개요 오버레이

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/overview-context.png" alt="현재 컨텍스트 토큰 분석: 전역 상주 및 프로젝트 온디맨드" /><br />
      <sub>현재 컨텍스트 토큰 분석: 전역 상주 및 프로젝트 온디맨드</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/overview-resource.png" alt="사이드바 메모리 사용량 상세 및 일괄 절전" /><br />
      <sub>사이드바 메모리 사용량 상세 및 일괄 절전</sub>
    </td>
  </tr>
</table>

#### MCP 서비스

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/services-tools.png" alt="도구별 토큰 추정, 7일 호출 통계 및 미사용 도구 비활성화" /><br />
      <sub>도구별 토큰 추정, 7일 호출 통계 및 미사용 도구 비활성화</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/services-managed.png" alt="Docker Compose 관리형 실행 및 온디맨드 절전 정책" /><br />
      <sub>Docker Compose 관리형 실행 및 온디맨드 절전 정책</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/services-add-managed.png" alt="서비스 추가 및 로컬 프로세스·컨테이너 관리형 실행 설정" width="50%" /><br />
      <sub>서비스 추가 및 로컬 프로세스·컨테이너 관리형 실행 설정</sub>
    </td>
  </tr>
</table>

#### 프로젝트

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/projects-list.png" alt="다중 프로젝트 카드 및 활성 세션 상태" /><br />
      <sub>다중 프로젝트 카드 및 활성 세션 상태</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/projects-detail.png" alt="프로젝트 전용 서비스 및 독립 진입점" /><br />
      <sub>프로젝트 전용 서비스 및 독립 진입점</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/projects-routing.png" alt="프로젝트 실시간 라우팅 및 프로젝트 간 격리" width="50%" /><br />
      <sub>프로젝트 실시간 라우팅 및 프로젝트 간 격리</sub>
    </td>
  </tr>
</table>

#### 클라이언트 연결 및 구성 스냅샷

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/clients-access.png" alt="클라이언트별 토큰, 라우팅 색상 및 표시 범위" /><br />
      <sub>클라이언트별 토큰, 라우팅 색상 및 표시 범위</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/clients-setup-diff.png" alt="원클릭 연결 사전 점검 및 전체 Diff" /><br />
      <sub>원클릭 연결 사전 점검 및 전체 Diff</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="./images/en/clients-snapshots.png" alt="구성 스냅샷 비교 및 원클릭 롤백" width="50%" /><br />
      <sub>구성 스냅샷 비교 및 원클릭 롤백</sub>
    </td>
  </tr>
</table>

#### 설정 가져오기

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/import-supported.png" alt="19개 주요 AI 클라이언트 자동 인식" /><br />
      <sub>19개 주요 AI 클라이언트 자동 인식</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/import-scan-diff.png" alt="읽기 전용 스캔, 중복 병합 및 클라이언트 간 Diff" /><br />
      <sub>읽기 전용 스캔, 중복 병합 및 클라이언트 간 Diff</sub>
    </td>
  </tr>
</table>

#### 호출 로그

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/logs-list.png" alt="다차원 필터링 및 실시간 호출 로그 스트림" /><br />
      <sub>다차원 필터링 및 실시간 호출 로그 스트림</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/logs-inspector.png" alt="마스킹된 상세 검사기 및 제자리 재실행" /><br />
      <sub>마스킹된 상세 검사기 및 제자리 재실행</sub>
    </td>
  </tr>
</table>

#### 설정 및 빠른 이동

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./images/en/settings-runtime.png" alt="기본 실행, 자동 마스킹 및 프리픽스 캐시 보호" /><br />
      <sub>기본 실행, 자동 마스킹 및 프리픽스 캐시 보호</sub>
    </td>
    <td width="50%" align="center">
      <img src="./images/en/command-palette-dark.png" alt="Ctrl+K 전역 빠른 이동 팔레트" /><br />
      <sub>Ctrl+K 전역 빠른 이동 팔레트</sub>
    </td>
  </tr>
</table>

</details>

## 지원 클라이언트

| 클라이언트 | 원클릭 연결 | 설정 스캔 가져오기 |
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
| DeepSeek Harness | 구성 스니펫만 지원 | 프로젝트 단위만 지원 |
| Cline | 구성 스니펫만 지원 | — |
| Zed | 구성 스니펫만 지원 | — |

클라이언트별 필드 형식 차이는 앱이 자동으로 생성하며, Antigravity와 Windsurf는 `serverUrl`을 사용합니다.

## 기타 기능

| 기능 | 설명 |
| --- | --- |
| **연결 테스트 및 도구 시험 실행** | 설정 저장 전에 연결 상태를 확인하고 도구 목록을 불러올 수 있습니다. 도구 목록에서 JSON 인자를 직접 입력해 시험 실행할 수 있으며 결과는 로그와 통계에 기록되지 않습니다. |
| **호출 로그 및 감사 추적** | 클라이언트, 서비스, 상태 등의 조건으로 호출 기록을 필터링하고 소요 시간, 오류 메시지, 자동 마스킹된 입출력 페이로드를 확인한 뒤 그 자리에서 다시 실행할 수 있습니다. |
| **원격 상태 점검 및 오프라인 재확인** | 전역 및 활성 프로젝트의 원격 서비스 상태를 자동 점검합니다. 서비스가 오프라인으로 전환되면 백그라운드에서 주기적으로 재시도하며 수동 원클릭 재확인도 지원합니다. |
| **온디맨드 라우팅 규칙 스니펫** | 「클라이언트 연결」 페이지에서 제공하는 규칙 스니펫을 `AGENTS.md` 또는 `CLAUDE.md`에 복사해 두면 `zevan__use_project`와 `zevan__call_tool`이 안정적으로 동작합니다. |
| **설정 마이그레이션 및 앱 내 업데이트** | 민감 정보가 마스킹된 설정 백업 패키지를 내보내고 가져오기 전에 Diff를 미리 확인할 수 있습니다. 데스크톱 앱은 새 버전을 자동 감지하고 서명 검증 후 바로 다운로드해 업그레이드합니다. |
| **도구 토큰 추정 및 사용자 지정** | 각 서비스와 도구가 차지하는 컨텍스트 토큰을 추정합니다. 업스트림 정의를 변경하지 않고 기본 또는 특정 클라이언트 기준으로 도구 별칭과 설명을 사용자 지정할 수 있습니다. |
| **프리픽스 캐시 보호** | 활성화하면 대화 도중 도구 목록 변경 알림을 보류하여 모델 프리픽스 캐시 무효화를 줄이며, 필요 시 수동으로 온라인 세션에 동기화할 수 있습니다. |
| **다국어 인터페이스** | 영어, 중국어(간체·번체), 일본어, 한국어, 독일어, 프랑스어, 스페인어 등 8개 언어와 「시스템 설정 따름」을 지원합니다. 「설정」 또는 `Ctrl+K` 명령 팔레트에서 새로고침 없이 즉시 전환되며 관리 콘솔, 시스템 트레이 메뉴, 네이티브 대화 상자, 포트 충돌 진단 화면에 일괄 적용됩니다. |

## 설치

[GitHub Releases](https://github.com/lumeyore/zevan/releases)에서 플랫폼에 맞는 배포판을 다운로드해 실행하세요. Windows는 x64 / ARM64용 NSIS 설치 프로그램과 단일 파일 포터블 버전을, macOS는 Apple Silicon / Intel용 `.dmg`를, Linux는 x64 / ARM64용 `.deb`, `.rpm`, 단일 파일 `.AppImage`를 제공합니다. 게이트웨이는 기본적으로 `http://127.0.0.1:18765/gateway`에서 수신합니다. 첫 실행 후 「설정 가져오기」에서 로컬 구성을 스캔하거나 「MCP 서비스」에서 직접 추가한 뒤, 「클라이언트 연결」에서 토큰을 생성하고 「원클릭 연결」을 클릭하세요.

수동으로 설정하려면 「클라이언트 연결 → 구성 스니펫 보기」에서 클라이언트별 코드를 바로 복사할 수 있습니다. 아래는 범용 JSON 예시이며, Antigravity와 Windsurf에서는 `url` 대신 `serverUrl`을 사용하세요.

```json
{
  "mcpServers": {
    "zevan": {
      "type": "http",
      "url": "http://127.0.0.1:18765/gateway",
      "headers": {
        "Authorization": "Bearer <진입-토큰>"
      }
    }
  }
}
```

### 소스에서 빌드

```bash
pnpm --dir ui install
pnpm --dir ui run build
cargo run -p zevan-desktop
```

개발 환경 요구 사항, CLI 모드, 테스트 게이트 및 기여 절차는 [docs/CONTRIBUTING.md](./CONTRIBUTING.md)를 참고하세요.

## 보안

| 위험 요소 | Zevan의 대응 |
| --- | --- |
| **토큰 권한 오남용** | 진입 토큰은 `/gateway`에만 접근할 수 있으며, 관리 API `/api/v1/*`는 별도의 관리 토큰을 요청 헤더로만 허용합니다. |
| **외부 접근 및 교차 출처 요청** | 게이트웨이는 로컬 루프백 `127.0.0.1`에서만 수신하며, 모든 요청에 대해 `Host`와 `Origin` 검증을 수행합니다. |
| **프로젝트 간 도구 혼선** | 기본 `/gateway`는 워크스페이스에 따라 프로젝트 도구를 온디맨드로 로드하며, `/gateway?project=<id>`는 지정된 프로젝트 전용 서비스만 노출하고 미등록 프로젝트를 차단합니다. |
| **로그 및 내보내기 자격 증명 유출** | 호출 페이로드, 실행 로그, 기본 내보내기 설정 패키지의 자격 증명은 자동으로 마스킹되며, 메모·색상 같은 표시 전용 필드는 MCP 프로토콜 응답에 포함되지 않습니다. |

로컬 구성, 데이터베이스 `zevan.db`, 스냅샷, 로그는 기본적으로 `~/.zevan/`에 저장되며 `ZEVAN_HOME` 환경 변수로 경로를 변경할 수 있습니다. 제거하기 전에 「구성 스냅샷」에서 클라이언트 설정을 복원한 뒤 해당 디렉터리를 삭제하면 깔끔하게 정리됩니다.

## 호환성

| 플랫폼 | 지원 아키텍처 | 배포 형식 | 비고 |
| --- | --- | --- | --- |
| Windows | x64 / ARM64 | NSIS 설치 프로그램(`-setup.exe`), 단일 파일 포터블(`-portable.exe`) | 데스크톱 앱은 시스템 WebView2 런타임 필요 |
| macOS | Apple Silicon / Intel | `.dmg` | 네이티브 WebKit 사용, 서명된 앱 내 업데이트 지원 |
| Linux | x64 / ARM64 | `.deb`, `.rpm`, 단일 파일 `.AppImage` | 데스크톱 앱은 시스템 WebKitGTK 및 트레이 라이브러리 필요 |

- 게이트웨이는 외부에 순수 HTTP MCP 진입점만 제공하며 MCP `2025-03-26`과 `2026-07-28`을 호환합니다. 업스트림은 `stdio`, Streamable HTTP, 레거시 HTTP+SSE를 지원합니다.
- **인터페이스 안정성 등급**: `/gateway` 진입점과 쿼리 파라미터, 내장 메타 도구(`zevan__use_project`, `zevan__call_tool`)의 이름과 동작, `config.json` 및 `global.json` 스키마 필드, `zevan` CLI 인자는 안정 인터페이스에 해당하며 구조 변경 시 버전 마이그레이션을 거치고 CHANGELOG에 기록됩니다. `/api/v1` 관리 API는 내장 관리 콘솔 전용 내부 인터페이스로 버전에 따라 변경될 수 있습니다.

## 라이선스

버그 제보와 기능 제안은 [GitHub Issues](https://github.com/lumeyore/zevan/issues)에 등록해 주세요. 보안 취약점은 [SECURITY.md](../SECURITY.md) 절차에 따라 비공개로 제보해 주세요.

[MIT](../LICENSE) 라이선스로 배포되며, 서드파티 오픈소스 구성 요소 고지는 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)에서 확인할 수 있습니다.
