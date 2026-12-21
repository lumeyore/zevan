//! Shared admission for lightweight project totals and detailed entries.
use super::*;

pub(super) fn admit(
    item: &fs::DirEntry,
    resolved_root: &Path,
    indexes: &ScanIndexes<'_>,
) -> Option<(String, PathBuf, bool, Option<PathBuf>)> {
    let dir_name = item.file_name().to_string_lossy().to_string();
    if dir_name.starts_with('.') {
        return None;
    }
    let path = item.path();
    let is_link = is_link_entry(&path);
    if !is_link && !path.is_dir() {
        return None;
    }
    let canon_link_target = if is_link {
        fs::canonicalize(&path).ok()
    } else {
        None
    };
    let is_dangling_link = is_link && canon_link_target.is_none();
    let has_skill_md = !is_dangling_link && has_skill_md_fast(&path);
    if !has_skill_md
        && !is_dangling_link
        && indexes
            .installs_for_slot(Some(resolved_root), &path, &dir_name)
            .is_empty()
    {
        return None;
    }

    Some((dir_name, path, is_link, canon_link_target))
}

pub(crate) fn project_skill_counts(
    store: &ZevanStore,
    snapshot: &ConfigSnapshot,
    home: &Path,
    store_dir: &Path,
) -> ZevanResult<HashMap<String, Option<usize>>> {
    let targets = resolve_skill_targets(store, home)?;
    let installs = store.list_all_skill_installs()?;
    let indexes = ScanIndexes::build(&[], &installs, store_dir);
    let mut totals: HashMap<_, _> = snapshot
        .projects
        .keys()
        .map(|id| (id.clone(), Some(0usize)))
        .collect();
    let mut cache = HashMap::new();
    for root in build_project_roots_from_targets(&targets, snapshot, None) {
        let resolved = resolve_parent_symlinks(&root.root_dir);
        let count = *cache.entry(resolved.clone()).or_insert_with(|| {
            let entries = match fs::read_dir(&root.root_dir) {
                Ok(v) => v,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(0),
                Err(_) => return None,
            };
            let mut n = 0;
            for item in entries {
                if admit(&item.ok()?, &resolved, &indexes).is_some() {
                    n += 1;
                }
            }
            Some(n)
        });
        if let Some(total) = totals.get_mut(&root.target_id) {
            *total = total.zip(count).map(|(a, b)| a + b);
        }
    }
    Ok(totals)
}
