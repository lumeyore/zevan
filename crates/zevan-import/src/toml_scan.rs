//! 只读 TOML 解析与 JSON 转换辅助

use serde_json::{Map as JsonMap, Number as JsonNumber, Value as JsonValue};
use toml_edit::{Document, Item, TableLike, Value};

/// 将单个 TOML 值节点转换为等价 JSON 值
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

/// 将 TOML 表节点转换为 JSON 对象
fn toml_table_like_to_json(tbl: &dyn TableLike) -> JsonValue {
    let mut map = JsonMap::new();
    for (k, item) in tbl.iter() {
        if let Some(v) = toml_item_to_json(item) {
            map.insert(k.to_string(), v);
        }
    }
    JsonValue::Object(map)
}

/// 将 TOML 项节点转换为 JSON 值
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

/// 解析 Codex TOML 文本并提取 `mcp_servers` 下的服务定义列表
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
