//! Only sanitized thumbnails can enter the staged import. Never persist source URLs.
use super::{GatewayState, ZevanError, ZevanResult, skills};
use axum::{
    Json,
    extract::{Path, State},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageFormat, ImageReader, Limits};
use std::{io::Cursor, sync::Arc};

const PREFIX: &str = "data:image/png;base64,";

pub(super) fn sanitized_png(input: &str) -> Option<Vec<u8>> {
    let encoded = input.strip_prefix(PREFIX)?;
    if encoded.len() > 32 * 1024 {
        return None;
    }
    let bytes = STANDARD.decode(encoded).ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(64);
    limits.max_image_height = Some(64);
    limits.max_alloc = Some(1024 * 1024);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    reader.limits(limits);
    let pixels = reader.decode().ok()?.into_rgba8();
    let mut png = Cursor::new(Vec::new());
    pixels.write_to(&mut png, ImageFormat::Png).ok()?;
    Some(png.into_inner())
}

pub(in crate::api) async fn installed_logo(
    State(state): State<Arc<GatewayState>>,
    Path(id): Path<String>,
) -> ZevanResult<Json<String>> {
    let _guard = state.read_skill_storage().await;
    let store = Arc::clone(&state.store);
    skills::run_blocking(move || {
        let png = store
            .skill_logo_png(&id)
            .ok_or_else(|| ZevanError::NotFound("skill logo".into()))?;
        Ok(Json(format!("{PREFIX}{}", STANDARD.encode(png))))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        api::{admin_api_routes, market::inspect_download},
        config::DataPaths,
    };
    use axum::{
        body::{Body, to_bytes},
        http::{Request, StatusCode},
    };
    use serde_json::{Value, json};
    use tower::ServiceExt;

    fn thumbnail(size: u32) -> String {
        let mut buf = Cursor::new(Vec::new());
        image::RgbaImage::new(size, size)
            .write_to(&mut buf, ImageFormat::Png)
            .unwrap();
        format!("{PREFIX}{}", STANDARD.encode(buf.into_inner()))
    }

    #[test]
    fn only_bounded_decodable_rasters_are_staged() {
        let valid = thumbnail(64);
        assert!(sanitized_png(&valid).is_some());
        assert!(sanitized_png(&thumbnail(65)).is_none());
        assert!(sanitized_png(&format!("{PREFIX}{}", "A".repeat(32769))).is_none());
        assert!(sanitized_png("data:image/svg+xml;base64,PHN2Zy8+").is_none());
        assert!(sanitized_png("data:image/png;base64,iVBORw0KGgo=").is_none());
        assert!(sanitized_png("data:image/png;base64,PHN2Zy8+").is_none());
        assert!(sanitized_png("https://example.com/logo.png").is_none());
    }

    #[tokio::test]
    async fn staged_logo_is_local_only_after_commit_and_gone_on_delete() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = DataPaths::from_root(tmp.path().join("data"));
        let state = GatewayState::initialize_with_executable(paths.clone(), None).unwrap();
        state.set_skills_home_dir(tmp.path().join("home"));
        let app = admin_api_routes().with_state(state.clone());
        let logo = thumbnail(64);
        let req = serde_json::from_value(json!({
            "url":"https://example.org/fixture", "format":"skill-md", "name":"demo", "logoPng":logo,
        }))
        .unwrap();
        let bytes = b"---\nname: demo\ndescription: fixture\n---\nBody\n".to_vec();
        let Json(entry) = inspect_download(state.clone(), req, bytes).await.unwrap();
        let db = paths.db_file.with_extension("skill-logos-v1.sqlite");
        assert!(!db.exists());
        let commit = |path: &str| {
            let payload = json!({"stagingId":entry.staging_id, "selections":[{"subpath":path}]});
            Request::post("/skills/import/commit")
                .header("content-type", "application/json")
                .body(Body::from(payload.to_string()))
                .unwrap()
        };
        assert!(
            !app.clone()
                .oneshot(commit("unknown"))
                .await
                .unwrap()
                .status()
                .is_success()
        );
        assert!(!db.exists());
        let response = app
            .clone()
            .oneshot(commit(&entry.candidates[0].subpath))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap()).unwrap();
        let record = state.store.list_skills().unwrap().pop().unwrap();
        let id = body["skills"][0]["logoId"].as_str().unwrap();
        assert_eq!(id.len(), 64);
        let list = app
            .clone()
            .oneshot(Request::get("/skills").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(list.status(), StatusCode::OK);
        let list: Value =
            serde_json::from_slice(&to_bytes(list.into_body(), 1024 * 1024).await.unwrap())
                .unwrap();
        assert_eq!(list["skills"][0]["logoId"], id);
        assert!(!list.to_string().contains("base64"));
        assert!(!body.to_string().contains("base64"));
        assert!(!body.to_string().contains("example.org"));
        assert_eq!(
            state.store.skill_logo_index().get(&record).as_deref(),
            Some(id)
        );
        let new_store = crate::store::ZevanStore::open(&paths.db_file).unwrap();
        assert_eq!(new_store.skill_logo_id(&record).as_deref(), Some(id));
        let mut reused = record.clone();
        reused.created_at += 1;
        assert_eq!(new_store.skill_logo_id(&reused), None);
        assert!(new_store.skill_logo_png("../private").is_none());
        let get = || {
            Request::get(format!("/skills/logos/{id}"))
                .body(Body::empty())
                .unwrap()
        };
        let response = app.clone().oneshot(get()).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let value: String =
            serde_json::from_slice(&to_bytes(response.into_body(), 32768).await.unwrap()).unwrap();
        assert_eq!(value, logo);
        assert!(state.store.delete_skill(&record.id).unwrap());
        assert_eq!(
            app.oneshot(get()).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
    }
}
