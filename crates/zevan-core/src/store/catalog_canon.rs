//! MCP 工具目录与 JSON Schema 键序确定性规范化

use std::{collections::BTreeMap, sync::Arc};

use rmcp::model::Tool;
use serde_json::{Map, Value};

/// 递归按字典序重排 JSON 对象键，保持数组元素语义顺序不变
pub(crate) fn canonicalize_json_value(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(canonicalize_json_object(&map)),
        Value::Array(items) => {
            Value::Array(items.into_iter().map(canonicalize_json_value).collect())
        }
        other => other,
    }
}

/// 按字典序重排 JSON 对象各层级键序
pub(crate) fn canonicalize_json_object(map: &Map<String, Value>) -> Map<String, Value> {
    let mut ordered: BTreeMap<&str, &Value> = BTreeMap::new();
    for (key, val) in map {
        ordered.insert(key.as_str(), val);
    }
    let mut out = Map::with_capacity(ordered.len());
    for (key, val) in ordered {
        out.insert(key.to_string(), canonicalize_json_value(val.clone()));
    }
    out
}

/// 就地规范化单个工具的输入输出 Schema 键序
pub(crate) fn canonicalize_tool_in_place(tool: &mut Tool) {
    tool.input_schema = Arc::new(canonicalize_json_object(&tool.input_schema));
    if let Some(ref output_schema) = tool.output_schema {
        tool.output_schema = Some(Arc::new(canonicalize_json_object(output_schema)));
    }
}

/// 规范化工具列表顺序及各工具 Schema 键序
pub(crate) fn canonicalize_tools(tools: &[Tool]) -> Vec<Tool> {
    let mut normalized: Vec<Tool> = tools
        .iter()
        .cloned()
        .map(|mut tool| {
            canonicalize_tool_in_place(&mut tool);
            tool
        })
        .collect();
    normalized.sort_by(|a, b| {
        a.name
            .as_ref()
            .cmp(b.name.as_ref())
            .then_with(|| {
                a.title
                    .as_deref()
                    .unwrap_or("")
                    .cmp(b.title.as_deref().unwrap_or(""))
            })
            .then_with(|| {
                a.description
                    .as_deref()
                    .unwrap_or("")
                    .cmp(b.description.as_deref().unwrap_or(""))
            })
    });
    normalized
}
