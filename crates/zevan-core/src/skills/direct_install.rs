//! Multi-target direct installation, commit-and-install, and cross-client adopt-and-install flows.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::{
    config::{ConfigSnapshot, SkillInstallMode, SkillsConfig},
    error::{ZevanError, ZevanResult},
    skills::{
        adopt::find_owning_scan_root,
        diagnostics::{GitExcludeState, ProjectGitExcludeReport, probe_project_git_exclude_state},
        fs_util::{collect_skill_tree_sanitized, format_posix_path, resolve_skill_payload_dir},
        git_source::SkillImportStagingCache,
        install_health::ResolvedSkillInstall,
        installer::{
            InstallBatch, InstallSkillTargetInput, SkillInstallConflict,
            resolve_install_destination,
        },
        presets::SHARED_TARGET_ID,
        registry::{
            ResolvedSkillTarget, SkillTargetKind, canonical_target_id, resolve_skill_targets,
        },
        scanner::{build_scan_roots, same_dir_name},
        workbench::{
            AdmitLibrarySkillSpec, CommitImportSelection, admit_dir_into_library,
            commit_staged_skill_imports,
        },
    },
    store::{SkillRecord, ZevanStore},
};

/// Shared runtime references passed to adoption planning and direct installation entrypoints.
#[derive(Clone, Copy)]
pub(crate) struct SkillOpsContext<'a> {
    pub store: &'a ZevanStore,
    pub snapshot: &'a ConfigSnapshot,
    pub store_dir: &'a Path,
    pub skills_cfg: &'a SkillsConfig,
    pub home_dir: &'a Path,
}

/// Target specification for multi-target direct installation.
#[derive(Debug, Clone)]
pub(crate) struct DirectInstallTargetSpec {
    pub target_kind: SkillTargetKind,
    pub target_id: String,
    pub target_client_id: Option<String>,
    pub mode: Option<SkillInstallMode>,
    pub force_overwrite: bool,
}

/// Per-target installation outcome classification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PerTargetInstallStatus {
    Installed,
    Conflict,
    Failed,
}

impl PerTargetInstallStatus {
    /// Returns the wire-stable snake_case status identifier.
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Installed => "installed",
            Self::Conflict => "conflict",
            Self::Failed => "failed",
        }
    }
}

/// Individual result for one target inside a multi-target install or retry batch.
#[derive(Debug, Clone)]
pub(crate) struct PerTargetInstallResult {
    pub target_kind: SkillTargetKind,
    pub target_id: String,
    pub target_client_id: String,
    pub target_name: String,
    pub target_path: Option<String>,
    pub status: PerTargetInstallStatus,
    pub install: Option<ResolvedSkillInstall>,
    pub fallback_reason: Option<String>,
    pub conflict: Option<SkillInstallConflict>,
    pub git_exclude_report: Option<ProjectGitExcludeReport>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

/// Aggregated outcome of installing one library skill across zero or more selected targets.
#[derive(Debug, Clone)]
pub(crate) struct MultiTargetInstallOutcome {
    pub skill_id: String,
    pub created_library_copy: bool,
    pub results: Vec<PerTargetInstallResult>,
    pub succeeded_count: usize,
    pub conflict_count: usize,
    pub failed_count: usize,
}

/// Input parameters for committing staged candidates and optionally installing to targets.
pub(crate) struct CommitAndInstallRequest<'a> {
    pub staging_cache: &'a SkillImportStagingCache,
    pub staging_id: &'a str,
    pub selections: &'a [CommitImportSelection],
    pub targets: &'a [DirectInstallTargetSpec],
}

/// Result of committing staged imports with optional immediate multi-target installation.
#[derive(Debug, Clone)]
pub(crate) struct CommitAndInstallOutcome {
    pub skills: Vec<SkillRecord>,
    pub install_outcomes: Vec<MultiTargetInstallOutcome>,
}

/// Input parameters for adopting a discovered client skill and installing it directly to other targets.
pub(crate) struct AdoptAndInstallRequest<'a> {
    pub source_path: &'a str,
    pub variant_note: Option<String>,
    pub targets: &'a [DirectInstallTargetSpec],
}

