//! Deterministic canonicalization of MCP tool catalogs and JSON Schema key order.

use std::{collections::BTreeMap, sync::Arc};

use rmcp::model::Tool;
use serde_json::{Map, Value};

/// Recursively sorts JSON object keys lexicographically while preserving array order.
pub(crate) fn canonicalize_json_value(value: Value) -> Value {
    match value {
        Value::Object(map) => Value::Object(canonicalize_json_object(&map)),
        Value::Array(items) => {
            Value::Array(items.into_iter().map(canonicalize_json_value).collect())
        }
        other => other,
    }
}

/// Recursively sorts keys across all levels of a JSON object map.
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

/// Canonicalizes input and output schema key ordering of a single tool in place.
pub(crate) fn canonicalize_tool_in_place(tool: &mut Tool) {
    tool.input_schema = Arc::new(canonicalize_json_object(&tool.input_schema));
    if let Some(ref output_schema) = tool.output_schema {
        tool.output_schema = Some(Arc::new(canonicalize_json_object(output_schema)));
    }
}

/// Canonicalizes tool ordering and schema key ordering across a tool slice.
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
