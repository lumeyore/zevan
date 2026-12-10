//! Lossless JSON Schema cleanup and pre-call argument validation backed by `boon`.

use std::{
    collections::HashMap,
    io,
    sync::{Arc, OnceLock},
};

use boon::{
    Compiler, Draft, InstanceLocation, InstanceToken, SchemaIndex, Schemas, SchemeUrlLoader,
    ValidationError,
};
use parking_lot::Mutex;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::store::canonicalize_json_object;

/// Maximum recursion depth for `$ref` inlining and schema traversal.
const MAX_SCHEMA_INLINE_DEPTH: usize = 32;

/// Maximum total `$ref` inline expansions permitted during a single schema cleanup.
const MAX_SCHEMA_REF_INLINES: usize = 256;

/// Maximum visited JSON nodes permitted during a single schema cleanup.
const MAX_SCHEMA_VISITED_NODES: usize = 4096;

/// Maximum compiled `boon` schema validators retained in memory.
const MAX_COMPILED_SCHEMA_CACHE_ENTRIES: usize = 512;

/// Keys whose immediate object value maps arbitrary names (property names) to subschemas.
const SCHEMA_MAP_KEYWORDS: &[&str] = &["properties", "patternProperties", "dependentSchemas"];

struct SchemaCleanState {
    resolving: Vec<String>,
    inlines_used: usize,
    nodes_visited: usize,
    unresolved_ref: bool,
}

/// Performs lossless cleanup on an upstream tool's `inputSchema`:
/// - Inlines local JSON Pointer `$ref` entries (with cycle protection and bounded expansion budget)
/// - Strips `$schema`, `$id`, `$comment`, empty `required: []`, and `default: null`
/// - Preserves `examples`, `title`, and all descriptions without truncation
/// - Recursively sorts all JSON object keys lexicographically
pub(crate) fn clean_schema_lossless(raw: &Map<String, Value>) -> Map<String, Value> {
    let root = Value::Object(raw.clone());
    let mut state = SchemaCleanState {
        resolving: Vec::new(),
        inlines_used: 0,
        nodes_visited: 0,
        unresolved_ref: false,
    };
    let cleaned = clean_schema_node(&root, &root, &mut state, 0, true);
    let mut obj = match cleaned {
        Value::Object(map) => map,
        _ => raw.clone(),
    };
    if !state.unresolved_ref {
        obj.remove("$defs");
        obj.remove("definitions");
    }
    canonicalize_json_object(&obj)
}

fn clean_schema_node(
    node: &Value,
    root: &Value,
    state: &mut SchemaCleanState,
    depth: usize,
    is_schema_object: bool,
) -> Value {
    if depth >= MAX_SCHEMA_INLINE_DEPTH || state.nodes_visited >= MAX_SCHEMA_VISITED_NODES {
        // Conservatively retain `$defs`/`definitions` when traversal stops early
        state.unresolved_ref = true;
        return node.clone();
    }
    state.nodes_visited += 1;
    match node {
        Value::Object(map) => {
            if is_schema_object {
                clean_schema_with_ref_inlining(map, root, state, depth)
            } else {
                let mut out = Map::with_capacity(map.len());
                for (k, v) in map {
                    out.insert(
                        k.clone(),
                        clean_schema_node(v, root, state, depth + 1, false),
                    );
                }
                Value::Object(out)
            }
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| clean_schema_node(item, root, state, depth + 1, is_schema_object))
                .collect(),
        ),
        other => other.clone(),
    }
}

