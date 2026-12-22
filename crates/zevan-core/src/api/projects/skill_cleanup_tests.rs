use std::{fs, future::Future, path::PathBuf, sync::Arc, task::Poll, time::Duration};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode},
    response::Response,
};
use serde_json::Value;
use tower::ServiceExt;

use crate::{
    api::{admin_api_routes, dto::GatewayEvent},
    config::{DataPaths, ProjectManifest, SkillInstallMode},
    skills::{
        fs_util::format_posix_path,
        installer::{InstallSkillTargetInput, install_skill_to_target},
        registry::SkillTargetKind,
        workbench::create_blank_library_skill,
    },
    state::GatewayState,
};

/// Owns an isolated project, its installed copy, and a destination for root changes.
struct ProjectSkillFixture {
    paths: DataPaths,
    state: Arc<GatewayState>,
    app: Router,
    old_root: PathBuf,
    new_root: PathBuf,
    skill_id: String,
    install_id: String,
    _temp: tempfile::TempDir,
}

impl ProjectSkillFixture {
    /// Creates an isolated gateway state with a project copy and a Git exclude rule.
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(temp.path().join("data"));
        paths.ensure_dirs().unwrap();
        let old_root = temp.path().join("old");
        let new_root = temp.path().join("new");
        fs::create_dir(&old_root).unwrap();
        fs::create_dir(&new_root).unwrap();
        let git = std::process::Command::new("git")
            .arg("init")
            .current_dir(&old_root)
            .output()
            .unwrap();
        assert!(git.status.success());
        fs::write(
            paths.project_file("demo"),
            serde_json::to_vec(&ProjectManifest {
                name: "Demo".into(),
                root: format_posix_path(&old_root),
                ..Default::default()
            })
            .unwrap(),
        )
        .unwrap();
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        state.set_skills_home_dir(temp.path().join("home"));
        let snap = state.current_snapshot();
        let library = paths.effective_skills_dir(&snap.config.data.skills);
        let skill =
            create_blank_library_skill(&state.store, &library, "fixture", None, None, "", &[])
                .unwrap();
        let mut config = snap.config.data.skills.clone();
        config.git_exclude = true;
        let install = install_skill_to_target(
            &state.store,
            &snap,
            &library,
            &config,
            &temp.path().join("home"),
            InstallSkillTargetInput {
                skill_id: skill.id.clone(),
                target_kind: SkillTargetKind::Project,
                target_id: "demo".into(),
                target_client_id: Some("shared".into()),
                mode: Some(SkillInstallMode::Copy),
                force_overwrite: false,
            },
        )
        .unwrap()
        .install
        .unwrap()
        .record;
        Self {
            app: admin_api_routes().with_state(state.clone()),
            _temp: temp,
            paths,
            state,
            old_root,
            new_root,
            skill_id: skill.id,
            install_id: install.id,
        }
    }

    /// Builds the payload for moving the project to the new root.
    fn root_update(&self) -> Value {
        let mut payload = serde_json::Map::new();
        payload.insert("name".into(), "Demo".into());
        payload.insert("root".into(), format_posix_path(&self.new_root).into());
        Value::Object(payload)
    }

    /// Checks the original project manifest, installation identity, and copy bytes.
    fn assert_original(&self, bytes: &[u8]) {
        assert_eq!(
            self.state.current_snapshot().projects["demo"].data.root,
            format_posix_path(&self.old_root)
        );
        assert_eq!(
            fs::read(self.old_root.join(".agents/skills/fixture/SKILL.md")).unwrap(),
            bytes
        );
        let rows = self.state.store.list_all_skill_installs().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, self.install_id);
        assert_eq!(
            rows[0].target_path,
            format_posix_path(&self.old_root.join(".agents/skills/fixture"))
        );
    }
}

