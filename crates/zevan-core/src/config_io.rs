//! 配置文件版本化读写、高版本只读拦截、备份滚动与原子落盘

use std::{
    fs,
    path::{Path, PathBuf},
};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::{
    config::{
        CURRENT_CONFIG_SCHEMA_VERSION, CURRENT_GLOBAL_SCHEMA_VERSION,
        CURRENT_PROJECT_SCHEMA_VERSION, SchemaMigrationFn,
    },
    error::{ZevanError, ZevanResult},
    secret::sha256_hex,
};

const MAX_BACKUPS_PER_FILE: usize = 20;

/// 校验修订号、保留 20 份备份并原子写回配置
pub fn save_versioned_json<T: Serialize>(
    target: &Path,
    backups_dir: &Path,
    backup_prefix: &str,
    expected_revision: Option<&str>,
    value: &T,
) -> ZevanResult<String> {
    if target.exists() {
        let current_bytes = fs::read(target)?;
        check_disk_schema_writable(target, &current_bytes)?;
        let current_rev = sha256_hex(&current_bytes);
        if let Some(expected) = expected_revision
            && expected != current_rev
        {
            return Err(ZevanError::RevisionConflict);
        }
        create_backup(backups_dir, backup_prefix, &current_bytes)?;
    } else if expected_revision.is_some() {
        return Err(ZevanError::RevisionConflict);
    }

    let mut serialized = serde_json::to_vec_pretty(value)?;
    serialized.push(b'\n');
    atomic_write(target, &serialized)?;
    Ok(sha256_hex(&serialized))
}

/// 重命名并保存项目配置文件
pub(crate) fn rename_and_save_project_json<T: Serialize>(
    old_target: &Path,
    new_target: &Path,
    backups_dir: &Path,
    old_project_id: &str,
    new_project_id: &str,
    expected_revision: Option<&str>,
    value: &T,
) -> ZevanResult<String> {
    if !old_target.exists() {
        return Err(ZevanError::NotFound(format!(
            "项目 `{old_project_id}` 不存在"
        )));
    }
    let current_bytes = fs::read(old_target)?;
    check_disk_schema_writable(old_target, &current_bytes)?;
    let current_rev = sha256_hex(&current_bytes);
    if let Some(expected) = expected_revision
        && expected != current_rev
    {
        return Err(ZevanError::RevisionConflict);
    }

    let case_only_rename =
        old_project_id != new_project_id && old_project_id.eq_ignore_ascii_case(new_project_id);
    if !case_only_rename && new_target.exists() {
        return Err(ZevanError::Conflict(format!(
            "项目 ID `{new_project_id}` 已存在"
        )));
    }

    create_backup(
        backups_dir,
        &format!("projects_{old_project_id}"),
        &current_bytes,
    )?;

    let mut serialized = serde_json::to_vec_pretty(value)?;
    serialized.push(b'\n');
    let new_rev = sha256_hex(&serialized);

    if let Some(parent) = new_target.parent() {
        fs::create_dir_all(parent)?;
    }

    // 临时文件名含 `.tmp.`，配置监听器据此忽略
    let new_tmp = new_target.with_file_name(format!(
        ".{new_project_id}.rename.tmp.{}",
        uuid::Uuid::new_v4()
    ));
    write_private_new_file(&new_tmp, &serialized, None)?;

    if case_only_rename {
        let old_staging = old_target.with_file_name(format!(
            ".{old_project_id}.old.tmp.{}",
            uuid::Uuid::new_v4()
        ));
        if let Err(err) = fs::rename(old_target, &old_staging) {
            let _ = fs::remove_file(&new_tmp);
            return Err(err.into());
        }
        if let Err(err) = fs::rename(&new_tmp, new_target) {
            let _ = fs::rename(&old_staging, old_target);
            let _ = fs::remove_file(&new_tmp);
            return Err(err.into());
        }
        let _ = fs::remove_file(&old_staging);
    } else {
        if let Err(err) = fs::rename(&new_tmp, new_target) {
            let _ = fs::remove_file(&new_tmp);
            return Err(err.into());
        }
        if let Err(err) = fs::remove_file(old_target) {
            let _ = fs::remove_file(new_target);
            return Err(err.into());
        }
    }

    Ok(new_rev)
}