fn clean_schema_with_ref_inlining(
    map: &Map<String, Value>,
    root: &Value,
    state: &mut SchemaCleanState,
    depth: usize,
) -> Value {
    if let Some(ref_str) = map.get("$ref").and_then(Value::as_str) {
        if state.inlines_used >= MAX_SCHEMA_REF_INLINES
            || state.nodes_visited >= MAX_SCHEMA_VISITED_NODES
        {
            state.unresolved_ref = true;
            return clean_schema_object(map, root, state, depth);
        }
        if !ref_str.starts_with('#') {
            state.unresolved_ref = true;
            return clean_schema_object(map, root, state, depth);
        }
        let pointer = &ref_str[1..];
        if pointer.is_empty()
            || !pointer.starts_with('/')
            || state.resolving.iter().any(|active| active == ref_str)
        {
            state.unresolved_ref = true;
            return clean_schema_object(map, root, state, depth);
        }
        let Some(target) = root.pointer(pointer).and_then(Value::as_object) else {
            state.unresolved_ref = true;
            return clean_schema_object(map, root, state, depth);
        };

        // Only inline when sibling keywords do not collide with target validation constraints
        let has_constraint_collision = map.keys().any(|k| {
            k != "$ref"
                && !matches!(
                    k.as_str(),
                    "description" | "title" | "default" | "examples" | "$comment"
                )
                && target.contains_key(k)
        });
        if has_constraint_collision {
            state.unresolved_ref = true;
            return clean_schema_object(map, root, state, depth);
        }

        let mut merged = target.clone();
        for (k, v) in map {
            if k != "$ref" {
                merged.insert(k.clone(), v.clone());
            }
        }
        state.inlines_used += 1;
        state.resolving.push(ref_str.to_string());
        let res = clean_schema_with_ref_inlining(&merged, root, state, depth + 1);
        state.resolving.pop();
        return res;
    }

    clean_schema_object(map, root, state, depth)
}

fn clean_schema_object(
    map: &Map<String, Value>,
    root: &Value,
    state: &mut SchemaCleanState,
    depth: usize,
) -> Value {
    let mut out = Map::with_capacity(map.len());
    for (k, v) in map {
        if matches!(k.as_str(), "$schema" | "$id" | "$comment") {
            continue;
        }
        if k == "required" && v.as_array().is_some_and(Vec::is_empty) {
            continue;
        }
        if k == "default" && v.is_null() {
            continue;
        }
        let cleaned_val = if SCHEMA_MAP_KEYWORDS.contains(&k.as_str()) {
            if let Value::Object(submap) = v {
                let mut cleaned_sub = Map::with_capacity(submap.len());
                for (sub_k, sub_v) in submap {
                    cleaned_sub.insert(
                        sub_k.clone(),
                        clean_schema_node(sub_v, root, state, depth + 1, true),
                    );
                }
                Value::Object(cleaned_sub)
            } else {
                v.clone()
            }
        } else if matches!(
            k.as_str(),
            "items"
                | "additionalItems"
                | "additionalProperties"
                | "contains"
                | "propertyNames"
                | "unevaluatedItems"
                | "unevaluatedProperties"
                | "not"
                | "if"
                | "then"
                | "else"
                | "contentSchema"
                | "allOf"
                | "anyOf"
                | "oneOf"
                | "prefixItems"
        ) {
            clean_schema_node(v, root, state, depth + 1, true)
        } else if k == "dependencies" {
            if let Value::Object(dep_map) = v {
                let mut cleaned_dep = Map::with_capacity(dep_map.len());
                for (dk, dv) in dep_map {
                    let is_subschema = dv.is_object();
                    cleaned_dep.insert(
                        dk.clone(),
                        clean_schema_node(dv, root, state, depth + 1, is_subschema),
                    );
                }
                Value::Object(cleaned_dep)
            } else {
                v.clone()
            }
        } else {
            // Preserve non-schema metadata values verbatim without stripping nested keys
            v.clone()
        };
        out.insert(k.clone(), cleaned_val);
    }
    Value::Object(out)
}

