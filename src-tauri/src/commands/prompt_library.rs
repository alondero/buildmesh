use crate::http::response::Response;
use crate::preferences::{self, model::SavedPrompt, prompt_library, PreferencesStore};

fn list_saved_prompts_blocking(store: &PreferencesStore) -> Result<Vec<SavedPrompt>, String> {
    Ok(store.load()?.saved_prompts)
}

pub(crate) fn list_blocking() -> Result<Vec<SavedPrompt>, String> {
    list_saved_prompts_blocking(&preferences::ambient_store()?)
}

pub(crate) fn prompts_response(result: Result<Vec<SavedPrompt>, String>) -> Response {
    match result {
        Ok(prompts) => crate::http::read_status::serialized_or_500("200 OK", &prompts),
        Err(error) => Response::json_error("503 Service Unavailable", &error),
    }
}

#[tauri::command]
pub async fn list_saved_prompts() -> Result<Vec<SavedPrompt>, String> {
    super::run_blocking("list_saved_prompts", || {
        list_saved_prompts_blocking(&preferences::ambient_store()?)
    })
    .await
}

#[tauri::command]
pub async fn save_prompt(
    id: Option<String>,
    name: String,
    body: String,
) -> Result<SavedPrompt, String> {
    super::run_blocking("save_prompt", move || {
        prompt_library::save(&preferences::ambient_store()?, id, name, body)
    })
    .await
}

#[tauri::command]
pub async fn delete_saved_prompt(id: String) -> Result<(), String> {
    super::run_blocking("delete_saved_prompt", move || {
        prompt_library::delete(&preferences::ambient_store()?, &id)
    })
    .await
}

#[cfg(test)]
#[path = "prompt_library_tests.rs"]
mod tests;
