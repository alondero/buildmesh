use serde_json::{json, Map, Value};

use crate::http::auth::Role;
use crate::http::read_status::read_response;
use crate::http::response::Response;
use crate::http::router::{ParsedRequest, DEFAULT_LOG_TAIL};
use crate::http::routes::{coordinator, meshes, nodes, providers};
use crate::read_outcome::Unavailable;

pub const MAX_BODY_BYTES: usize = 256 * 1024;

pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26"];

const PROTOCOL_VERSION_HEADER: &str = "MCP-Protocol-Version";
const SERVER_NAME: &str = "buildmesh-coordinator";

const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;

const INSTRUCTIONS: &str = "Buildmesh Agent Nodes, read and driven through the Coordinator API. \
Call list_nodes to scan every node; needs_feedback marks a node blocked on input and its \
enrichment.last_assistant_message is the question it is asking. Call get_node_log for a node's \
recent transcript turns. To spawn, pick a mesh_id from list_meshes and a configuration_id from \
list_launch_configurations, then call spawn_node. Drive tools need a coordinator drive token. \
Mint a fresh operation_key or idempotency_key for each intended action and reuse it unchanged \
when retrying the same action, so a retry never spawns or prompts twice.";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    Read,
    Drive,
}

struct Tool {
    name: &'static str,
    title: &'static str,
    description: &'static str,
    scope: Scope,
    schema: fn() -> Value,
}

const TOOLS: &[Tool] = &[
    Tool {
        name: "list_nodes",
        title: "List Agent Nodes",
        description: "Every Agent Node across every Mesh as a Node Digest: id, name, mesh, provider, status, needs_feedback, waiting_since, last_activity and a transcript-derived enrichment that is always present and says why when it is unavailable.",
        scope: Scope::Read,
        schema: no_arguments,
    },
    Tool {
        name: "get_node",
        title: "Get one Agent Node",
        description: "The Node Digest for one Agent Node by id.",
        scope: Scope::Read,
        schema: node_id_schema,
    },
    Tool {
        name: "get_node_log",
        title: "Read a node's transcript tail",
        description: "The last turns of one node's transcript (assistant text and tool calls), raw and not summarised. A provider without a readable transcript answers a typed unavailable envelope.",
        scope: Scope::Read,
        schema: node_log_schema,
    },
    Tool {
        name: "list_launch_configurations",
        title: "List Launch Configurations",
        description: "The ordered Launch Configuration menu, including why a configuration is unavailable. Use an id from it as spawn_node's configuration_id.",
        scope: Scope::Read,
        schema: no_arguments,
    },
    Tool {
        name: "list_meshes",
        title: "List Meshes",
        description: "Every Mesh as its id and name. Use an id as spawn_node's mesh_id.",
        scope: Scope::Read,
        schema: no_arguments,
    },
    Tool {
        name: "spawn_node",
        title: "Spawn an Agent Node",
        description: "Create and start an Agent Node in a Mesh from a Launch Configuration, optionally with a first prompt. The result's outcome is active, start_pending or start_failed; every one of them carries the committed node. Requires a coordinator drive token.",
        scope: Scope::Drive,
        schema: spawn_schema,
    },
    Tool {
        name: "send_prompt",
        title: "Send a prompt to a node",
        description: "Write a prompt into a live Agent Node's input. The verdict is Delivered when the node was confirmed to consume it and Unverified when it was queued without confirmation. Requires a coordinator drive token.",
        scope: Scope::Drive,
        schema: prompt_schema,
    },
];

fn no_arguments() -> Value {
    json!({ "type": "object", "properties": {}, "additionalProperties": false })
}

fn node_id_property() -> Value {
    json!({ "type": "integer", "description": "The node id from list_nodes." })
}

fn node_id_schema() -> Value {
    json!({
        "type": "object",
        "properties": { "node_id": node_id_property() },
        "required": ["node_id"],
        "additionalProperties": false
    })
}