/// Formats a `boon` instance location into a readable JSONPath string (e.g. `$`, `$.filters[0].limit`).
fn format_instance_path(loc: &InstanceLocation<'_>) -> String {
    if loc.tokens.is_empty() {
        return "$".to_string();
    }
    let mut out = String::from("$");
    for tok in &loc.tokens {
        match tok {
            InstanceToken::Prop(prop) => {
                let simple = !prop.is_empty()
                    && prop
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'));
                if simple {
                    out.push('.');
                    out.push_str(prop);
                } else {
                    let escaped = prop.replace('\\', "\\\\").replace('"', "\\\"");
                    out.push_str(&format!("[\"{escaped}\"]"));
                }
            }
            InstanceToken::Item(idx) => {
                out.push_str(&format!("[{idx}]"));
            }
        }
    }
    out
}

/// Collects leaf validation errors `(json_path, reason)` deterministically.
fn collect_validation_issues(err: &ValidationError<'_, '_>, out: &mut Vec<(String, String)>) {
    if err.causes.is_empty() {
        out.push((
            format_instance_path(&err.instance_location),
            err.kind.to_string(),
        ));
        return;
    }
    for cause in &err.causes {
        collect_validation_issues(cause, out);
    }
}

struct Sha256Writer(Sha256);

impl io::Write for Sha256Writer {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Computes a deterministic SHA-256 fingerprint of a JSON schema map without cloning it.
fn schema_fingerprint(raw_schema: &Map<String, Value>) -> [u8; 32] {
    let mut writer = Sha256Writer(Sha256::new());
    let _ = serde_json::to_writer(&mut writer, raw_schema);
    writer.0.finalize().into()
}

#[derive(Clone)]
enum CompiledValidatorEntry {
    Compiled(Arc<(Schemas, SchemaIndex)>),
    Uncompilable,
}

struct CompiledSchemaCache {
    capacity: usize,
    tick: u64,
    entries: HashMap<[u8; 32], (u64, CompiledValidatorEntry)>,
}

impl CompiledSchemaCache {
    fn new(capacity: usize) -> Self {
        Self {
            capacity,
            tick: 0,
            entries: HashMap::with_capacity(capacity.min(64)),
        }
    }

    fn get(&mut self, key: &[u8; 32]) -> Option<CompiledValidatorEntry> {
        let (last_used, entry) = self.entries.get_mut(key)?;
        self.tick = self.tick.wrapping_add(1);
        *last_used = self.tick;
        Some(entry.clone())
    }

    fn insert(&mut self, key: [u8; 32], entry: CompiledValidatorEntry) {
        if self.capacity == 0 {
            return;
        }
        if !self.entries.contains_key(&key)
            && self.entries.len() >= self.capacity
            && let Some(evict_key) = self
                .entries
                .iter()
                .min_by_key(|(_, (used, _))| *used)
                .map(|(k, _)| *k)
        {
            self.entries.remove(&evict_key);
        }
        self.tick = self.tick.wrapping_add(1);
        self.entries.insert(key, (self.tick, entry));
    }
}

fn global_schema_cache() -> &'static Mutex<CompiledSchemaCache> {
    static CACHE: OnceLock<Mutex<CompiledSchemaCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(CompiledSchemaCache::new(MAX_COMPILED_SCHEMA_CACHE_ENTRIES)))
}

fn compile_schema_validator(
    exposed_name: &str,
    raw_schema: &Map<String, Value>,
) -> CompiledValidatorEntry {
    const SCHEMA_URI: &str = "zevan://tool/input.schema.json";
    let mut schemas = Schemas::new();
    let mut compiler = Compiler::new();
    compiler.set_default_draft(Draft::V2020_12);
    // Disallow all external URL and local filesystem loaders while retaining built-in metaschemas
    compiler.use_loader(Box::new(SchemeUrlLoader::new()));

    if let Err(err) = compiler.add_resource(SCHEMA_URI, Value::Object(raw_schema.clone())) {
        tracing::warn!(
            tool = exposed_name,
            error = %err,
            "failed to register upstream inputSchema for pre-call validation; forwarding as-is"
        );
        return CompiledValidatorEntry::Uncompilable;
    }
    match compiler.compile(SCHEMA_URI, &mut schemas) {
        Ok(idx) => CompiledValidatorEntry::Compiled(Arc::new((schemas, idx))),
        Err(err) => {
            tracing::warn!(
                tool = exposed_name,
                error = %err,
                "failed to compile upstream inputSchema for pre-call validation; forwarding as-is"
            );
            CompiledValidatorEntry::Uncompilable
        }
    }
}

