use tauri::Manager;

use crate::companion::CompanionState;
use crate::http::app_handle;
use crate::http::read_status::serialized_or_500;
use crate::http::response::Response;
use crate::http::router::ParsedRequest;

#[derive(serde::Deserialize, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "CompanionRespondRequest.ts")]
#[serde(deny_unknown_fields)]
pub struct CompanionRespondRequest {
    pub revision: u32,
    pub approved: bool,
}

pub async fn active(_req: &ParsedRequest) -> Response {
    let Some(app) = app_handle() else {
        return unavailable();
    };
    serialized_or_500("200 OK", &app.state::<CompanionState>().snapshot())
}

pub async fn action(req: &ParsedRequest) -> Response {
    let Some(action) = req.path.rsplit('/').next() else {
        return not_found();
    };
    match action {
        "cancel" => cancel(req).await,
        "respond" => respond(req).await,
        _ => not_found(),
    }
}

async fn cancel(req: &ParsedRequest) -> Response {
    let Some(task_id) = task_id(req) else {
        return not_found();
    };
    let Some(app) = app_handle() else {
        return unavailable();
    };
    match crate::commands::companion::companion_cancel_task(
        app.clone(),
        app.state::<CompanionState>(),
        task_id,
    ) {
        Ok(()) => Response::empty("204 No Content"),
        Err(message) => Response::json_error("409 Conflict", &message),
    }
}

async fn respond(req: &ParsedRequest) -> Response {
    let Some(task_id) = task_id(req) else {
        return not_found();
    };
    let request: CompanionRespondRequest = match serde_json::from_slice(&req.body) {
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
    match crate::commands::companion::companion_respond_confirmation(
        app.state::<CompanionState>(),
        task_id,
        request.revision,
        request.approved,
    ) {
        Ok(()) => Response::empty("204 No Content"),
        Err(message) => Response::json_error("409 Conflict", &message),
    }
}

fn task_id(req: &ParsedRequest) -> Option<String> {
    let rest = req.path.strip_prefix("/api/companion/")?;
    let (id, _action) = rest.rsplit_once('/')?;
    (!id.is_empty() && !id.contains('/')).then(|| id.to_string())
}

fn not_found() -> Response {
    Response::json_error("404 Not Found", "No such Companion action.")
}

fn unavailable() -> Response {
    Response::json_error(
        "503 Service Unavailable",
        "The desktop is not ready to answer for Companion yet.",
    )
}

#[cfg(test)]
#[path = "companion_tests.rs"]
mod tests;