fn classify_install_error_code(err: &ZevanError) -> &'static str {
    let msg = err.to_string();
    if msg.contains("Git exclude")
        || msg.contains(".git/info/exclude")
        || msg.contains("info/exclude")
    {
        return "git_exclude_failed";
    }
    if msg.contains("tracked by Git") {
        return "git_tracked_conflict";
    }
    match err {
        ZevanError::NotFound(_) => "target_not_found",
        ZevanError::Conflict(_) => "install_conflict",
        ZevanError::Validation(_) => "install_validation_failed",
        _ => "install_failed",
    }
}

fn normalize_direct_target_id(kind: SkillTargetKind, raw_target_id: &str) -> String {
    let trimmed = raw_target_id.trim();
    match kind {
        SkillTargetKind::Shared => SHARED_TARGET_ID.to_string(),
        SkillTargetKind::Client => canonical_target_id(trimmed).to_string(),
        SkillTargetKind::Project => trimmed.to_string(),
    }
}

fn normalize_direct_client_id(kind: SkillTargetKind, raw_client_id: Option<&str>) -> String {
    match kind {
        SkillTargetKind::Shared | SkillTargetKind::Client => String::new(),
        SkillTargetKind::Project => {
            let trimmed = raw_client_id.map(str::trim).unwrap_or("");
            if trimmed.is_empty() {
                SHARED_TARGET_ID.to_string()
            } else {
                canonical_target_id(trimmed).to_string()
            }
        }
    }
}

fn resolve_target_display_name(
    ctx: SkillOpsContext<'_>,
    targets: &[ResolvedSkillTarget],
    spec: &DirectInstallTargetSpec,
) -> String {
    match spec.target_kind {
        SkillTargetKind::Project => {
            let trimmed = spec.target_id.trim();
            ctx.snapshot
                .projects
                .get(trimmed)
                .map(|p| p.data.display_name(trimmed).to_string())
                .unwrap_or_else(|| trimmed.to_string())
        }
        SkillTargetKind::Shared => targets
            .iter()
            .find(|t| t.id == SHARED_TARGET_ID)
            .map(|t| t.display_name.clone())
            .unwrap_or_else(|| SHARED_TARGET_ID.to_string()),
        SkillTargetKind::Client => {
            let canon = canonical_target_id(&spec.target_id);
            targets
                .iter()
                .find(|t| t.id == canon)
                .map(|t| t.display_name.clone())
                .unwrap_or_else(|| canon.to_string())
        }
    }
}

/// Installs an existing library skill across multiple targets, returning per-target outcomes for isolated retry.
pub(crate) fn install_skill_to_targets(
    ctx: SkillOpsContext<'_>,
    skill_id: &str,
    targets_spec: &[DirectInstallTargetSpec],
) -> ZevanResult<MultiTargetInstallOutcome> {
    install_skill_to_targets_inner(
        ctx,
        skill_id,
        targets_spec,
        false,
        &mut InstallBatch::default(),
    )
}