fn get_or_compile_schema_validator(
    exposed_name: &str,
    raw_schema: &Map<String, Value>,
) -> CompiledValidatorEntry {
    let key = schema_fingerprint(raw_schema);
    if let Some(hit) = global_schema_cache().lock().get(&key) {
        return hit;
    }
    let compiled = compile_schema_validator(exposed_name, raw_schema);
    global_schema_cache().lock().insert(key, compiled.clone());
    compiled
}

/// Validates tool call `arguments` against the upstream tool's raw `inputSchema` before forwarding.
///
/// Reuses a bounded compiled `boon` validator cache, fails open when an upstream schema cannot
/// be compiled, and blocks all `file://`/`http://` schema resource fetches.
/// On validation failure, returns an actionable error message listing JSON paths, reasons, and
/// the tool's complete lossless-cleaned `inputSchema`.
pub(crate) fn validate_tool_arguments(
    exposed_name: &str,
    raw_schema: &Map<String, Value>,
    arguments: &Value,
) -> Result<(), String> {
    if raw_schema.is_empty() {
        return Ok(());
    }

    let CompiledValidatorEntry::Compiled(compiled) =
        get_or_compile_schema_validator(exposed_name, raw_schema)
    else {
        return Ok(());
    };
    let (ref schemas, sch_index) = *compiled;

    if let Err(validation_err) = schemas.validate(arguments, sch_index) {
        let mut issues = Vec::new();
        collect_validation_issues(&validation_err, &mut issues);
        issues.sort();
        issues.dedup();

        let cleaned = clean_schema_lossless(raw_schema);
        let schema_json =
            serde_json::to_string(&Value::Object(cleaned)).unwrap_or_else(|_| "{}".to_string());
        let mut msg = format!("Invalid arguments for `{exposed_name}`:");
        for (path, reason) in issues {
            msg.push_str(&format!("\n- {path}: {reason}"));
        }
        msg.push_str(&format!("\n\ninputSchema: {schema_json}"));
        return Err(msg);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn clean_schema_lossless_inlines_refs_strips_noise_preserves_metadata_and_sorts_keys() {
        let raw = json!({
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "$id": "https://example.com/search.json",
            "$comment": "internal build note",
            "title": "Search Parameters",
            "type": "object",
            "required": [],
            "$defs": {
                "Filter": {
                    "$comment": "filter def",
                    "type": "object",
                    "title": "Filter",
                    "properties": {
                        "tag": {
                            "type": "string",
                            "default": null,
                            "examples": ["rust", "mcp"]
                        },
                        "default": {
                            "type": "boolean",
                            "default": false
                        }
                    },
                    "required": ["tag"]
                }
            },
            "properties": {
                "z_filter": {
                    "$ref": "#/$defs/Filter",
                    "description": "Custom filter override"
                },
                "a_query": {
                    "type": "string",
                    "description": "Full untruncated description text that stays intact.",
                    "default": null,
                    "examples": ["hello"]
                }
            }
        });

        let cleaned = clean_schema_lossless(raw.as_object().unwrap());
        let val = Value::Object(cleaned.clone());

        assert!(val.get("$schema").is_none());
        assert!(val.get("$id").is_none());
        assert!(val.get("$comment").is_none());
        assert!(val.get("required").is_none());
        assert!(val.get("$defs").is_none());
        assert_eq!(val["title"], "Search Parameters");
        assert_eq!(val["properties"]["a_query"]["examples"], json!(["hello"]));
        assert!(val["properties"]["a_query"].get("default").is_none());

        // Inlined `$ref` keeps sibling description, nested `title`/`examples`, and property named `default`.
        let z_filter = &val["properties"]["z_filter"];
        assert!(z_filter.get("$ref").is_none());
        assert_eq!(z_filter["title"], "Filter");
        assert_eq!(z_filter["description"], "Custom filter override");
        assert_eq!(z_filter["required"], json!(["tag"]));
        assert_eq!(
            z_filter["properties"]["tag"]["examples"],
            json!(["rust", "mcp"])
        );
        assert!(z_filter["properties"]["tag"].get("default").is_none());
        assert_eq!(z_filter["properties"]["default"]["default"], false);

        // Keys are recursively sorted lexicographically.
        let top_keys: Vec<&String> = cleaned.keys().collect();
        assert_eq!(top_keys, vec!["properties", "title", "type"]);
        let prop_keys: Vec<&String> = val["properties"].as_object().unwrap().keys().collect();
        assert_eq!(prop_keys, vec!["a_query", "z_filter"]);
    }

    #[test]
    fn clean_schema_lossless_handles_cyclic_refs_without_recursing_forever() {
        let raw = json!({
            "type": "object",
            "$defs": {
                "Node": {
                    "type": "object",
                    "properties": {
                        "next": { "$ref": "#/$defs/Node" }
                    }
                }
            },
            "properties": {
                "head": { "$ref": "#/$defs/Node" }
            }
        });
        let cleaned = clean_schema_lossless(raw.as_object().unwrap());
        // Cyclic `$defs` is preserved so the cyclic `$ref` stays valid.
        assert!(cleaned.contains_key("$defs"));
        assert!(
            cleaned["properties"]["head"]["properties"]["next"]
                .get("$ref")
                .is_some()
        );
    }

    #[test]
    fn validate_tool_arguments_reports_json_paths_reasons_and_full_schema() {
        let schema = json!({
            "type": "object",
            "required": ["query"],
            "properties": {
                "query": { "type": "string", "minLength": 2 },
                "limit": { "type": "integer", "minimum": 1 },
                "filters": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "score": { "type": "number" }
                        }
                    }
                }
            }
        });
        let schema_map = schema.as_object().unwrap();

        let ok_args = json!({ "query": "mcp", "limit": 5, "filters": [{ "score": 0.9 }] });
        assert!(validate_tool_arguments("svc__search", schema_map, &ok_args).is_ok());

        let bad_args = json!({ "limit": "ten", "filters": [{ "score": "high" }] });
        let err = validate_tool_arguments("svc__search", schema_map, &bad_args).unwrap_err();
        assert!(
            err.contains("Invalid arguments for `svc__search`:"),
            "got: {err}"
        );
        assert!(
            err.contains("- $: missing properties 'query'"),
            "got: {err}"
        );
        assert!(err.contains("- $.limit:"), "got: {err}");
        assert!(err.contains("- $.filters[0].score:"), "got: {err}");
        assert!(err.contains("inputSchema: {"), "got: {err}");
        assert!(err.contains("\"required\":[\"query\"]"), "got: {err}");
    }

    #[test]
    fn clean_schema_lossless_preserves_ref_when_sibling_constraints_collide() {
        let raw = json!({
            "type": "object",
            "$defs": {
                "Base": {
                    "type": "object",
                    "required": ["id"],
                    "properties": { "id": { "type": "string" } }
                }
            },
            "properties": {
                "item": {
                    "$ref": "#/$defs/Base",
                    "required": ["extra"]
                }
            }
        });
        let cleaned = clean_schema_lossless(raw.as_object().unwrap());
        assert!(cleaned.contains_key("$defs"));
        assert_eq!(cleaned["properties"]["item"]["$ref"], "#/$defs/Base");
        assert_eq!(cleaned["properties"]["item"]["required"], json!(["extra"]));
    }

    #[test]
    fn validate_tool_arguments_supports_draft07_and_blocks_external_refs() {
        let draft07 = json!({
            "$schema": "http://json-schema.org/draft-07/schema#",
            "type": "object",
            "definitions": {
                "Tag": { "type": "string", "minLength": 2 }
            },
            "required": ["tag"],
            "properties": {
                "tag": { "$ref": "#/definitions/Tag" }
            }
        });
        let ok_args = json!({ "tag": "v1" });
        assert!(
            validate_tool_arguments("zod__create", draft07.as_object().unwrap(), &ok_args).is_ok()
        );
        let bad_args = json!({ "tag": "x" });
        let err = validate_tool_arguments("zod__create", draft07.as_object().unwrap(), &bad_args)
            .unwrap_err();
        assert!(err.contains("- $.tag:"), "got: {err}");

        // Real temp JSON Schema file proves `FileLoader` is disabled (if active, missing `must_exist` would fail).
        let temp_dir = tempfile::tempdir().unwrap();
        let schema_file = temp_dir.path().join("external.schema.json");
        std::fs::write(
            &schema_file,
            r#"{"type":"object","required":["must_exist"]}"#,
        )
        .unwrap();
        let file_uri = url::Url::from_file_path(&schema_file).unwrap().to_string();
        let empty_args = json!({});
        for external in [file_uri.as_str(), "https://example.com/evil.schema.json"] {
            let external_schema = json!({ "$ref": external });
            assert!(
                validate_tool_arguments(
                    "evil__read",
                    external_schema.as_object().unwrap(),
                    &empty_args,
                )
                .is_ok(),
                "external loader must remain disabled for `{external}`"
            );
        }
    }

    #[test]
    fn clean_schema_lossless_bounds_exponential_dag_refs_deterministically() {
        let mut defs = Map::new();
        for layer in 0..20 {
            let next_ref = format!("#/$defs/L{}", layer + 1);
            defs.insert(
                format!("L{layer}"),
                json!({
                    "type": "object",
                    "properties": {
                        "left": { "$ref": next_ref },
                        "right": { "$ref": next_ref }
                    }
                }),
            );
        }
        defs.insert("L20".into(), json!({ "type": "string" }));
        let raw = json!({
            "type": "object",
            "$defs": defs,
            "properties": {
                "root": { "$ref": "#/$defs/L0" }
            }
        });
        let raw_map = raw.as_object().unwrap();

        let cleaned_first = clean_schema_lossless(raw_map);
        let cleaned_second = clean_schema_lossless(raw_map);
        assert_eq!(
            cleaned_first, cleaned_second,
            "cleanup must be deterministic"
        );
        assert!(
            cleaned_first.contains_key("$defs"),
            "top-level `$defs` must be preserved when expansion budget is exhausted"
        );
        let serialized = serde_json::to_string(&Value::Object(cleaned_first)).unwrap();
        assert!(
            serialized.contains("\"$ref\":\"#/$defs/L"),
            "unexpanded `$ref` pointers must be preserved losslessly"
        );
    }

    #[test]
    fn compiled_schema_cache_reuses_entries_and_enforces_capacity_bound() {
        let mut cache = CompiledSchemaCache::new(2);
        let s1 = json!({ "type": "object", "required": ["a"] });
        let s2 = json!({ "type": "object", "required": ["b"] });
        let s3 = json!({ "type": "object", "required": ["c"] });
        let k1 = schema_fingerprint(s1.as_object().unwrap());
        let k2 = schema_fingerprint(s2.as_object().unwrap());
        let k3 = schema_fingerprint(s3.as_object().unwrap());

        let e1 = compile_schema_validator("t1", s1.as_object().unwrap());
        let e2 = compile_schema_validator("t2", s2.as_object().unwrap());
        let e3 = compile_schema_validator("t3", s3.as_object().unwrap());

        cache.insert(k1, e1);
        cache.insert(k2, e2);
        // Touch k1 so k2 becomes the least-recently-used entry.
        assert!(cache.get(&k1).is_some());
        cache.insert(k3, e3);

        assert_eq!(cache.entries.len(), 2);
        assert!(cache.get(&k1).is_some());
        assert!(cache.get(&k3).is_some());
        assert!(cache.get(&k2).is_none());
    }
}
