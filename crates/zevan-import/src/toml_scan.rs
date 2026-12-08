//! Read-only TOML parsing and JSON conversion helpers.

use serde_json::{Map as JsonMap, Number as JsonNumber, Value as JsonValue};
use toml_edit::{Document, Item, TableLike, Value};

/// Converts a single TOML value node into an equivalent JSON value.
fn toml_value_to_json(val: &Value) -> JsonValue {
    match val {
        Value::String(s) => JsonValue::String(s.value().clone()),
        Value::Integer(i) => JsonValue::Number(JsonNumber::from(*i.value())),
        Value::Float(f) => JsonNumber::from_f64(*f.value())
            .map(JsonValue::Number)
            .unwrap_or(JsonValue::Null),
        Value::Boolean(b) => JsonValue::Bool(*b.value()),
        Value::Datetime(dt) => JsonValue::String(dt.value().to_string()),
        Value::Array(arr) => JsonValue::Array(arr.iter().map(toml_value_to_json).collect()),
        Value::InlineTable(tbl) => toml_table_like_to_json(tbl),
    }
}

/// Converts a TOML table node into a JSON object.
fn toml_table_like_to_json(tbl: &dyn TableLike) -> JsonValue {
    let mut map = JsonMap::new();
    for (k, item) in tbl.iter() {
        if let Some(v) = toml_item_to_json(item) {
            map.insert(k.to_string(), v);
        }
    }
    JsonValue::Object(map)
}

/// Converts a TOML item node into a JSON value.
fn toml_item_to_json(item: &Item) -> Option<JsonValue> {
    match item {
        Item::None => None,
        Item::Value(v) => Some(toml_value_to_json(v)),
        Item::Table(tbl) => Some(toml_table_like_to_json(tbl)),
        Item::ArrayOfTables(arr) => Some(JsonValue::Array(
            arr.iter().map(|tbl| toml_table_like_to_json(tbl)).collect(),
        )),
    }
}

/// Parses Codex TOML text and extracts server definitions under `mcp_servers`.
pub(crate) fn parse_codex_mcp_servers(raw: &str) -> Result<Vec<(String, JsonValue)>, String> {
    let doc = Document::parse(raw).map_err(|e| e.to_string())?;
    let Some(servers) = doc.get("mcp_servers").and_then(Item::as_table_like) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for (name, item) in servers.iter() {
        if let Some(val) = toml_item_to_json(item) {
            out.push((name.to_string(), val));
        }
    }
    Ok(out)
}
