//! HTTP admin handlers for global skill version snapshot statistics and one-click purge.

use std::{sync::Arc, time::Duration};

use axum::{Json, extract::State, response::IntoResponse};

use crate::{
    error::ZevanResult,
    skills::versions::{gc_orphan_skill_blobs_with_grace_stats, measure_skill_blobs_bytes},
    state::{GatewayEvent, GatewayState},
    store::now_unix_secs,
};

use super::{super::dto, build_skill_ctx, complete_write, run_blocking};

/// Returns global historical snapshot counts and deduplicated disk usage across SQLite and `.blobs/`.
pub(super) async fn get_skill_version_stats(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    let _skill_guard = state.read_skill_storage().await;
    let ctx = build_skill_ctx(&state);
    let store = Arc::clone(&state.store);
    let resp = run_blocking(move || {
        let (total_versions, skill_count, db_bytes) = store.skill_version_stats()?;
        let blobs_bytes = measure_skill_blobs_bytes(&ctx.store_dir);
        let total_bytes = blobs_bytes.saturating_add(db_bytes);
        Ok(dto::SkillVersionStatsResponse {
            total_versions,
            skill_count,
            total_bytes,
            blobs_bytes,
            db_bytes,
        })
    })
    .await?;
    Ok(Json(resp))
}

