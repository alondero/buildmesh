use tauri::Manager;

use crate::companion::CompanionState;
use crate::http::app_handle;
use crate::http::read_status::serialized_or_500;
use crate::http::response::Response;
use crate::http::router::ParsedRequest;
use crate::models::RoomRecipient;
use crate::services::mesh_room::{self, RoomError};

#[derive(serde::Deserialize, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "RoomSendRequest.ts")]
#[serde(deny_unknown_fields)]
pub struct RoomSendRequest {
    pub text: String,
    pub recipients: Vec<RoomRecipient>,
}

pub async fn list(req: &ParsedRequest) -> Response {
    let mesh_id = req.id0();
    if let Some(after) = req.query_param("after") {
        let Ok(after) = after.parse::<i64>() else {
            return Response::json_error("400 Bad Request", "`after` must be a whole number.");
        };
        return match crate::blocking::run_blocking_typed("http_mesh_room_page", move || {
            crate::services::relay::channel_page(mesh_id, after)
        })
        .await
        {
            Ok(page) => serialized_or_500("200 OK", &page),
            Err(error) => failure(&error),
        };
    }
    match crate::blocking::run_blocking_typed("http_mesh_room_list", move || {
        mesh_room::list(mesh_id)
    })
    .await
    {
        Ok(messages) => serialized_or_500("200 OK", &messages),
        Err(error) => failure(&error),
    }
}

pub async fn send(req: &ParsedRequest) -> Response {
    let mesh_id = req.id0();
    let request: RoomSendRequest = match serde_json::from_slice(&req.body) {
        Ok(request) => request,
        Err(error) => {
            return Response::json_error(
                "400 Bad Request",
                &format!("Invalid request body: {error}"),
            )
        }
    };
    let Some(app) = app_handle() else {
        return unavailable();
    };
    let companion = app.state::<CompanionState>().inner().clone();
    match mesh_room::send(app, &companion, mesh_id, request.text, request.recipients).await {
        Ok(outcome) => serialized_or_500("200 OK", &outcome),
        Err(error) => failure(&error),
    }
}

fn failure(error: &RoomError) -> Response {
    Response::json_error(error.status(), error.message())
}

fn unavailable() -> Response {
    Response::json_error(
        "503 Service Unavailable",
        "The desktop is not ready to answer for this room yet.",
    )
}

#[cfg(test)]
#[path = "room_tests.rs"]
mod tests;
