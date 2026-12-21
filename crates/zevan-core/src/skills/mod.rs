//! Core central skill library, installation engine, scanner, and Git/archive importers.

pub(crate) mod adopt;
pub(crate) mod adopt_plan;
pub(crate) mod backup;
pub(crate) mod catalog;
pub(crate) mod diagnostics;
pub(crate) mod diff;
pub(crate) mod direct_install;
pub(crate) mod discovery;
pub(crate) mod frontmatter;
pub(crate) mod fs_archive_git;
pub(crate) mod fs_links;
pub(crate) mod fs_util;
pub(crate) mod git_archive;
pub(crate) mod git_exclude;
pub(crate) mod git_exec;
pub(crate) mod git_source;
pub(crate) mod git_sync;
pub(crate) mod incremental_scan;
pub(crate) mod install_health;
pub(crate) mod installer;
pub(crate) mod presets;
pub(crate) mod registry;
pub(crate) mod scanner;
pub(crate) mod security_patterns;
pub(crate) mod security_scan;
pub(crate) mod semantic_diff;
pub(crate) mod store_migration;
pub(crate) mod unmanaged;
pub(crate) mod versions;
pub(crate) mod workbench;

pub use self::fs_archive_git::open_directory_in_file_manager;
pub(crate) use self::git_source::SkillImportStagingCache;
pub(crate) use self::incremental_scan::ActiveScanCoordinator;