fn install_skill_to_targets_inner(
    ctx: SkillOpsContext<'_>,
    skill_id: &str,
    targets_spec: &[DirectInstallTargetSpec],
    created_library_copy: bool,
    batch: &mut InstallBatch,
) -> ZevanResult<MultiTargetInstallOutcome> {
    ctx.store.ensure_writable()?;
    let skill = ctx
        .store
        .get_skill(skill_id)?
        .ok_or_else(|| ZevanError::NotFound(format!("skill `{skill_id}` not found")))?;
    let all_targets = resolve_skill_targets(ctx.store, ctx.home_dir)?;

    let mut results = Vec::with_capacity(targets_spec.len());
    let mut succeeded_count = 0usize;
    let mut conflict_count = 0usize;
    let mut failed_count = 0usize;

    for spec in targets_spec {
        let target_name = resolve_target_display_name(ctx, &all_targets, spec);
        let dest_opt = resolve_install_destination(
            ctx.store,
            ctx.snapshot,
            ctx.home_dir,
            spec.target_kind,
            &spec.target_id,
            spec.target_client_id.as_deref(),
            &skill.dir_name,
        )
        .ok();
        let target_path_str = dest_opt.as_ref().map(|d| format_posix_path(&d.target_path));
        let norm_target_id = dest_opt
            .as_ref()
            .map(|d| d.norm_target_id.clone())
            .unwrap_or_else(|| normalize_direct_target_id(spec.target_kind, &spec.target_id));
        let norm_client_id = dest_opt
            .as_ref()
            .map(|d| d.norm_client_id.clone())
            .unwrap_or_else(|| {
                normalize_direct_client_id(spec.target_kind, spec.target_client_id.as_deref())
            });

        let outcome_res = batch.install(
            ctx,
            InstallSkillTargetInput {
                skill_id: skill.id.clone(),
                target_kind: spec.target_kind,
                target_id: spec.target_id.clone(),
                target_client_id: spec.target_client_id.clone(),
                mode: spec.mode,
                force_overwrite: spec.force_overwrite,
            },
        );

        let git_exclude_report = dest_opt.as_ref().and_then(|d| {
            d.project_root.as_deref().map(|root| {
                probe_project_git_exclude_state(root, &d.target_path, ctx.skills_cfg.git_exclude)
            })
        });

        match outcome_res {
            Ok(outcome) if outcome.ok => {
                succeeded_count += 1;
                results.push(PerTargetInstallResult {
                    target_kind: spec.target_kind,
                    target_id: norm_target_id,
                    target_client_id: norm_client_id,
                    target_name,
                    target_path: outcome
                        .install
                        .as_ref()
                        .map(|i| i.record.target_path.clone())
                        .or(target_path_str),
                    status: PerTargetInstallStatus::Installed,
                    install: outcome.install,
                    fallback_reason: outcome.fallback_reason,
                    conflict: None,
                    git_exclude_report,
                    error_code: None,
                    error_message: None,
                });
            }
            Ok(outcome) => {
                conflict_count += 1;
                results.push(PerTargetInstallResult {
                    target_kind: spec.target_kind,
                    target_id: norm_target_id,
                    target_client_id: norm_client_id,
                    target_name,
                    target_path: outcome
                        .conflict
                        .as_ref()
                        .map(|c| c.target_path.clone())
                        .or(target_path_str),
                    status: PerTargetInstallStatus::Conflict,
                    install: None,
                    fallback_reason: outcome.fallback_reason,
                    conflict: outcome.conflict,
                    git_exclude_report,
                    error_code: Some("install_conflict".into()),
                    error_message: None,
                });
            }
            Err(err) => {
                failed_count += 1;
                let code = classify_install_error_code(&err);
                let final_git_report = if code == "git_exclude_failed" {
                    Some(ProjectGitExcludeReport {
                        state: GitExcludeState::Failed,
                        show_local_only_hint: false,
                        exclude_file_path: git_exclude_report
                            .as_ref()
                            .and_then(|r| r.exclude_file_path.clone()),
                        exclude_pattern: git_exclude_report
                            .as_ref()
                            .and_then(|r| r.exclude_pattern.clone()),
                        failure_reason: Some(err.to_string()),
                    })
                } else {
                    git_exclude_report
                };
                results.push(PerTargetInstallResult {
                    target_kind: spec.target_kind,
                    target_id: norm_target_id,
                    target_client_id: norm_client_id,
                    target_name,
                    target_path: target_path_str,
                    status: PerTargetInstallStatus::Failed,
                    install: None,
                    fallback_reason: None,
                    conflict: None,
                    git_exclude_report: final_git_report,
                    error_code: Some(code.to_string()),
                    error_message: Some(err.to_string()),
                });
            }
        }
    }

    Ok(MultiTargetInstallOutcome {
        skill_id: skill.id,
        created_library_copy,
        results,
        succeeded_count,
        conflict_count,
        failed_count,
    })
}

/// Commits staged candidates to the library and immediately installs to any selected client or project targets.
pub(crate) fn commit_import_and_install(
    ctx: SkillOpsContext<'_>,
    req: CommitAndInstallRequest<'_>,
) -> ZevanResult<CommitAndInstallOutcome> {
    let created = commit_staged_skill_imports(
        ctx.store,
        ctx.store_dir,
        req.staging_cache,
        req.staging_id,
        req.selections,
    )?;
    if req.targets.is_empty() {
        return Ok(CommitAndInstallOutcome {
            skills: created,
            install_outcomes: Vec::new(),
        });
    }
    let mut install_outcomes = Vec::with_capacity(created.len());
    let mut batch = InstallBatch::default();
    for skill in &created {
        install_outcomes.push(install_skill_to_targets_inner(
            ctx,
            &skill.id,
            req.targets,
            true,
            &mut batch,
        )?);
    }
    Ok(CommitAndInstallOutcome {
        skills: created,
        install_outcomes,
    })
}