/// Transactionally purges all historical skill snapshots and unreferenced `.blobs/` files without touching live skills.
pub(super) async fn clear_all_skill_versions(
    State(state): State<Arc<GatewayState>>,
) -> ZevanResult<impl IntoResponse> {
    complete_write(async move {
        let _skill_guard = state.write_skill_storage().await;
        let ctx = build_skill_ctx(&state);
        ctx.snapshot.ensure_writable()?;
        let store = Arc::clone(&state.store);
        let resp = run_blocking(move || {
            let (deleted_versions, freed_db_bytes) = store.clear_all_skill_versions()?;
            let (removed_blobs, freed_blob_bytes) =
                gc_orphan_skill_blobs_with_grace_stats(&store, &ctx.store_dir, Duration::ZERO)?;
            let freed_bytes = freed_blob_bytes.saturating_add(freed_db_bytes);
            Ok(dto::ClearSkillVersionsResponse {
                ok: true,
                deleted_versions,
                removed_blobs,
                freed_bytes,
            })
        })
        .await?;
        let _ = state.event_tx.send(GatewayEvent::SkillsChanged {
            ts: now_unix_secs(),
        });
        Ok(Json(resp))
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::fs;

    use axum::{
        body::{Body, to_bytes},
        http::{Method, Request, StatusCode},
    };
    use serde_json::{Value, json};
    use tower::ServiceExt;

    use crate::{
        api::admin_api_routes,
        config::DataPaths,
        skills::{
            fs_util::{hash_skill_file_bytes, resolve_skill_payload_dir, store_blobs_dir},
            versions::{record_pre_update_snapshot, save_library_skill_file},
            workbench::create_blank_library_skill,
        },
        state::{GatewayEvent, GatewayState},
        store::SkillInstallRecord,
    };

    async fn send_json(
        app: &axum::Router,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut req = Request::builder().method(method).uri(uri);
        let body = if let Some(val) = body {
            req = req.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&val).expect("serialize request"))
        } else {
            Body::empty()
        };
        let resp = app
            .clone()
            .oneshot(req.body(body).expect("build request"))
            .await
            .expect("send request");
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX)
            .await
            .expect("read body");
        let parsed = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, parsed)
    }

    #[tokio::test]
    async fn stats_and_delete_all_skill_versions_route_correctly_and_preserve_live_skills() {
        let temp = tempfile::tempdir().expect("tempdir");
        let paths = DataPaths::from_root(temp.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths.clone(), None).expect("init");
        let app = admin_api_routes().with_state(state.clone());

        // Empty library reports all zeros
        let (status, empty_stats) =
            send_json(&app, Method::GET, "/skills/versions/stats", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(empty_stats["totalVersions"], 0);
        assert_eq!(empty_stats["skillCount"], 0);
        assert_eq!(empty_stats["totalBytes"], 0);
        assert_eq!(empty_stats["blobsBytes"], 0);
        assert_eq!(empty_stats["dbBytes"], 0);

        // Create two skills with tags, installs, edits, and external binary blobs
        let alpha = create_blank_library_skill(
            &state.store,
            &paths.skills_dir,
            "alpha",
            None,
            None,
            "Alpha V1",
            &["writing".into()],
        )
        .expect("create alpha");
        let beta = create_blank_library_skill(
            &state.store,
            &paths.skills_dir,
            "beta",
            None,
            None,
            "Beta V1",
            &[],
        )
        .expect("create beta");

        state
            .store
            .upsert_skill_install(&SkillInstallRecord {
                id: "inst_alpha".into(),
                skill_id: alpha.id.clone(),
                target_kind: "shared".into(),
                target_id: "shared".into(),
                target_client_id: String::new(),
                target_path: temp.path().join("shared/alpha").to_string_lossy().into(),
                mode: "copy".into(),
                fallback_reason: None,
                content_hash: alpha.content_hash.clone(),
                installed_at: 100,
            })
            .expect("insert install");

        let alpha_dir = resolve_skill_payload_dir(&paths.skills_dir, &alpha.id, &alpha.dir_name);
        let beta_dir = resolve_skill_payload_dir(&paths.skills_dir, &beta.id, &beta.dir_name);
        let bin_a = vec![0u8, 1, 2, 3, 4, 5, 6, 7, 8, 9];
        let bin_b = vec![0u8; 4096];
        fs::write(alpha_dir.join("asset-a.bin"), &bin_a).expect("write bin_a");
        fs::write(beta_dir.join("asset-b.bin"), &bin_b).expect("write bin_b");

        save_library_skill_file(
            &state.store,
            &paths.skills_dir,
            &alpha.id,
            "SKILL.md",
            "---\nname: alpha\ndescription: Alpha V2\n---\nLive Alpha\n",
            false,
            None,
        )
        .expect("edit alpha");
        save_library_skill_file(
            &state.store,
            &paths.skills_dir,
            &beta.id,
            "SKILL.md",
            "---\nname: beta\ndescription: Beta V2\n---\nLive Beta\n",
            false,
            None,
        )
        .expect("edit beta");

        // Write an inflight temp file in .blobs that must be ignored by both stats and purge
        let blobs_dir = store_blobs_dir(&paths.skills_dir);
        let tmp_blob = blobs_dir.join(".tmp-inflight");
        fs::write(&tmp_blob, b"inflight-ignore").expect("write tmp blob");

        let (status, stats) = send_json(&app, Method::GET, "/skills/versions/stats", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(stats["totalVersions"], 4);
        assert_eq!(stats["skillCount"], 2);
        let expected_blobs_bytes = (bin_a.len() + bin_b.len()) as u64;
        assert_eq!(stats["blobsBytes"], expected_blobs_bytes);
        let db_bytes = stats["dbBytes"].as_u64().expect("dbBytes u64");
        assert!(db_bytes > 0);
        assert_eq!(stats["totalBytes"], expected_blobs_bytes + db_bytes);

        // DELETE /skills/versions must route to clear_all_skill_versions (not delete_skill)
        let mut ev_rx = state.subscribe_events();
        let (status, cleared) = send_json(&app, Method::DELETE, "/skills/versions", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(cleared["ok"], true);
        assert_eq!(cleared["deletedVersions"], 4);
        assert_eq!(cleared["removedBlobs"], 2);
        assert_eq!(cleared["freedBytes"], expected_blobs_bytes + db_bytes);

        assert!(matches!(
            ev_rx.try_recv(),
            Ok(GatewayEvent::SkillsChanged { .. })
        ));

        // Stats are zeroed and .blobs only retains the inflight .tmp- file
        let (status, after_stats) =
            send_json(&app, Method::GET, "/skills/versions/stats", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(after_stats["totalVersions"], 0);
        assert_eq!(after_stats["skillCount"], 0);
        assert_eq!(after_stats["totalBytes"], 0);
        assert_eq!(after_stats["blobsBytes"], 0);
        assert_eq!(after_stats["dbBytes"], 0);
        assert!(tmp_blob.is_file());
        assert!(!blobs_dir.join(hash_skill_file_bytes(&bin_a, true)).exists());
        assert!(!blobs_dir.join(hash_skill_file_bytes(&bin_b, true)).exists());

        // Live skills, tags, installs, and live payload files remain completely untouched
        assert_eq!(state.store.count_skills().expect("count skills"), 2);
        assert_eq!(
            state
                .store
                .list_tags_for_skill(&alpha.id)
                .expect("tags")
                .len(),
            1
        );
        assert_eq!(
            state
                .store
                .list_skill_installs_for_skill(&alpha.id)
                .expect("installs")
                .len(),
            1
        );
        assert!(
            fs::read_to_string(alpha_dir.join("SKILL.md"))
                .expect("read live alpha")
                .contains("Live Alpha")
        );
        assert_eq!(fs::read(alpha_dir.join("asset-a.bin")).unwrap(), bin_a);
        assert!(
            fs::read_to_string(beta_dir.join("SKILL.md"))
                .expect("read live beta")
                .contains("Live Beta")
        );
        assert_eq!(fs::read(beta_dir.join("asset-b.bin")).unwrap(), bin_b);
    }

    #[tokio::test]
    async fn lowering_max_versions_per_skill_validates_preserves_on_omit_and_prunes_eagerly() {
        let temp = tempfile::tempdir().expect("tempdir");
        let paths = DataPaths::from_root(temp.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths.clone(), None).expect("init");
        let app = admin_api_routes().with_state(state.clone());

        // Default runtime limit is 20
        assert_eq!(state.store.max_skill_versions(), 20);
        let (status, settings_body) = send_json(&app, Method::GET, "/settings", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(settings_body["config"]["skills"]["maxVersionsPerSkill"], 20);

        // Raise limit to 50
        let mut cfg_50 = settings_body["config"].clone();
        cfg_50["skills"]["maxVersionsPerSkill"] = json!(50);
        let (status, put_50) = send_json(
            &app,
            Method::PUT,
            "/settings",
            Some(json!({ "revision": settings_body["revision"], "config": cfg_50 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(state.store.max_skill_versions(), 50);

        // Partial PUT omitting skills.maxVersionsPerSkill preserves 50
        let mut cfg_partial = cfg_50.clone();
        cfg_partial["skills"]
            .as_object_mut()
            .unwrap()
            .remove("maxVersionsPerSkill");
        let (status, put_partial) = send_json(
            &app,
            Method::PUT,
            "/settings",
            Some(json!({ "revision": put_50["revision"], "config": cfg_partial })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            state
                .current_snapshot()
                .config
                .data
                .skills
                .max_versions_per_skill,
            50
        );
        assert_eq!(state.store.max_skill_versions(), 50);

        // Invalid values return 400
        for bad in [0, 15, 25, 100] {
            let mut bad_cfg = cfg_50.clone();
            bad_cfg["skills"]["maxVersionsPerSkill"] = json!(bad);
            let (bad_status, _) = send_json(
                &app,
                Method::PUT,
                "/settings",
                Some(json!({ "revision": put_partial["revision"], "config": bad_cfg })),
            )
            .await;
            assert_eq!(
                bad_status,
                StatusCode::BAD_REQUEST,
                "expected maxVersionsPerSkill={bad} to fail"
            );
        }

        // Create a skill with 15 snapshots where v2 references a unique binary blob
        let skill = create_blank_library_skill(
            &state.store,
            &paths.skills_dir,
            "trim-demo",
            None,
            None,
            "Init",
            &[],
        )
        .expect("create skill");
        let skill_dir = resolve_skill_payload_dir(&paths.skills_dir, &skill.id, &skill.dir_name);
        let old_blob = b"\x00only-in-v2-old-blob";
        let old_blob_hash = hash_skill_file_bytes(old_blob, true);
        fs::write(skill_dir.join("old.bin"), old_blob).expect("write old.bin");
        record_pre_update_snapshot(&state.store, &paths.skills_dir, &skill.id, "edit", "v2")
            .expect("v2");
        fs::remove_file(skill_dir.join("old.bin")).expect("remove old.bin");
        for i in 3..=15 {
            record_pre_update_snapshot(
                &state.store,
                &paths.skills_dir,
                &skill.id,
                "edit",
                &format!("v{i}"),
            )
            .expect("record snapshot");
        }
        assert_eq!(
            state.store.list_skill_versions(&skill.id).unwrap().len(),
            15
        );
        let old_blob_path = store_blobs_dir(&paths.skills_dir).join(&old_blob_hash);
        assert!(old_blob_path.is_file());

        // Lower maxVersionsPerSkill from 50 -> 10 and verify eager DB + blob pruning
        let mut cfg_10 = cfg_50.clone();
        cfg_10["skills"]["maxVersionsPerSkill"] = json!(10);
        let (status, _) = send_json(
            &app,
            Method::PUT,
            "/settings",
            Some(json!({ "revision": put_partial["revision"], "config": cfg_10 })),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(state.store.max_skill_versions(), 10);
        let remaining = state.store.list_skill_versions(&skill.id).unwrap();
        assert_eq!(remaining.len(), 10);
        assert_eq!(remaining.first().unwrap().version_num, 15);
        assert_eq!(remaining.last().unwrap().version_num, 6);
        assert!(!old_blob_path.exists());
    }
}