/// 校验修订号与版本闸并备份删除项目配置文件
pub(crate) fn delete_project_file(
    target: &Path,
    backups_dir: &Path,
    project_id: &str,
    expected_revision: Option<&str>,
) -> ZevanResult<()> {
    if !target.exists() {
        return Err(ZevanError::NotFound(format!("项目 `{project_id}` 不存在")));
    }
    let current_bytes = fs::read(target)?;
    check_disk_schema_writable(target, &current_bytes)?;
    let current_rev = sha256_hex(&current_bytes);
    if let Some(expected) = expected_revision
        && expected != current_rev
    {
        return Err(ZevanError::RevisionConflict);
    }
    create_backup(
        backups_dir,
        &format!("projects_{project_id}"),
        &current_bytes,
    )?;
    fs::remove_file(target)?;
    Ok(())
}

/// 读取 JSON 对象顶层 schemaVersion，字段缺失按 1 处理
pub(crate) fn extract_schema_version(raw: &serde_json::Value, path: &Path) -> ZevanResult<u32> {
    let Some(obj) = raw.as_object() else {
        return Err(ZevanError::Validation(format!(
            "配置文件根节点必须为 JSON 对象 ({})",
            path.display()
        )));
    };
    match obj.get("schemaVersion") {
        None | Some(serde_json::Value::Null) => Ok(1),
        Some(val) => {
            let Some(n) = val.as_u64() else {
                return Err(ZevanError::Validation(format!(
                    "配置文件 schemaVersion 必须为正整数 ({})",
                    path.display()
                )));
            };
            let ver = u32::try_from(n).map_err(|_| {
                ZevanError::Validation(format!("配置文件 schemaVersion 越界 ({})", path.display()))
            })?;
            if ver == 0 {
                return Err(ZevanError::Validation(format!(
                    "配置文件 schemaVersion 必须大于 0 ({})",
                    path.display()
                )));
            }
            Ok(ver)
        }
    }
}

/// 拦截对高于当前支持版本配置文件的写回操作
fn check_disk_schema_writable(target: &Path, bytes: &[u8]) -> ZevanResult<()> {
    let file_name = target.file_name().and_then(|s| s.to_str());
    let is_project_file = target
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|s| s.to_str())
        == Some("projects")
        && target.extension().and_then(|s| s.to_str()) == Some("json");
    let (max_ver, display_label) = match file_name {
        Some("config.json") => (CURRENT_CONFIG_SCHEMA_VERSION, "config.json".to_string()),
        Some("global.json") => (CURRENT_GLOBAL_SCHEMA_VERSION, "global.json".to_string()),
        Some(name) if is_project_file => {
            (CURRENT_PROJECT_SCHEMA_VERSION, format!("projects/{name}"))
        }
        _ => return Ok(()),
    };
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Ok(());
    };
    let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let Ok(raw) = serde_json::from_str::<serde_json::Value>(without_bom) else {
        return Ok(());
    };
    if let Ok(disk_ver) = extract_schema_version(&raw, target)
        && disk_ver > max_ver
    {
        return Err(ZevanError::ConfigNewerVersion(format!(
            "{display_label} 版本 v{disk_ver} 高于当前程序支持版本 v{max_ver}"
        )));
    }
    Ok(())
}

/// 按目标版本顺序执行 JSON 值迁移并写回目标 schemaVersion
pub(crate) fn run_value_migrations(
    raw: &mut serde_json::Value,
    version: u32,
    current_version: u32,
    migrations: &[SchemaMigrationFn],
) {
    if version >= 1 && version < current_version {
        for ver in version..current_version {
            if let Some(step) = migrations.get((ver - 1) as usize) {
                step(raw);
            }
        }
        if let Some(obj) = raw.as_object_mut() {
            obj.insert(
                "schemaVersion".to_string(),
                serde_json::Value::Number(serde_json::Number::from(current_version)),
            );
        }
    }
}

/// 按 schemaVersion 依次执行迁移并反序列化配置对象
pub(crate) fn apply_schema_migrations(
    raw: &mut serde_json::Value,
    path: &Path,
    current_version: u32,
    migrations: &[SchemaMigrationFn],
) -> ZevanResult<u32> {
    let version = extract_schema_version(raw, path)?;
    if version < current_version {
        run_value_migrations(raw, version, current_version, migrations);
    } else if version > current_version {
        tracing::warn!(
            path = %path.display(),
            file_version = version,
            supported_version = current_version,
            "配置文件版本高于当前程序支持版本，将以只读保护模式运行并拒绝保存"
        );
    }
    Ok(version)
}

