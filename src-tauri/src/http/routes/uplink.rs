use crate::http::read_status::{read_response, serialized_or_500};
use crate::http::response::Response;
use crate::http::router::ParsedRequest;
use crate::read_outcome::Unavailable;
use crate::services::node_uplink::{self, SendError, UplinkDelivery, UplinkRequest};

#[derive(serde::Deserialize, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "UplinkPrompt.ts")]
#[serde(deny_unknown_fields)]
pub struct UplinkPrompt {
    pub text: String,
    pub key: String,
}

#[derive(serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "UplinkPromptSent.ts")]
pub struct UplinkPromptSent {
    pub delivery: UplinkDelivery,
}

pub async fn read(req: &ParsedRequest) -> Response {
    let node_id = req.id0();
    let turns = match req.query_param("turns").map(|turns| turns.parse::<usize>()) {
        None => None,
        Some(Ok(turns)) => Some(turns),
        Some(Err(_)) => {
            return Response::json_error("400 Bad Request", "`turns` must be a whole number.")
        }
    };
    let request = UplinkRequest {
        revision: req.query_param("revision"),
        since: req.query_param("since"),
        turns,
    };
    match crate::commands::run_blocking_typed::<_, Unavailable, _>("http_node_uplink", move || {
        node_uplink::read_blocking(node_id, &request)
    })
    .await
    {
        Ok(uplink) => serialized_or_500("200 OK", &uplink),
        Err(failure) => read_response(&failure, "Node not found"),
    }
}

pub async fn files(req: &ParsedRequest) -> Response {
    let node_id = req.id0();
    let query = req.query_param("q").unwrap_or_default();
    match crate::commands::run_blocking_typed::<_, Unavailable, _>("http_uplink_files", move || {
        node_uplink::files_blocking(node_id, &query)
    })
    .await
    {
        Ok(files) => serialized_or_500("200 OK", &files),
        Err(failure) => read_response(&failure, "Node not found"),
    }
}

pub async fn commands(req: &ParsedRequest) -> Response {
    let node_id = req.id0();
    match crate::commands::run_blocking_typed::<_, Unavailable, _>(
        "http_uplink_commands",
        move || node_uplink::commands_blocking(node_id),
    )
    .await
    {
        Ok(commands) => serialized_or_500("200 OK", &commands),
        Err(failure) => read_response(&failure, "Node not found"),
    }
}

pub async fn prompt(req: &ParsedRequest) -> Response {
    let request: UplinkPrompt = match serde_json::from_slice(&req.body) {
        Ok(request) => request,
        Err(error) => {
            return Response::json_error(
                "400 Bad Request",
                &format!("Invalid request body: {error}"),
            )
        }
    };
    match node_uplink::send(req.id0(), request.key, request.text).await {
        Ok(delivery) => serialized_or_500("200 OK", &UplinkPromptSent { delivery }),
        Err(SendError::Invalid(message)) => Response::json_error("400 Bad Request", &message),
        Err(SendError::Refused(message)) => Response::json_error("409 Conflict", &message),
        Err(SendError::Retry(message)) => Response::json_error("503 Service Unavailable", &message)
            .with_header("Retry-After", "1"),
    }
}

#[cfg(test)]
#[path = "uplink_tests.rs"]
mod tests;