/// Adopts or reuses an identical library copy of a local client skill and installs it to selected targets.
pub(crate) fn adopt_and_install_to_targets(
    ctx: SkillOpsContext<'_>,
    req: AdoptAndInstallRequest<'_>,
) -> ZevanResult<MultiTargetInstallOutcome> {
    ctx.store.ensure_writable()?;
    let roots = build_scan_roots(ctx.store, ctx.snapshot, ctx.home_dir)?;
    let src_path = PathBuf::from(req.source_path);
    let (owner_root, real_dir_name) = find_owning_scan_root(&roots, &src_path)?;
    let src_tree = collect_skill_tree_sanitized(&src_path)?;

    // Match an existing library copy with identical directory name and content hash
    let existing_match = ctx.store.list_skills()?.into_iter().find(|lib| {
        if !same_dir_name(&lib.dir_name, &real_dir_name) {
            return false;
        }
        let lib_dir = resolve_skill_payload_dir(ctx.store_dir, &lib.id, &lib.dir_name);
        lib.content_hash == src_tree.content_hash && lib_dir.is_dir()
    });

    let (skill_id, created_library_copy) = if let Some(existing) = existing_match {
        (existing.id, false)
    } else {
        let admitted = admit_dir_into_library(
            ctx.store,
            ctx.store_dir,
            &src_path,
            AdmitLibrarySkillSpec {
                dir_name: real_dir_name,
                display_name: None,
                variant_note: req.variant_note,
                source_type: "adopted".to_string(),
                source_ref: Some(owner_root.target_id.clone()),
                source_subpath: None,
                source_commit: None,
                extra_tags: Vec::new(),
                version_note: Some(format!("Adopted from {}", owner_root.target_name)),
            },
        )?;
        (admitted.id, true)
    };

    install_skill_to_targets_inner(
        ctx,
        &skill_id,
        req.targets,
        created_library_copy,
        &mut InstallBatch::default(),
    )
}

#[cfg(test)]
mod tests {
    use std::fs;

    use indexmap::IndexMap;

    use super::*;
    use crate::{
        config::{AppConfig, ProjectManifest, VersionedDoc},
        skills::workbench::inspect_local_skills_dir,
    };

    fn make_snapshot(projects: Vec<(&str, &Path)>) -> ConfigSnapshot {
        let mut map = IndexMap::new();
        for (id, root) in projects {
            map.insert(
                id.to_string(),
                VersionedDoc {
                    data: ProjectManifest {
                        name: id.to_string(),
                        root: format_posix_path(root),
                        ..Default::default()
                    },
                    revision: "1".into(),
                },
            );
        }
        ConfigSnapshot {
            config: VersionedDoc {
                data: AppConfig::generate_default(),
                revision: "1".into(),
            },
            global: VersionedDoc {
                data: Default::default(),
                revision: "1".into(),
            },
            projects: map,
            reload_errors: Vec::new(),
            derived_cache: Default::default(),
        }
    }

    #[test]
    fn direct_install_supports_claude_to_codex_and_retry_without_duplicate_library_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");
        let claude_skill = home.join(".claude/skills/refactor");
        fs::create_dir_all(&claude_skill).unwrap();
        fs::write(
            claude_skill.join("SKILL.md"),
            "---\nname: refactor\n---\nBody\n",
        )
        .unwrap();

        let snap = make_snapshot(vec![]);
        let cfg = SkillsConfig::default();
        let ctx = SkillOpsContext {
            store: &store,
            snapshot: &snap,
            store_dir: &store_dir,
            skills_cfg: &cfg,
            home_dir: &home,
        };

