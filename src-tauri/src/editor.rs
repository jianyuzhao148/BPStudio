use bp_core::editor::{ConnectionChange, EditorGraph};
use bp_core::engine::CoreRegistry;
use bp_core::layout::NodeSize;
use bp_core::types::{BlueprintDoc, PinRef};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditorRequest {
    doc: BlueprintDoc,
    subgraph_id: Option<String>,
    snapshot_file: Option<std::path::PathBuf>,
    #[serde(default)]
    changes: Vec<ConnectionChange>,
    origin: Option<PinRef>,
    side: Option<String>,
    #[serde(default)]
    selected_ids: HashSet<String>,
    #[serde(default)]
    sizes: HashMap<String, NodeSize>,
    name: Option<String>,
}

#[cfg(test)]
pub fn run(method: &str, params: Value, registry: &CoreRegistry) -> Result<Value, String> {
    run_at(method, params, registry, None, None)
}

pub fn run_at(
    method: &str,
    params: Value,
    registry: &CoreRegistry,
    dir: Option<&std::path::Path>,
    file: Option<&std::path::Path>,
) -> Result<Value, String> {
    let request: EditorRequest =
        serde_json::from_value(params).map_err(|error| format!("画布请求无效：{error}"))?;
    let graph = EditorGraph::new(
        &request.doc,
        request.subgraph_id.as_deref(),
        &registry.specs,
    )?;
    let result = match method {
        "graph-ports" => serde_json::to_value(
            graph.ports_for_view(dir, file, request.snapshot_file.as_deref()),
        ),
        "plan-connections" => serde_json::to_value(graph.plan_connections(request.changes)?),
        "compatible-pins" => {
            let origin = request.origin.as_ref().ok_or("缺少引脚引用")?;
            let side = request.side.as_deref().ok_or("缺少引脚方向")?;
            serde_json::to_value(graph.compatible_pins(origin, side)?)
        }
        "layout-graph" => serde_json::to_value(graph.layout(&request.selected_ids, &request.sizes)),
        "collapse-subgraph" => serde_json::to_value(
            graph.collapse_subgraph(&request.selected_ids, request.name.as_deref())?,
        ),
        _ => return Err(format!("未知画布操作：{method}")),
    };
    result.map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use bp_core::catalog::create_hydrated_builtin_registry;
    use serde_json::json;

    #[test]
    fn canvas_rpc_uses_resolved_ports_replaces_connections_and_lays_out_selection() {
        let registry = create_hydrated_builtin_registry();
        let doc = json!({
            "formatVersion": 1,
            "inputs": [{"id": "numbers", "label": "Numbers", "type": "Number[]"}],
            "nodes": [
                {"id":"start","typeId":"flow.start","x":0,"y":0},
                {"id":"each","typeId":"flow.foreach","x":320,"y":0},
                {"id":"sum","typeId":"data.add","x":640,"y":0,"pinLabels":{"in":{"a":"Renamed"}}},
                {"id":"other","typeId":"data.add","x":640,"y":260}
            ],
            "edges": [
                {"from":{"nodeId":"start","pinId":"numbers"},"to":{"nodeId":"each","pinId":"items"}},
                {"from":{"nodeId":"each","pinId":"item"},"to":{"nodeId":"sum","pinId":"a"}}
            ],
            "subgraphs": [{
                "id": "nested", "name": "Nested",
                "inputs": [{"id": "text", "label": "Text", "type": "Text"}],
                "nodes": [{"id":"sub-in","typeId":"subgraph.input","x":0,"y":0}]
            }]
        });
        let ports = run("graph-ports", json!({"doc": doc}), &registry).unwrap();
        assert_eq!(ports["audit"]["start"]["tiers"], json!(["pure"]));
        let output = ports["nodes"]["each"]["out"].as_array().unwrap();
        let item = output.iter().find(|pin| pin["id"] == "item").unwrap();
        assert_eq!(item["type"], "Number");
        assert_eq!(item["multiple"], true);
        assert!(ports["invalidEdges"].as_array().unwrap().is_empty());
        let pin = ports["nodes"]["sum"]["in"]
            .as_array()
            .unwrap()
            .iter()
            .find(|pin| pin["id"] == "a")
            .unwrap();
        assert_eq!(pin["label"], "Renamed");
        assert_ne!(pin["defaultLabel"], "Renamed");
        let nested = run(
            "graph-ports",
            json!({"doc": doc, "subgraphId": "nested"}),
            &registry,
        )
        .unwrap();
        assert!(nested["nodes"]["sub-in"]["out"]
            .as_array()
            .unwrap()
            .iter()
            .any(|pin| pin["id"] == "text" && pin["type"] == "Text"));

        let suggestions = run(
            "compatible-pins",
            json!({
                "doc": doc, "origin": {"nodeId": "each", "pinId": "item"}, "side": "out",
            }),
            &registry,
        )
        .unwrap();
        assert!(suggestions
            .as_array()
            .unwrap()
            .contains(&json!({"typeId": "data.add", "pinId": "a"})));
        let change = |node, pin| {
            json!({"doc": doc, "changes": [{"edge": {
                "from": {"nodeId": node, "pinId": pin}, "to": {"nodeId": "sum", "pinId": "a"},
            }}]})
        };
        assert!(run("plan-connections", change("start", "done"), &registry).is_err());
        let plan = run("plan-connections", change("other", "value"), &registry).unwrap();
        assert_eq!(plan["replaced"], 1);
        assert_eq!(plan["edges"][0], doc["edges"][0]);
        assert_eq!(plan["edges"][1]["from"]["nodeId"], "other");

        let layout = run("layout-graph", json!({
            "doc": doc, "selectedIds": ["each", "sum"], "sizes": {"each": {"width": 500, "height": 100}},
        }), &registry).unwrap();
        assert_eq!(layout.as_object().unwrap().len(), 2);
        assert!(layout["sum"][0].as_f64().unwrap() - layout["each"][0].as_f64().unwrap() >= 500.0);

        // Verify Rust blockedSubgraphTargets prevents calling self from nested subgraph.
        assert!(nested["blockedSubgraphTargets"]["nested"].is_string());
        assert!(ports["blockedSubgraphTargets"].as_object().unwrap().is_empty());

        // Verify Rust collapse-subgraph collapses selected nodes and wires boundaries.
        let collapsed = run("collapse-subgraph", json!({
            "doc": doc, "selectedIds": ["each", "sum"], "name": "求和子图",
        }), &registry).unwrap();
        assert_eq!(collapsed["subgraphName"], "求和子图");
        let sg_id = collapsed["subgraphId"].as_str().unwrap();
        let call_id = collapsed["callNodeId"].as_str().unwrap();
        let next_nodes = collapsed["doc"]["nodes"].as_array().unwrap();
        assert!(next_nodes.iter().any(|n| n["id"] == call_id && n["config"]["subgraphId"] == sg_id));
        assert!(!next_nodes.iter().any(|n| n["id"] == "each" || n["id"] == "sum"));
    }
}