fn node_log_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "node_id": node_id_property(),
            "tail": {
                "type": "integer",
                "minimum": 1,
                "description": "How many recent turns to return. Defaults to 10."
            }
        },
        "required": ["node_id"],
        "additionalProperties": false
    })
}

fn spawn_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "mesh_id": { "type": "integer", "description": "A mesh id from list_meshes." },
            "configuration_id": {
                "type": "string",
                "description": "The id of a row from list_launch_configurations: a harness default or a saved Launch Configuration."
            },
            "login_id": {
                "type": "string",
                "description": "Optional harness login id from that row's logins. Omit it to use the default login."
            },
            "prompt": {
                "type": "string",
                "description": "Optional first prompt for the new node, 1 to 16000 bytes."
            },
            "operation_key": {
                "type": "string",
                "description": "A fresh unique key for this spawn. Reuse it unchanged on a retry to get the same node back."
            }
        },
        "required": ["mesh_id", "configuration_id", "operation_key"],
        "additionalProperties": false
    })
}

fn prompt_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "node_id": node_id_property(),
            "prompt": { "type": "string", "description": "The text to send." },
            "idempotency_key": {
                "type": "string",
                "description": "A fresh unique key for this prompt. Reuse it unchanged on a retry so the prompt lands once."
            }
        },
        "required": ["node_id", "prompt", "idempotency_key"],
        "additionalProperties": false
    })
}

pub fn method_not_allowed() -> Response {
    Response::json_error(
        "405 Method Not Allowed",
        "The Buildmesh MCP endpoint accepts JSON-RPC over POST only",
    )
    .with_header("Allow", "POST")
}

pub async fn handle(req: &ParsedRequest, role: Option<Role>) -> Response {
    if let Some(version) = req.header(PROTOCOL_VERSION_HEADER) {
        if !SUPPORTED_PROTOCOL_VERSIONS.contains(&version.trim()) {
            return Response::json_error(
                "400 Bad Request",
                &format!("Unsupported MCP protocol version: {}", version.trim()),
            );
        }
    }
    let message: Value = match serde_json::from_slice(&req.body) {
        Ok(value) => value,
        Err(error) => {
            return rpc_failure(
                "400 Bad Request",
                Value::Null,
                PARSE_ERROR,
                &format!("Parse error: {error}"),
            );
        }
    };
    let Some(object) = message.as_object() else {
        return rpc_failure(
            "400 Bad Request",
            Value::Null,
            INVALID_REQUEST,
            "Expected one JSON-RPC message object; batches are not supported",
        );
    };
    let Some(method) = object.get("method").and_then(Value::as_str) else {
        if object.contains_key("result") || object.contains_key("error") {
            return Response::empty("202 Accepted");
        }
        return rpc_failure(
            "400 Bad Request",
            object.get("id").cloned().unwrap_or(Value::Null),
            INVALID_REQUEST,
            "A JSON-RPC request needs a method",
        );
    };
    let Some(id) = object.get("id").cloned() else {
        return Response::empty("202 Accepted");
    };
    if id.is_null() || object.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return rpc_failure(
            "400 Bad Request",
            Value::Null,
            INVALID_REQUEST,
            "A JSON-RPC 2.0 request needs \"jsonrpc\": \"2.0\" and a non-null id",
        );
    }
    let params = object.get("params").cloned().unwrap_or(Value::Null);
    let can_drive = role == Some(Role::CoordinatorWrite);

    match method {
        "initialize" => rpc_result(id, initialize(&params)),
        "ping" => rpc_result(id, json!({})),
        "tools/list" => rpc_result(id, list_tools(can_drive)),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return rpc_error(id, INVALID_PARAMS, "tools/call needs a tool name");
            };
            let Some(tool) = TOOLS.iter().find(|tool| tool.name == name) else {
                return rpc_error(id, INVALID_PARAMS, &format!("Unknown tool: {name}"));
            };
            let arguments = match params.get("arguments") {
                None | Some(Value::Null) => Map::new(),
                Some(Value::Object(arguments)) => arguments.clone(),
                Some(_) => {
                    return rpc_error(id, INVALID_PARAMS, "Tool arguments must be an object");
                }
            };
            rpc_result(id, call_tool(tool, &arguments, can_drive).await)
        }
        other => rpc_error(id, METHOD_NOT_FOUND, &format!("Method not found: {other}")),
    }
}