/// 读取并按需迁移带 schemaVersion 的 JSON 配置文件
pub(crate) fn read_schema_versioned_json<T: for<'de> Deserialize<'de>>(
    path: &Path,
    current_version: u32,
    migrations: &[SchemaMigrationFn],
) -> ZevanResult<(T, String)> {
    let bytes = fs::read(path)?;
    let rev = sha256_hex(&bytes);
    let text = std::str::from_utf8(&bytes).map_err(|e| {
        ZevanError::Validation(format!("文件不是合法 UTF-8 ({}): {e}", path.display()))
    })?;
    let without_bom = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut raw: serde_json::Value = serde_json::from_str(without_bom).map_err(|e| {
        ZevanError::Validation(format!("解析配置文件失败 ({}): {e}", path.display()))
    })?;
    apply_schema_migrations(&mut raw, path, current_version, migrations)?;
    let parsed: T = serde_json::from_value(raw).map_err(|e| {
        ZevanError::Validation(format!("解析配置文件失败 ({}): {e}", path.display()))
    })?;
    Ok((parsed, rev))
}

/// 解析原子写入最终文件路径
fn resolve_atomic_write_target(target: &Path) -> ZevanResult<PathBuf> {
    let mut current = target.to_path_buf();
    for _ in 0..16 {
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                if let Ok(canonical) = fs::canonicalize(&current) {
                    return Ok(canonical);
                }
                let link_target = fs::read_link(&current)?;
                current = if link_target.is_absolute() {
                    link_target
                } else if let Some(parent) = current.parent() {
                    parent.join(link_target)
                } else {
                    link_target
                };
            }
            Ok(_) => return Ok(current),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(current),
            Err(err) => return Err(err.into()),
        }
    }
    Err(ZevanError::Validation(format!(
        "目标路径存在过深或循环符号链接: {}",
        target.display()
    )))
}

/// 以私密权限创建新文件并同步落盘
fn write_private_new_file(path: &Path, bytes: &[u8], final_mode: Option<u32>) -> ZevanResult<()> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;

    let write_res: std::io::Result<()> = (|| {
        use std::io::Write;
        file.write_all(bytes)?;
        file.sync_all()?;
        #[cfg(unix)]
        if let Some(mode) = final_mode {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(mode))?;
        }
        #[cfg(not(unix))]
        let _ = final_mode;
        Ok(())
    })();
    drop(file);

    if let Err(err) = write_res {
        let _ = fs::remove_file(path);
        return Err(err.into());
    }
    Ok(())
}

/// 原子写入文件内容并同步落盘
pub(crate) fn atomic_write(target: &Path, bytes: &[u8]) -> ZevanResult<()> {
    let effective_target = resolve_atomic_write_target(target)?;
    if let Some(parent) = effective_target.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }

    #[cfg(unix)]
    let target_mode: Option<u32> = {
        use std::os::unix::fs::PermissionsExt;
        Some(match fs::metadata(&effective_target) {
            Ok(meta) => meta.permissions().mode() & 0o7777,
            Err(_) => 0o600,
        })
    };
    #[cfg(not(unix))]
    let target_mode: Option<u32> = None;

    let tmp_name = format!(
        ".{}.tmp.{}",
        effective_target
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("config"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = effective_target.with_file_name(tmp_name);

    write_private_new_file(&tmp_path, bytes, target_mode)?;

    if let Err(err) = fs::rename(&tmp_path, &effective_target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }
    Ok(())
}

fn create_backup(backups_dir: &Path, prefix: &str, content: &[u8]) -> ZevanResult<()> {
    fs::create_dir_all(backups_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(backups_dir, fs::Permissions::from_mode(0o700));
    }
    let ts = Utc::now().format("%Y%m%dT%H%M%S%.3fZ");
    let file_name = format!("{prefix}.{ts}.json");
    atomic_write(&backups_dir.join(file_name), content)?;

    // 每个逻辑文件只保留最近 20 份备份
    let match_prefix = format!("{prefix}.");
    let mut matched: Vec<PathBuf> = fs::read_dir(backups_dir)?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.starts_with(&match_prefix) && n.ends_with(".json"))
        })
        .collect();
    matched.sort();
    if matched.len() > MAX_BACKUPS_PER_FILE {
        let remove_count = matched.len() - MAX_BACKUPS_PER_FILE;
        for old in matched.into_iter().take(remove_count) {
            let _ = fs::remove_file(old);
        }
    }
    Ok(())
}
