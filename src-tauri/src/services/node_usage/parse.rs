use serde_json::Value;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct TokenCounts {
    pub input: i64,
    pub output: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub reasoning: i64,
}

impl TokenCounts {
    fn is_zero(&self) -> bool {
        *self == Self::default()
    }

    pub(crate) fn max(self, other: Self) -> Self {
        Self {
            input: self.input.max(other.input),
            output: self.output.max(other.output),
            cache_read: self.cache_read.max(other.cache_read),
            cache_write: self.cache_write.max(other.cache_write),
            reasoning: self.reasoning.max(other.reasoning),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UsageRecord {
    pub key: String,
    pub occurred_at: Option<i64>,
    pub subagent: bool,
    pub counts: TokenCounts,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ContextReading {
    pub used_tokens: i64,
    pub window_tokens: Option<i64>,
    pub observed_at: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ParsedUsage {
    pub records: Vec<UsageRecord>,
    pub context: Option<ContextReading>,
    pub model: Option<String>,
}

fn timestamp(value: &Value) -> Option<i64> {
    let stamp = value.get("timestamp")?.as_str()?;
    chrono::DateTime::parse_from_rfc3339(stamp)
        .ok()
        .map(|stamp| stamp.timestamp())
}

fn int(value: &Value, pointer: &str) -> i64 {
    value
        .pointer(pointer)
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0)
}

pub(crate) fn parse_claude(
    lines: impl Iterator<Item = String>,
    subagent_file: bool,
) -> ParsedUsage {
    let mut parsed = ParsedUsage::default();
    let mut index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for line in lines {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if value.get("type").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(usage) = value.pointer("/message/usage").filter(|u| u.is_object()) else {
            continue;
        };
        let counts = TokenCounts {
            input: int(usage, "/input_tokens"),
            output: int(usage, "/output_tokens"),
            cache_read: int(usage, "/cache_read_input_tokens"),
            cache_write: int(usage, "/cache_creation_input_tokens"),
            reasoning: 0,
        };
        if counts.is_zero() {
            continue;
        }
        let Some(id) = value
            .pointer("/message/id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let sidechain = value.get("isSidechain").and_then(Value::as_bool) == Some(true);
        let subagent = subagent_file || sidechain;
        let occurred_at = timestamp(&value);
        let key = format!("claude:{id}");
        match index.get(&key) {
            Some(&at) => {
                let record = &mut parsed.records[at];
                record.counts = record.counts.max(counts);
                record.subagent |= subagent;
                record.occurred_at = record.occurred_at.or(occurred_at);
            }
            None => {
                index.insert(key.clone(), parsed.records.len());
                parsed.records.push(UsageRecord {
                    key,
                    occurred_at,
                    subagent,
                    counts,
                });
            }
        }
        if !subagent {
            parsed.context = Some(ContextReading {
                used_tokens: counts.input + counts.cache_read + counts.cache_write,
                window_tokens: None,
                observed_at: occurred_at,
            });
            if let Some(model) = value
                .pointer("/message/model")
                .and_then(Value::as_str)
                .filter(|model| !model.is_empty() && !model.starts_with('<'))
            {
                parsed.model = Some(model.to_string());
            }
        }
    }
    parsed
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct CodexCumulative {
    pub input: i64,
    pub cached: i64,
    pub output: i64,
    pub reasoning: i64,
}

impl CodexCumulative {
    fn read(total: &Value) -> Option<Self> {
        total.is_object().then(|| Self {
            input: int(total, "/input_tokens"),
            cached: int(total, "/cached_input_tokens"),
            output: int(total, "/output_tokens"),
            reasoning: int(total, "/reasoning_output_tokens"),
        })
    }

    fn covers(&self, earlier: &Self) -> bool {
        self.input >= earlier.input
            && self.cached >= earlier.cached
            && self.output >= earlier.output
            && self.reasoning >= earlier.reasoning
    }

    pub(crate) fn encode(&self) -> String {
        format!(
            "{}:{}:{}:{}",
            self.input, self.cached, self.output, self.reasoning
        )
    }

    pub(crate) fn decode(state: &str) -> Option<Self> {
        let mut parts = state.split(':').map(|part| part.parse::<i64>().ok());
        let decoded = Self {
            input: parts.next()??,
            cached: parts.next()??,
            output: parts.next()??,
            reasoning: parts.next()??,
        };
        parts.next().is_none().then_some(decoded)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct CodexParsed {
    pub usage: ParsedUsage,
    pub last: Option<CodexCumulative>,
}

pub(crate) fn parse_codex(
    lines: impl Iterator<Item = String>,
    previous: Option<CodexCumulative>,
) -> CodexParsed {
    let mut parsed = CodexParsed {
        last: previous,
        ..CodexParsed::default()
    };
    for line in lines {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let kind = value.get("type").and_then(Value::as_str);
        let payload = value.get("payload");
        if kind == Some("turn_context") {
            if let Some(model) = payload
                .and_then(|p| p.get("model"))
                .and_then(Value::as_str)
                .filter(|model| !model.is_empty())
            {
                parsed.usage.model = Some(model.to_string());
            }
            continue;
        }
        if kind != Some("event_msg")
            || payload.and_then(|p| p.get("type")).and_then(Value::as_str) != Some("token_count")
        {
            continue;
        }
        let Some(info) = payload
            .and_then(|p| p.get("info"))
            .filter(|i| i.is_object())
        else {
            continue;
        };
        let occurred_at = timestamp(&value);
        if let Some(last) = info.get("last_token_usage").filter(|l| l.is_object()) {
            let total = int(last, "/total_tokens");
            let used = if total > 0 {
                total - int(last, "/reasoning_output_tokens")
            } else {
                int(last, "/input_tokens") + int(last, "/output_tokens")
            };
            parsed.usage.context = Some(ContextReading {
                used_tokens: used.max(0),
                window_tokens: info
                    .get("model_context_window")
                    .and_then(Value::as_i64)
                    .filter(|window| *window > 0),
                observed_at: occurred_at,
            });
        }
        let Some(cumulative) = info
            .get("total_token_usage")
            .and_then(CodexCumulative::read)
        else {
            continue;
        };
        let base = match parsed.last {
            Some(prev) if prev == cumulative => continue,
            Some(prev) if cumulative.covers(&prev) => prev,
            _ => CodexCumulative::default(),
        };
        parsed.last = Some(cumulative);
        let input = cumulative.input - base.input;
        let cached = cumulative.cached - base.cached;
        let counts = TokenCounts {
            input: (input - cached).max(0),
            output: cumulative.output - base.output,
            cache_read: cached,
            cache_write: 0,
            reasoning: cumulative.reasoning - base.reasoning,
        };
        if counts.is_zero() {
            continue;
        }
        parsed.usage.records.push(UsageRecord {
            key: match occurred_at {
                Some(at) => format!("codex:{at}:{}", cumulative.encode()),
                None => format!("codex:{}", cumulative.encode()),
            },
            occurred_at,
            subagent: false,
            counts,
        });
    }
    parsed
}

#[cfg(test)]
#[path = "parse_tests.rs"]
mod tests;
