use crate::commands::prompt_library::prompts_response;
use crate::http::response::Response;
use crate::http::router::ParsedRequest;

pub async fn list(_req: &ParsedRequest) -> Response {
    prompts_response(
        crate::commands::run_blocking("http_list_prompts", || {
            crate::commands::prompt_library::list_blocking()
        })
        .await,
    )
}

#[cfg(test)]
#[path = "prompts_tests.rs"]
mod tests;