/// Sends a JSON request through the public project or skill route.
async fn request(app: &Router, method: Method, uri: &str, body: Value) -> Response {
    app.clone()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(uri)
                .header("content-type", "application/json")
                .body(Body::from(serde_json::to_vec(&body).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap()
}

/// Reads the response status and bounded JSON body.
async fn response_json(response: Response) -> (StatusCode, Value) {
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 8192).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn project_root_and_deletion_retry_after_exclude_database_and_revision_failures() {
    let f = ProjectSkillFixture::new();
    let bytes = b"uncommitted local project copy";
    fs::write(f.old_root.join(".agents/skills/fixture/SKILL.md"), bytes).unwrap();
    let exclude = f.old_root.join(".git/info/exclude");
    let original_exclude = fs::read(&exclude).unwrap();
    let mut events = f.state.subscribe_events();
    fs::write(&exclude, [0xff]).unwrap();
    for method in [Method::PUT, Method::DELETE] {
        let response = request(&f.app, method, "/projects/demo", f.root_update()).await;
        let (status, body) = response_json(response).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
        assert_eq!(body["code"], "INTERNAL_ERROR");
        f.assert_original(bytes);
        assert_eq!(fs::read(&exclude).unwrap(), [0xff]);
    }
    fs::write(&exclude, &original_exclude).unwrap();
    let db = rusqlite::Connection::open(&f.paths.db_file).unwrap();
    db.execute_batch("CREATE TRIGGER reject_cleanup BEFORE DELETE ON skill_installs BEGIN SELECT RAISE(ABORT, 'injected project cleanup failure'); END;").unwrap();
    for method in [Method::PUT, Method::DELETE] {
        let response = request(&f.app, method, "/projects/demo", f.root_update()).await;
        let (status, body) = response_json(response).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(body["code"], "STORAGE_ERROR");
        f.assert_original(bytes);
        assert_eq!(fs::read(&exclude).unwrap(), original_exclude);
    }
    db.execute_batch("DROP TRIGGER reject_cleanup").unwrap();
    let mut stale_update = f.root_update();
    stale_update["revision"] = "stale-fixture-revision".into();
    assert_eq!(
        request(&f.app, Method::PUT, "/projects/demo", stale_update)
            .await
            .status(),
        StatusCode::CONFLICT
    );
    f.assert_original(bytes);
    assert_eq!(fs::read(&exclude).unwrap(), original_exclude);
    assert!(events.try_recv().is_err());

    let response = request(&f.app, Method::PUT, "/projects/demo", f.root_update()).await;
    let (status, body) = response_json(response).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        f.state.current_snapshot().projects["demo"].data.root,
        format_posix_path(&f.new_root)
    );
    assert!(!f.old_root.join(".agents/skills/fixture").exists());
    assert!(f.state.store.list_all_skill_installs().unwrap().is_empty());
    let install = request(
        &f.app,
        Method::POST,
        &format!("/skills/{}/install", f.skill_id),
        serde_json::from_str(r#"{"targetKind":"project","targetId":"demo","mode":"copy"}"#)
            .unwrap(),
    )
    .await;
    assert_eq!(install.status(), StatusCode::OK);
    assert!(f.new_root.join(".agents/skills/fixture/SKILL.md").is_file());
    assert_eq!(
        request(
            &f.app,
            Method::DELETE,
            "/projects/demo?revision=stale",
            Value::Null
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );
    assert!(f.new_root.join(".agents/skills/fixture/SKILL.md").is_file());
    assert_eq!(f.state.store.list_all_skill_installs().unwrap().len(), 1);
    assert_eq!(
        request(&f.app, Method::DELETE, "/projects/demo", Value::Null)
            .await
            .status(),
        StatusCode::OK
    );
    assert!(!f.paths.project_file("demo").exists());
    assert!(f.state.store.list_all_skill_installs().unwrap().is_empty());
}

#[tokio::test]
async fn project_root_and_id_change_cleans_old_installs_before_reinstalling() {
    let f = ProjectSkillFixture::new();
    let mut payload = f.root_update();
    payload["newId"] = "renamed".into();
    let (status, body) =
        response_json(request(&f.app, Method::PUT, "/projects/demo", payload).await).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["id"], "renamed");
    let snapshot = f.state.current_snapshot();
    assert!(!snapshot.projects.contains_key("demo"));
    assert_eq!(
        snapshot.projects["renamed"].data.root,
        format_posix_path(&f.new_root)
    );
    assert!(!f.paths.project_file("demo").exists());
    assert!(f.paths.project_file("renamed").is_file());
    assert!(!f.old_root.join(".agents/skills/fixture").exists());
    assert!(f.state.store.list_all_skill_installs().unwrap().is_empty());
    let (status, body) = response_json(
        request(
            &f.app,
            Method::POST,
            &format!("/skills/{}/install", f.skill_id),
            serde_json::from_str(r#"{"targetKind":"project","targetId":"renamed","mode":"copy"}"#)
                .unwrap(),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["install"]["targetId"], "renamed");
    assert!(f.new_root.join(".agents/skills/fixture/SKILL.md").is_file());
    assert_eq!(f.state.store.list_all_skill_installs().unwrap().len(), 1);
}

#[tokio::test]
async fn cancelled_project_root_update_keeps_its_lock_until_cleanup_and_event() {
    let f = ProjectSkillFixture::new();
    let db = rusqlite::Connection::open(&f.paths.db_file).unwrap();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    let mut events = f.state.subscribe_events();
    let app = f.app.clone();
    let payload = f.root_update();
    let response =
        tokio::spawn(async move { request(&app, Method::PUT, "/projects/demo", payload).await });
    let old_install = f.old_root.join(".agents/skills/fixture");
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut poll = tokio::time::interval(Duration::from_millis(2));
        poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        while old_install.exists() {
            assert!(!response.is_finished());
            poll.tick().await;
        }
    })
    .await
    .unwrap();
    response.abort();
    assert!(response.await.unwrap_err().is_cancelled());
    let mut storage_lock = Box::pin(f.state.write_skill_storage());
    assert!(
        std::future::poll_fn(|cx| Poll::Ready(storage_lock.as_mut().poll(cx).is_pending())).await
    );
    assert!(events.try_recv().is_err());
    let app = f.app.clone();
    let skill_id = f.skill_id.clone();
    let install = tokio::spawn(async move {
        request(
            &app,
            Method::POST,
            &format!("/skills/{skill_id}/install"),
            serde_json::from_str(r#"{"targetKind":"project","targetId":"demo","mode":"copy"}"#)
                .unwrap(),
        )
        .await
    });
    db.execute_batch("COMMIT").unwrap();
    let exclusive = tokio::time::timeout(Duration::from_secs(5), storage_lock)
        .await
        .unwrap();
    assert_eq!(
        f.state.current_snapshot().projects["demo"].data.root,
        format_posix_path(&f.new_root)
    );
    assert!(f.state.store.list_all_skill_installs().unwrap().is_empty());
    assert!(matches!(
        events.try_recv().unwrap(),
        GatewayEvent::SkillsChanged { .. }
    ));
    assert!(events.try_recv().is_err());
    assert!(!install.is_finished());
    drop(exclusive);
    let (status, body) = response_json(install.await.unwrap()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(f.new_root.join(".agents/skills/fixture/SKILL.md").is_file());
    assert!(!old_install.exists());
    assert_eq!(f.state.store.list_all_skill_installs().unwrap().len(), 1);
}
