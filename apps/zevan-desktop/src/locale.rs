//! Static 8-language desktop shell dictionary for tray menus, window titles, and native dialogs.

use std::path::PathBuf;

use zevan_core::{AppConfig, DataPaths, ResolvedLanguage, UiLanguage};

/// Localized static strings rendered natively by the Tauri desktop shell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DesktopStrings {
    pub tray_open_ui: &'static str,
    pub tray_copy_gateway_url: &'static str,
    pub tray_quit: &'static str,
    pub main_window_title: &'static str,
    pub port_conflict_window_title: &'static str,
    pub pick_directory_title: &'static str,
    pub pick_compose_files_title: &'static str,
    pub pick_skill_archive_title: &'static str,
    pub restricted_process_label: &'static str,
}

const EN_STRINGS: DesktopStrings = DesktopStrings {
    tray_open_ui: "Open Zevan",
    tray_copy_gateway_url: "Copy Gateway URL",
    tray_quit: "Quit Zevan",
    main_window_title: "Zevan",
    port_conflict_window_title: "Zevan · Port Conflict Diagnostics",
    pick_directory_title: "Select Project Root Directory",
    pick_compose_files_title: "Select Docker Compose Files",
    pick_skill_archive_title: "Select Skill Archive (.zip / .skill)",
    restricted_process_label: "System or restricted process",
};

const ZH_CN_STRINGS: DesktopStrings = DesktopStrings {
    tray_open_ui: "打开主界面",
    tray_copy_gateway_url: "复制网关地址",
    tray_quit: "退出 Zevan",
    main_window_title: "Zevan",
    port_conflict_window_title: "Zevan · 端口冲突诊断",
    pick_directory_title: "选择项目根目录",
    pick_compose_files_title: "选择 Docker Compose 文件",
    pick_skill_archive_title: "选择技能压缩包 (.zip / .skill)",
    restricted_process_label: "系统或其他权限受限进程",
};

const ZH_TW_STRINGS: DesktopStrings = DesktopStrings {
    tray_open_ui: "開啟主視窗",
    tray_copy_gateway_url: "複製閘道位址",
    tray_quit: "結束 Zevan",
    main_window_title: "Zevan",
    port_conflict_window_title: "Zevan · 連接埠衝突診斷",
    pick_directory_title: "選擇專案根目錄",
    pick_compose_files_title: "選擇 Docker Compose 檔案",
    pick_skill_archive_title: "選擇技能壓縮檔 (.zip / .skill)",
    restricted_process_label: "系統或其他權限受限處理程序",
};

const JA_STRINGS: DesktopStrings = DesktopStrings {
    tray_open_ui: "ウィンドウを開く",
    tray_copy_gateway_url: "ゲートウェイ URL をコピー",
    tray_quit: "Zevan を終了",
    main_window_title: "Zevan",
    port_conflict_window_title: "Zevan · ポート競合の診断",
    pick_directory_title: "プロジェクトのルートディレクトリを選択",
    pick_compose_files_title: "Docker Compose ファイルを選択",
    pick_skill_archive_title: "スキルアーカイブを選択 (.zip / .skill)",
    restricted_process_label: "システムまたは権限が制限されたプロセス",
};

const KO_STRINGS: DesktopStrings = DesktopStrings {
    tray_open_ui: "Zevan 열기",
    tray_copy_gateway_url: "게이트웨이 주소 복사",
    tray_quit: "Zevan 종료",
    main_window_title: "Zevan",
    port_conflict_window_title: "Zevan · 포트 충돌 진단",
    pick_directory_title: "프로젝트 루트 디렉터리 선택",
    pick_compose_files_title: "Docker Compose 파일 선택",
    pick_skill_archive_title: "스킬 아카이브 선택 (.zip / .skill)",
    restricted_process_label: "시스템 또는 권한이 제한된 프로세스",
};

const DE_STRINGS: DesktopStrings = DesktopStrings {
    tray_open_ui: "Zevan öffnen",
    tray_copy_gateway_url: "Gateway-URL kopieren",
    tray_quit: "Zevan beenden",
    main_window_title: "Zevan",
    port_conflict_window_title: "Zevan · Portkonflikt-Diagnose",
    pick_directory_title: "Projektstammverzeichnis auswählen",
    pick_compose_files_title: "Docker-Compose-Dateien auswählen",
    pick_skill_archive_title: "Skill-Archiv auswählen (.zip / .skill)",
    restricted_process_label: "System- oder eingeschränkter Prozess",
};

const FR_STRINGS: DesktopStrings = DesktopStrings {
    tray_open_ui: "Ouvrir Zevan",
    tray_copy_gateway_url: "Copier l’URL du gateway",
    tray_quit: "Quitter Zevan",
    main_window_title: "Zevan",
    port_conflict_window_title: "Zevan · Diagnostic de conflit de port",
    pick_directory_title: "Sélectionner le répertoire racine du projet",
    pick_compose_files_title: "Sélectionner les fichiers Docker Compose",
    pick_skill_archive_title: "Sélectionner une archive de skill (.zip / .skill)",
    restricted_process_label: "Processus système ou à accès restreint",
};