        let first = adopt_and_install_to_targets(
            ctx,
            AdoptAndInstallRequest {
                source_path: &format_posix_path(&claude_skill),
                variant_note: None,
                targets: &[
                    DirectInstallTargetSpec {
                        target_kind: SkillTargetKind::Client,
                        target_id: "codex".into(),
                        target_client_id: None,
                        mode: Some(SkillInstallMode::Copy),
                        force_overwrite: false,
                    },
                    DirectInstallTargetSpec {
                        target_kind: SkillTargetKind::Client,
                        target_id: "missing-client".into(),
                        target_client_id: None,
                        mode: Some(SkillInstallMode::Copy),
                        force_overwrite: false,
                    },
                ],
            },
        )
        .unwrap();

        assert!(first.created_library_copy);
        assert_eq!(first.succeeded_count, 1);
        assert_eq!(first.failed_count, 1);
        assert_eq!(first.results[0].status, PerTargetInstallStatus::Installed);
        assert_eq!(first.results[1].status, PerTargetInstallStatus::Failed);
        assert!(home.join(".codex/skills/refactor/SKILL.md").is_file());
        assert!(claude_skill.join("SKILL.md").is_file());
        assert_eq!(store.list_skills().unwrap().len(), 1);

        let second = adopt_and_install_to_targets(
            ctx,
            AdoptAndInstallRequest {
                source_path: &format_posix_path(&claude_skill),
                variant_note: None,
                targets: &[DirectInstallTargetSpec {
                    target_kind: SkillTargetKind::Client,
                    target_id: "cursor".into(),
                    target_client_id: None,
                    mode: Some(SkillInstallMode::Copy),
                    force_overwrite: false,
                }],
            },
        )
        .unwrap();
        assert!(!second.created_library_copy);
        assert_eq!(second.skill_id, first.skill_id);
        assert_eq!(second.succeeded_count, 1);
        assert_eq!(store.list_skills().unwrap().len(), 1);

        let local_src = tmp.path().join("local-import/solo");
        fs::create_dir_all(&local_src).unwrap();
        fs::write(local_src.join("SKILL.md"), "---\nname: solo\n---\nSolo\n").unwrap();
        let cache = SkillImportStagingCache::default();
        let staged = inspect_local_skills_dir(
            &cache,
            &tmp.path().join("staging"),
            &format_posix_path(&local_src),
        )
        .unwrap();
        let lib_only = commit_import_and_install(
            ctx,
            CommitAndInstallRequest {
                staging_cache: &cache,
                staging_id: &staged.staging_id,
                selections: &[CommitImportSelection {
                    subpath: staged.candidates[0].subpath.clone(),
                    dir_name_override: None,
                    variant_note: None,
                    extra_tags: Vec::new(),
                }],
                targets: &[],
            },
        )
        .unwrap();
        assert_eq!(lib_only.skills.len(), 1);
        assert!(lib_only.install_outcomes.is_empty());