fn initialize(params: &Value) -> Value {
    let requested = params.get("protocolVersion").and_then(Value::as_str);
    let version = requested
        .filter(|version| SUPPORTED_PROTOCOL_VERSIONS.contains(version))
        .unwrap_or(SUPPORTED_PROTOCOL_VERSIONS[0]);
    json!({
        "protocolVersion": version,
        "capabilities": { "tools": { "listChanged": false } },
        "serverInfo": {
            "name": SERVER_NAME,
            "title": "Buildmesh Coordinator",
            "version": env!("CARGO_PKG_VERSION")
        },
        "instructions": INSTRUCTIONS
    })
}

fn list_tools(can_drive: bool) -> Value {
    let tools: Vec<Value> = TOOLS
        .iter()
        .filter(|tool| tool.scope == Scope::Read || can_drive)
        .map(|tool| {
            let read_only = tool.scope == Scope::Read;
            json!({
                "name": tool.name,
                "title": tool.title,
                "description": tool.description,
                "inputSchema": (tool.schema)(),
                "annotations": {
                    "readOnlyHint": read_only,
                    "destructiveHint": false,
                    "idempotentHint": true,
                    "openWorldHint": false
                }
            })
        })
        .collect();
    json!({ "tools": tools })
}

async fn call_tool(tool: &Tool, arguments: &Map<String, Value>, can_drive: bool) -> Value {
    if tool.scope == Scope::Drive && !can_drive {
        return tool_error(&format!(
            "forbidden: {} needs a coordinator drive token, and this token has read scope only",
            tool.name
        ));
    }
    let response = match tool.name {
        "list_nodes" => {
            read_tool(
                "mcp_list_nodes",
                "No nodes found",
                coordinator::list_nodes_json,
            )
            .await
        }
        "get_node" => match integer_argument(arguments, "node_id") {
            Ok(node_id) => {
                read_tool("mcp_get_node", "Unknown node", move || {
                    coordinator::node_json(node_id)
                })
                .await
            }
            Err(message) => return tool_error(&message),
        },
        "get_node_log" => {
            let node_id = match integer_argument(arguments, "node_id") {
                Ok(node_id) => node_id,
                Err(message) => return tool_error(&message),
            };
            let tail = match arguments.get("tail") {
                None | Some(Value::Null) => DEFAULT_LOG_TAIL,
                Some(value) => match value.as_u64() {
                    Some(0) => DEFAULT_LOG_TAIL,
                    Some(tail) => usize::try_from(tail).unwrap_or(usize::MAX),
                    None => return tool_error("tail must be a positive integer"),
                },
            };
            read_tool("mcp_get_node_log", "Unknown node", move || {
                coordinator::log_json(node_id, tail)
            })
            .await
        }
        "list_launch_configurations" => match providers::list_json().await {
            Ok(response) => response,
            Err(failure) => read_response(&failure, "No launch configurations found"),
        },
        "list_meshes" => match meshes::coordinator_list_json().await {
            Ok(response) => response,
            Err(failure) => read_response(&failure, "No meshes found"),
        },
        "spawn_node" => match spawn_body(arguments).await {
            Ok(body) => nodes::create_from_body(&body).await,
            Err(message) => return tool_error(&message),
        },
        "send_prompt" => {
            let node_id = match integer_argument(arguments, "node_id") {
                Ok(node_id) => node_id,
                Err(message) => return tool_error(&message),
            };
            let body = json!({
                "prompt": arguments.get("prompt").cloned().unwrap_or(Value::Null),
                "idempotency_key": arguments.get("idempotency_key").cloned().unwrap_or(Value::Null),
            });
            coordinator::prompt_body(node_id, body.to_string().as_bytes()).await
        }
        other => return tool_error(&format!("Unknown tool: {other}")),
    };
    tool_result(&response)
}

