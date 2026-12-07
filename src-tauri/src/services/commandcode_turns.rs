pub(crate) fn report_turn_finished(lines: &[String]) -> bool {
    let mut finished = false;
    for line in lines {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let Some(kind) = value
            .get("type")
            .or_else(|| value.get("event"))
            .or_else(|| value.get("kind"))
            .and_then(serde_json::Value::as_str)
        else {
            continue;
        };
        match kind {
            "turn_complete" | "turn_completed" => finished = true,
            "user_turn" | "user_input" | "tool_use" | "tool_call" => finished = false,
            "message"
                if value
                    .get("message")
                    .and_then(|message| {
                        crate::services::transcript_reader::adapters::commandcode::commandcode_message_activity(message)
                    })
                    .is_some() =>
            {
                finished = false;
            }
            _ => {}
        }
    }
    finished
}

#[cfg(test)]
#[path = "commandcode_turns_tests.rs"]
mod tests;
