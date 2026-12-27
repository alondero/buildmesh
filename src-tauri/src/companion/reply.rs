use super::tools::Tool;
use serde_json::Value;

pub(super) const MAX_CALLS: usize = 8;

#[derive(Debug)]
pub(super) struct Call {
    pub name: String,
    pub tool: Tool,
}

#[derive(Debug)]
pub(super) enum Reply {
    Final(String),
    One(Call),
    Many(Vec<Call>),
}

fn only_object(raw: &str) -> Result<Value, String> {
    let mut rest = raw;
    let mut found = None;
    while let Some(start) = rest.find('{') {
        let mut stream = serde_json::Deserializer::from_str(&rest[start..]).into_iter::<Value>();
        let value = stream
            .next()
            .ok_or("The reply is empty")?
            .map_err(|error| format!("The reply is not valid JSON: {error}"))?;
        rest = &rest[start + stream.byte_offset()..];
        if found.replace(value).is_some() {
            return Err(format!(
                "The reply holds several JSON objects. Return one; to run up to {MAX_CALLS} lookups together, list them in \"calls\""
            ));
        }
    }
    found.ok_or_else(|| {
        "The reply holds no JSON object. Put a finished answer in {\"response\":\"...\"}".into()
    })
}

fn call(value: &Value) -> Result<Call, String> {
    let name = value["tool"]
        .as_str()
        .ok_or("Each call needs a \"tool\" name")?
        .to_owned();
    let tool = Tool::deserialize_from(value).map_err(|error| format!("{name}: {error}"))?;
    Ok(Call { name, tool })
}

pub(super) fn parse(raw: &str) -> Result<Reply, String> {
    let value = only_object(raw)?;
    let kinds = ["response", "tool", "calls"]
        .iter()
        .filter(|field| value.get(**field).is_some())
        .count();
    if kinds != 1 {
        return Err("Return exactly one of \"response\", \"tool\" or \"calls\"".into());
    }
    if let Some(response) = value.get("response") {
        return match response.as_str() {
            Some(text) if !text.trim().is_empty() => Ok(Reply::Final(text.to_owned())),
            _ => Err("\"response\" must be the answer as non-empty Markdown text".into()),
        };
    }
    let Some(calls) = value.get("calls") else {
        return call(&value).map(Reply::One);
    };
    let calls = calls
        .as_array()
        .filter(|calls| (1..=MAX_CALLS).contains(&calls.len()))
        .ok_or_else(|| format!("\"calls\" takes a list of 1 to {MAX_CALLS} lookups"))?
        .iter()
        .map(call)
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(single) = calls.iter().find(|call| !call.tool.is_lookup()) {
        return Err(format!(
            "{} must be called on its own, outside \"calls\"",
            single.name
        ));
    }
    Ok(Reply::Many(calls))
}

#[cfg(test)]
#[path = "reply_tests.rs"]
mod tests;