async fn read_tool<F>(label: &'static str, absent_message: &str, read: F) -> Response
where
    F: FnOnce() -> Result<Response, Unavailable> + Send + 'static,
{
    match crate::commands::run_blocking_typed::<Response, Unavailable, _>(label, read).await {
        Ok(response) => response,
        Err(failure) => read_response(&failure, absent_message),
    }
}

fn integer_argument(arguments: &Map<String, Value>, name: &str) -> Result<i64, String> {
    arguments
        .get(name)
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("{name} must be an integer"))
}

async fn spawn_body(arguments: &Map<String, Value>) -> Result<Vec<u8>, String> {
    let operation_key = arguments
        .get("operation_key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .ok_or(
            "operation_key must be a non-empty string; mint one per spawn and reuse it on retry",
        )?;
    let row_id = arguments
        .get("configuration_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or("configuration_id must be a non-empty id from list_launch_configurations")?
        .to_string();
    let lookup = row_id.clone();
    let launch = crate::commands::run_blocking("mcp_spawn_launch_fields", move || {
        Ok(launch_fields(
            &crate::agent::provider_menu::available_providers(),
            &lookup,
        ))
    })
    .await?
    .ok_or_else(|| {
        format!("Unknown configuration_id {row_id:?}; pick an id from list_launch_configurations")
    })?;
    let mut body = json!({
        "mesh_id": arguments.get("mesh_id").cloned().unwrap_or(Value::Null),
        "provider": launch.provider,
        "operation_key": operation_key,
    });
    if let Some(configuration_id) = launch.configuration_id {
        body["configuration_id"] = json!(configuration_id);
    }
    for optional in ["prompt", "login_id"] {
        if let Some(value) = arguments.get(optional).filter(|value| !value.is_null()) {
            body[optional] = value.clone();
        }
    }
    Ok(body.to_string().into_bytes())
}

#[derive(Debug, PartialEq, Eq)]
struct LaunchFields {
    provider: String,
    configuration_id: Option<String>,
}

fn launch_fields(
    menu: &[crate::agent::provider::ProviderInfo],
    row_id: &str,
) -> Option<LaunchFields> {
    let row = menu.iter().find(|row| row.id == row_id)?;
    Some(match &row.configuration {
        Some(configuration) => LaunchFields {
            provider: configuration.spawn_option_id.clone(),
            configuration_id: Some(configuration.id.clone()),
        },
        None => LaunchFields {
            provider: row.id.clone(),
            configuration_id: None,
        },
    })
}

fn tool_result(response: &Response) -> Value {
    let status = response.status_code();
    let text = String::from_utf8_lossy(response.body()).into_owned();
    if (200..300).contains(&status) {
        return json!({ "content": [{ "type": "text", "text": text }], "isError": false });
    }
    let body: Value = serde_json::from_str(&text).unwrap_or(Value::String(text));
    let mut detail = json!({
        "http_status": status,
        "error": body.get("error").cloned().unwrap_or(body),
    });
    if let Some(seconds) = response
        .header("Retry-After")
        .and_then(|value| value.trim().parse::<u64>().ok())
    {
        detail["retry_after_seconds"] = json!(seconds);
    }
    json!({ "content": [{ "type": "text", "text": detail.to_string() }], "isError": true })
}

fn tool_error(message: &str) -> Value {
    json!({
        "content": [{ "type": "text", "text": json!({ "error": message }).to_string() }],
        "isError": true
    })
}

fn rpc_result(id: Value, result: Value) -> Response {
    Response::json(
        "200 OK",
        json!({ "jsonrpc": "2.0", "id": id, "result": result }).to_string(),
    )
}

fn rpc_error(id: Value, code: i64, message: &str) -> Response {
    rpc_failure("200 OK", id, code, message)
}

fn rpc_failure(status: &str, id: Value, code: i64, message: &str) -> Response {
    Response::json(
        status,
        json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message }
        })
        .to_string(),
    )
}

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;
