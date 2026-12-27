use crate::coordinator::reads::fair_cap;
use serde_json::{json, Value};

const CUT_NOTE: &str =
    "Result cut to fit the harness input limit; narrow the query (mesh_id, status, limit or one node) to see the rest.";
const SHELVED_NOTE: &str =
    "Only part of this result is shown. Call read_result with this result number and next_offset for more, or narrow the query.";

fn text_of(result: &Value) -> String {
    match result {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn floor_boundary(text: &str, at: usize) -> usize {
    let mut at = at.min(text.len());
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

pub(super) fn shown_bytes(result: &Value) -> usize {
    result["partial"]
        .as_str()
        .map_or_else(|| text_of(result).len(), str::len)
}

pub(super) fn cut(result: &Value, cap: usize) -> Option<Value> {
    if let Some(partial) = result["partial"].as_str() {
        if partial.len() <= cap {
            return None;
        }
        let end = floor_boundary(partial, cap);
        let mut shorter = result.clone();
        shorter["partial"] = json!(&partial[..end]);
        shorter["truncated"] = json!(true);
        if let Some(offset) = result["offset"].as_u64() {
            shorter["next_offset"] = json!(offset as usize + end);
            shorter["note"] = json!(SHELVED_NOTE);
        }
        return Some(shorter);
    }
    let text = text_of(result);
    (text.len() > cap).then(|| {
        json!({
            "truncated": true,
            "total_bytes": text.len(),
            "note": CUT_NOTE,
            "partial": &text[..floor_boundary(&text, cap)],
        })
    })
}

#[derive(Default)]
pub(super) struct Shelf(Vec<String>);

impl Shelf {
    fn put(&mut self, text: String) -> usize {
        self.0.push(text);
        self.0.len()
    }

    pub fn page(&self, result: usize, offset: usize, cap: usize) -> Result<Value, String> {
        let text = result
            .checked_sub(1)
            .and_then(|index| self.0.get(index))
            .ok_or_else(|| format!("There is no kept result {result} in this task"))?;
        let start = floor_boundary(text, offset);
        if start >= text.len() {
            return Err(format!(
                "Result {result} ends at offset {}; there is nothing after it",
                text.len()
            ));
        }
        let mut end = floor_boundary(text, start.saturating_add(cap));
        if end == start {
            end = text.len().min(start + 4);
            while !text.is_char_boundary(end) {
                end += 1;
            }
        }
        let more = end < text.len();
        let mut page = json!({
            "result": result,
            "offset": start,
            "total_bytes": text.len(),
            "truncated": more,
            "partial": &text[start..end],
        });
        if more {
            page["next_offset"] = json!(end);
            page["note"] = json!(SHELVED_NOTE);
        }
        Ok(page)
    }

    pub fn fit(&mut self, result: Value, cap: usize) -> Value {
        if shown_bytes(&result) <= cap {
            return result;
        }
        if result["partial"].is_string() {
            return cut(&result, cap).unwrap_or(result);
        }
        let number = self.put(text_of(&result));
        self.page(number, 0, cap).unwrap_or(result)
    }

    pub fn fit_all(&mut self, results: Vec<(String, Value)>, cap: usize) -> Value {
        let lengths: Vec<_> = results
            .iter()
            .map(|(_, result)| shown_bytes(result))
            .collect();
        let mut fitted: Vec<_> = results
            .into_iter()
            .map(|(tool, result)| (tool, result, false))
            .collect();
        let mut room = cap;
        loop {
            let share = fair_cap(lengths.clone(), room);
            for (_, result, shelved) in &mut fitted {
                if shown_bytes(result) > share {
                    let whole = std::mem::take(result);
                    *result = if *shelved {
                        cut(&whole, share).unwrap_or(whole)
                    } else {
                        self.fit(whole, share)
                    };
                    *shelved = true;
                }
            }
            let shown = json!({ "results": fitted.iter()
                .map(|(tool, result, _)| json!({ "tool": tool, "result": result }))
                .collect::<Vec<_>>() });
            if shown.to_string().len() <= cap || room < 512 {
                return shown;
            }
            room = room / 4 * 3;
        }
    }
}

#[cfg(test)]
#[path = "shelf_tests.rs"]
mod tests;