        let existing_id = &lib_only.skills[0].id;
        let conflict_dir = home.join(".claude/skills/solo");
        fs::create_dir_all(&conflict_dir).unwrap();
        fs::write(
            conflict_dir.join("SKILL.md"),
            "---\nname: solo\n---\nOther\n",
        )
        .unwrap();
        let bad_proj = tmp.path().join("bad-git-proj");
        fs::create_dir_all(bad_proj.join(".git/info/exclude")).unwrap();
        let snap_proj = make_snapshot(vec![("bad", &bad_proj)]);
        let ctx_proj = SkillOpsContext {
            store: &store,
            snapshot: &snap_proj,
            store_dir: &store_dir,
            skills_cfg: &cfg,
            home_dir: &home,
        };
        let multi = install_skill_to_targets(
            ctx_proj,
            existing_id,
            &[
                DirectInstallTargetSpec {
                    target_kind: SkillTargetKind::Client,
                    target_id: "claude-code".into(),
                    target_client_id: None,
                    mode: Some(SkillInstallMode::Copy),
                    force_overwrite: false,
                },
                DirectInstallTargetSpec {
                    target_kind: SkillTargetKind::Project,
                    target_id: "bad".into(),
                    target_client_id: None,
                    mode: Some(SkillInstallMode::Copy),
                    force_overwrite: false,
                },
            ],
        )
        .unwrap();
        assert_eq!(multi.conflict_count, 1);
        assert_eq!(multi.failed_count, 1);
        assert_eq!(multi.results[0].status, PerTargetInstallStatus::Conflict);
        assert_eq!(multi.results[1].status, PerTargetInstallStatus::Failed);
        assert_eq!(
            multi.results[1]
                .git_exclude_report
                .as_ref()
                .map(|r| r.state),
            Some(GitExcludeState::Failed)
        );
        assert!(
            !multi.results[1]
                .git_exclude_report
                .as_ref()
                .unwrap()
                .show_local_only_hint
        );
    }

    #[test]
    fn direct_install_normalizes_target_and_client_ids_across_all_outcomes() {
        let tmp = tempfile::tempdir().unwrap();
        let store = ZevanStore::open(&tmp.path().join("zevan.db")).unwrap();
        let store_dir = tmp.path().join("store");
        let home = tmp.path().join("home");
        let repo_root = tmp.path().join("repo");
        fs::create_dir_all(&repo_root).unwrap();

        let claude_skill = home.join(".claude/skills/norm-skill");
        fs::create_dir_all(&claude_skill).unwrap();
        fs::write(
            claude_skill.join("SKILL.md"),
            "---\nname: norm-skill\n---\nBody\n",
        )
        .unwrap();

        let snap = make_snapshot(vec![("repo", &repo_root)]);
        let cfg = SkillsConfig::default();
        let ctx = SkillOpsContext {
            store: &store,
            snapshot: &snap,
            store_dir: &store_dir,
            skills_cfg: &cfg,
            home_dir: &home,
        };

        let out = adopt_and_install_to_targets(
            ctx,
            AdoptAndInstallRequest {
                source_path: &format_posix_path(&claude_skill),
                variant_note: None,
                targets: &[
                    DirectInstallTargetSpec {
                        target_kind: SkillTargetKind::Client,
                        target_id: " copilot ".into(),
                        target_client_id: Some("copilot".into()),
                        mode: Some(SkillInstallMode::Copy),
                        force_overwrite: false,
                    },
                    DirectInstallTargetSpec {
                        target_kind: SkillTargetKind::Client,
                        target_id: " missing-client ".into(),
                        target_client_id: Some("codex".into()),
                        mode: Some(SkillInstallMode::Copy),
                        force_overwrite: false,
                    },
                    DirectInstallTargetSpec {
                        target_kind: SkillTargetKind::Shared,
                        target_id: "  shared  ".into(),
                        target_client_id: Some("claude-code".into()),
                        mode: Some(SkillInstallMode::Copy),
                        force_overwrite: false,
                    },
                    DirectInstallTargetSpec {
                        target_kind: SkillTargetKind::Project,
                        target_id: " repo ".into(),
                        target_client_id: Some(" copilot ".into()),
                        mode: Some(SkillInstallMode::Copy),
                        force_overwrite: false,
                    },
                    DirectInstallTargetSpec {
                        target_kind: SkillTargetKind::Project,
                        target_id: " missing-repo ".into(),
                        target_client_id: Some(" copilot ".into()),
                        mode: Some(SkillInstallMode::Copy),
                        force_overwrite: false,
                    },
                    DirectInstallTargetSpec {
                        target_kind: SkillTargetKind::Project,
                        target_id: " missing-repo-default ".into(),
                        target_client_id: None,
                        mode: Some(SkillInstallMode::Copy),
                        force_overwrite: false,
                    },
                ],
            },
        )
        .unwrap();

        assert_eq!(out.succeeded_count, 3);
        assert_eq!(out.failed_count, 3);
        assert_eq!(out.results[0].target_id, "vscode");
        assert_eq!(out.results[0].target_client_id, "");
        assert_eq!(out.results[1].target_id, "missing-client");
        assert_eq!(out.results[1].target_client_id, "");
        assert_eq!(out.results[2].target_id, "shared");
        assert_eq!(out.results[2].target_client_id, "");
        assert_eq!(out.results[3].target_id, "repo");
        assert_eq!(out.results[3].target_client_id, "vscode");
        assert_eq!(out.results[4].target_id, "missing-repo");
        assert_eq!(out.results[4].target_client_id, "vscode");
        assert_eq!(out.results[5].target_id, "missing-repo-default");
        assert_eq!(out.results[5].target_client_id, "shared");
    }
}
