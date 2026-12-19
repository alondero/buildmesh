use tauri::Manager;

use crate::companion::CompanionState;
use crate::http::app_handle;
use crate::http::read_status::serialized_or_500;
use crate::http::response::Response;
use crate::http::router::ParsedRequest;
use crate::models::RelayTarget;
use crate::services::mesh_room::{now_ms, RoomError};
use crate::services::{relay, relay_rollup};

#[derive(serde::Deserialize, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "RelaySendRequest.ts")]
#[serde(deny_unknown_fields)]
pub struct RelaySendRequest {
    pub text: String,
    #[serde(default)]
    pub targets: Vec<RelayTarget>,
}

#[derive(serde::Deserialize, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "RelayReadRequest.ts")]
#[serde(deny_unknown_fields)]
pub struct RelayReadRequest {
    #[serde(default)]
    #[ts(optional, as = "Option<i32>")]
    pub mesh_id: Option<i64>,
    #[ts(type = "number")]
    pub read_at: i64,
}

#[derive(serde::Deserialize, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "RelayCheckInRequest.ts")]
#[serde(deny_unknown_fields)]
pub struct RelayCheckInRequest {
    #[ts(as = "i32")]
    pub mesh_id: i64,
    #[serde(default)]
    #[ts(optional, as = "Option<i32>")]
    pub node_id: Option<i64>,
    pub text: String,
}

fn number(req: &ParsedRequest, name: &str) -> Result<Option<i64>, Response> {
    match req.query_param(name) {
        None => Ok(None),
        Some(value) => value.parse::<i64>().map(Some).map_err(|_| {
            Response::json_error(
                "400 Bad Request",
                &format!("`{name}` must be a whole number."),
            )
        }),
    }
}

fn body<T: serde::de::DeserializeOwned>(req: &ParsedRequest) -> Result<T, Response> {
    serde_json::from_slice(&req.body).map_err(|error| {
        Response::json_error("400 Bad Request", &format!("Invalid request body: {error}"))
    })
}

async fn read<T, F>(label: &'static str, work: F) -> Response
where
    T: serde::Serialize + Send + 'static,
    F: FnOnce() -> Result<T, RoomError> + Send + 'static,
{
    match crate::blocking::run_blocking_typed(label, work).await {
        Ok(value) => serialized_or_500("200 OK", &value),
        Err(error) => failure(&error),
    }
}

pub async fn stream(req: &ParsedRequest) -> Response {
    let (after, limit) = match (number(req, "after"), number(req, "limit")) {
        (Ok(after), Ok(limit)) => (after, limit),
        (Err(response), _) | (_, Err(response)) => return response,
    };
    read("http_relay_stream", move || {
        relay::stream(
            after.unwrap_or_default(),
            limit.map(|limit| limit.max(1) as usize),
        )
    })
    .await
}

pub async fn rollup(_req: &ParsedRequest) -> Response {
    read("http_relay_rollup", || relay_rollup::rollup(now_ms())).await
}

pub async fn unread(_req: &ParsedRequest) -> Response {
    read("http_relay_unread", relay::unread).await
}

pub async fn digest(req: &ParsedRequest) -> Response {
    let mesh_id = req.id0();
    read("http_relay_digest", move || {
        relay_rollup::digest(mesh_id, now_ms())
    })
    .await
}

pub async fn mark_read(req: &ParsedRequest) -> Response {
    let request: RelayReadRequest = match body(req) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let Some(app) = app_handle() else {
        return unavailable();
    };
    let app = app.clone();
    match crate::blocking::run_blocking_typed("http_relay_read", move || {
        relay::mark_read(&app, request.mesh_id, request.read_at)
    })
    .await
    {
        Ok(()) => Response::empty("204 No Content"),
        Err(error) => failure(&error),
    }
}

pub async fn send(req: &ParsedRequest) -> Response {
    let request: RelaySendRequest = match body(req) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let Some(app) = app_handle() else {
        return unavailable();
    };
    let companion = app.state::<CompanionState>().inner().clone();
    match relay::send(app, &companion, request.text, request.targets).await {
        Ok(outcome) => serialized_or_500("200 OK", &outcome),
        Err(error) => failure(&error),
    }
}

pub async fn check_in(req: &ParsedRequest) -> Response {
    let request: RelayCheckInRequest = match body(req) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let Some(app) = app_handle() else {
        return unavailable();
    };
    let app = app.clone();
    match crate::blocking::run_blocking_typed("http_relay_check_in", move || {
        relay::check_in(&app, request.mesh_id, request.node_id, &request.text)
    })
    .await
    {
        Ok(()) => Response::empty("204 No Content"),
        Err(error) => failure(&error),
    }
}

fn failure(error: &RoomError) -> Response {
    Response::json_error(error.status(), error.message())
}

fn unavailable() -> Response {
    Response::json_error(
        "503 Service Unavailable",
        "The desktop is not ready to answer for Relay yet.",
    )
}

#[cfg(test)]
#[path = "relay_tests.rs"]
mod tests;