const ES_STRINGS: DesktopStrings = DesktopStrings {
    tray_open_ui: "Abrir Zevan",
    tray_copy_gateway_url: "Copiar URL del gateway",
    tray_quit: "Salir de Zevan",
    main_window_title: "Zevan",
    port_conflict_window_title: "Zevan · Diagnóstico de conflicto de puerto",
    pick_directory_title: "Seleccionar directorio raíz del proyecto",
    pick_compose_files_title: "Seleccionar archivos Docker Compose",
    pick_skill_archive_title: "Seleccionar archivo de skill (.zip / .skill)",
    restricted_process_label: "Proceso del sistema o con permisos restringidos",
};

/// Returns the static desktop shell string bundle for a resolved language.
pub(crate) const fn desktop_strings(lang: ResolvedLanguage) -> &'static DesktopStrings {
    match lang {
        ResolvedLanguage::En => &EN_STRINGS,
        ResolvedLanguage::ZhCn => &ZH_CN_STRINGS,
        ResolvedLanguage::ZhTw => &ZH_TW_STRINGS,
        ResolvedLanguage::Ja => &JA_STRINGS,
        ResolvedLanguage::Ko => &KO_STRINGS,
        ResolvedLanguage::De => &DE_STRINGS,
        ResolvedLanguage::Fr => &FR_STRINGS,
        ResolvedLanguage::Es => &ES_STRINGS,
    }
}

/// Reads the configured UI language from `config.json` before the gateway has started.
pub(crate) fn read_configured_resolved_language(data_dir: Option<PathBuf>) -> ResolvedLanguage {
    let pref = DataPaths::resolve(data_dir)
        .ok()
        .and_then(|paths| AppConfig::load_readonly(&paths).ok())
        .map(|cfg| cfg.language)
        .unwrap_or(UiLanguage::System);
    pref.resolve()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_strings_cover_all_eight_languages_with_non_empty_labels() {
        for lang in ResolvedLanguage::ALL {
            let s = desktop_strings(lang);
            assert!(!s.tray_open_ui.is_empty());
            assert!(!s.tray_copy_gateway_url.is_empty());
            assert!(!s.tray_quit.is_empty());
            assert_eq!(s.main_window_title, "Zevan");
            assert!(!s.port_conflict_window_title.is_empty());
            assert!(!s.pick_directory_title.is_empty());
            assert!(!s.pick_compose_files_title.is_empty());
            assert!(!s.pick_skill_archive_title.is_empty());
            assert!(!s.restricted_process_label.is_empty());
        }

        assert_eq!(
            desktop_strings(ResolvedLanguage::ZhCn).tray_open_ui,
            "打开主界面"
        );
        assert_eq!(
            desktop_strings(ResolvedLanguage::En).tray_open_ui,
            "Open Zevan"
        );
        assert_eq!(
            desktop_strings(ResolvedLanguage::ZhTw).tray_quit,
            "結束 Zevan"
        );
        assert_eq!(
            desktop_strings(ResolvedLanguage::Ja).tray_quit,
            "Zevan を終了"
        );
        assert_eq!(
            desktop_strings(ResolvedLanguage::Ko).tray_copy_gateway_url,
            "게이트웨이 주소 복사"
        );
        assert_eq!(
            desktop_strings(ResolvedLanguage::De).main_window_title,
            "Zevan"
        );
        assert_eq!(
            desktop_strings(ResolvedLanguage::Fr).tray_copy_gateway_url,
            "Copier l’URL du gateway"
        );
        assert_eq!(
            desktop_strings(ResolvedLanguage::Es).main_window_title,
            "Zevan"
        );
    }

    #[test]
    fn read_configured_resolved_language_isolates_config_from_corrupt_projects() {
        let dir = tempfile::tempdir().unwrap();
        let uninitialized = dir.path().join("fresh-home");
        let _ = read_configured_resolved_language(Some(uninitialized.clone()));
        assert!(!uninitialized.exists());

        let paths = DataPaths::from_root(dir.path().to_path_buf());
        std::fs::create_dir_all(&paths.projects_dir).unwrap();
        let mut cfg = AppConfig::generate_default();
        cfg.language = UiLanguage::De;
        std::fs::write(&paths.config_file, serde_json::to_vec_pretty(&cfg).unwrap()).unwrap();
        std::fs::write(paths.project_file("broken"), "{ invalid json").unwrap();

        assert_eq!(
            read_configured_resolved_language(Some(dir.path().to_path_buf())),
            ResolvedLanguage::De
        );
    }
}
