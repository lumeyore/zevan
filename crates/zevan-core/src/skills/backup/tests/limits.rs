use super::*;

use crate::skills::{
    fs_util::measure_skill_uncompressed_bytes, workbench::create_blank_library_skill,
};

#[test]
fn skills_backup_limits_derivation_scales_archive_and_file_caps() {
    let min = SkillsBackupLimits::from_remote_config(50, Some(0));
    assert_eq!(min.max_archive_decoded_bytes, 49 * 768 * 1024);
    assert_eq!(min.archive.max_uncompressed_bytes, 100 * 1024 * 1024);
    assert_eq!(min.archive.max_entries, 5_000);
    assert_eq!(min.archive.max_single_file_bytes, 25 * 1024 * 1024);
    assert_eq!(min.skip_skill_over_mb, None);

    let default_128 = SkillsBackupLimits::from_remote_config(128, Some(20));
    assert_eq!(default_128.max_archive_decoded_bytes, 127 * 768 * 1024);
    assert_eq!(
        default_128.archive.max_uncompressed_bytes,
        256 * 1024 * 1024
    );
    assert_eq!(default_128.archive.max_entries, 10_000);
    assert_eq!(default_128.archive.max_single_file_bytes, 64 * 1024 * 1024);
    assert_eq!(default_128.skip_skill_over_mb, Some(20));

    let max_512 = SkillsBackupLimits::from_remote_config(512, Some(50));
    assert_eq!(max_512.max_archive_decoded_bytes, 511 * 768 * 1024);
    assert_eq!(max_512.archive.max_uncompressed_bytes, 1024 * 1024 * 1024);
    assert_eq!(max_512.archive.max_entries, 20_000);
    assert_eq!(max_512.archive.max_single_file_bytes, 64 * 1024 * 1024);
    assert_eq!(max_512.skip_skill_over_mb, Some(50));
}

#[test]
fn export_with_limits_skips_oversized_skills_and_packs_smaller_ones() {
    let dir = tempfile::tempdir().unwrap();
    let src_store = ZevanStore::open(&dir.path().join("src.db")).unwrap();
    let src_dir = dir.path().join("src-skills");

    let small = create_blank_library_skill(
        &src_store,
        &src_dir,
        "small-skill",
        None,
        None,
        "Small",
        &[],
    )
    .unwrap();
    let big = create_blank_library_skill(&src_store, &src_dir, "big-skill", None, None, "Big", &[])
        .unwrap();

    // Write a 2 MiB asset to big-skill and ignored junk inside small-skill
    let big_payload = resolve_skill_payload_dir(&src_dir, &big.id, &big.dir_name);
    let big_file = fs::File::create(big_payload.join("weights.bin")).unwrap();
    big_file.set_len(2 * 1024 * 1024).unwrap();

    let small_payload = resolve_skill_payload_dir(&src_dir, &small.id, &small.dir_name);
    fs::create_dir_all(small_payload.join("node_modules")).unwrap();
    let ignored_file = fs::File::create(small_payload.join("node_modules/ignored.bin")).unwrap();
    ignored_file.set_len(3 * 1024 * 1024).unwrap();
    let junk_file = fs::File::create(small_payload.join(".DS_Store")).unwrap();
    junk_file.set_len(2 * 1024 * 1024).unwrap();

    let small_measured = measure_skill_uncompressed_bytes(&small_payload).unwrap();
    assert!(
        small_measured < 1024 * 1024,
        "ignored dirs and junk files must not count toward measured size: {small_measured}"
    );
    let big_measured = measure_skill_uncompressed_bytes(&big_payload).unwrap();
    assert!(big_measured > 2 * 1024 * 1024);

    let limits = SkillsBackupLimits::from_remote_config(128, Some(1));
    let outcome = export_skills_bundle_with_limits(&src_store, &src_dir, limits).unwrap();
    assert_eq!(outcome.bundle.skills.len(), 1);
    assert_eq!(outcome.bundle.skills[0].id, small.id);
    assert_eq!(outcome.skipped_skills.len(), 1);
    assert_eq!(outcome.skipped_skills[0].id, big.id);
    assert_eq!(outcome.skipped_skills[0].dir_name, big.dir_name);
    assert_eq!(outcome.skipped_skills[0].size_bytes, big_measured);

    // Restoring the resulting bundle imports only small-skill cleanly
    let dst_store = ZevanStore::open(&dir.path().join("dst.db")).unwrap();
    let dst_dir = dir.path().join("dst-skills");
    let prepared =
        prepare_skills_import_with_limits(Some(&outcome.bundle), BackupMode::Merge, limits)
            .unwrap()
            .unwrap();
    let bucket = prepared.commit(&dst_store, &dst_dir).unwrap();
    assert_eq!(bucket.added.len(), 1);
    assert!(dst_store.get_skill(&small.id).unwrap().is_some());
    assert!(dst_store.get_skill(&big.id).unwrap().is_none());
}

#[test]
fn raised_single_file_limit_round_trips_asset_above_default_16_mib_cap() {
    let dir = tempfile::tempdir().unwrap();
    let src_store = ZevanStore::open(&dir.path().join("src.db")).unwrap();
    let src_dir = dir.path().join("src-skills");

    let skill = create_blank_library_skill(
        &src_store,
        &src_dir,
        "large-asset-skill",
        None,
        None,
        "Has 18 MiB asset",
        &[],
    )
    .unwrap();
    let payload_dir = resolve_skill_payload_dir(&src_dir, &skill.id, &skill.dir_name);
    let asset_size = 18 * 1024 * 1024;
    let asset_path = payload_dir.join("model.bin");
    // Use zero-filled file so DEFLATE compresses tightly while uncompressed size exceeds 16 MiB
    let file = fs::File::create(&asset_path).unwrap();
    file.set_len(asset_size).unwrap();

    // Default 16 MiB single-file limit must still reject this skill
    assert!(export_skills_bundle(&src_store, &src_dir).is_err());

    // Raised 128 MB upload limit grants a 64 MiB single-file limit for both export and restore
    let limits = SkillsBackupLimits::from_remote_config(128, None);
    let outcome = export_skills_bundle_with_limits(&src_store, &src_dir, limits).unwrap();
    assert!(outcome.skipped_skills.is_empty());
    assert_eq!(outcome.bundle.skills.len(), 1);

    let dst_store = ZevanStore::open(&dir.path().join("dst.db")).unwrap();
    let dst_dir = dir.path().join("dst-skills");
    let prepared =
        prepare_skills_import_with_limits(Some(&outcome.bundle), BackupMode::Overwrite, limits)
            .unwrap()
            .unwrap();
    let bucket = prepared.commit(&dst_store, &dst_dir).unwrap();
    assert_eq!(bucket.added.len(), 1);

    let restored_asset =
        resolve_skill_payload_dir(&dst_dir, &skill.id, &skill.dir_name).join("model.bin");
    assert_eq!(fs::metadata(&restored_asset).unwrap().len(), asset_size);

    // Overwriting an existing skill that already holds an 18 MiB asset also succeeds cleanly
    let prepared_overwrite =
        prepare_skills_import_with_limits(Some(&outcome.bundle), BackupMode::Overwrite, limits)
            .unwrap()
            .unwrap();
    let overwrite_bucket = prepared_overwrite.commit(&dst_store, &dst_dir).unwrap();
    assert_eq!(overwrite_bucket.overwritten.len(), 1);
    assert_eq!(fs::metadata(&restored_asset).unwrap().len(), asset_size);
}
