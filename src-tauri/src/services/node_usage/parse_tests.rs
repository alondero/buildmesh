use super::*;

fn lines<'a>(raw: &'a [&'a str]) -> impl Iterator<Item = String> + 'a {
    raw.iter().map(|line| line.to_string())
}

fn claude_assistant(id: &str, sidechain: bool, usage: &str, stamp: &str) -> String {
    format!(
        r#"{{"type":"assistant","isSidechain":{sidechain},"timestamp":"{stamp}","uuid":"u-{id}-{stamp}","message":{{"id":"{id}","model":"claude-opus-5-5","role":"assistant","usage":{usage}}}}}"#
    )
}

#[test]
fn claude_counts_each_request_once_across_its_content_block_lines() {
    let first = claude_assistant(
        "msg_1",
        false,
        r#"{"input_tokens":10,"cache_creation_input_tokens":200,"cache_read_input_tokens":3000,"output_tokens":1}"#,
        "2026-12-01T10:00:00Z",
    );
    let second = claude_assistant(
        "msg_1",
        false,
        r#"{"input_tokens":10,"cache_creation_input_tokens":200,"cache_read_input_tokens":3000,"output_tokens":450}"#,
        "2026-12-01T10:00:01Z",
    );
    let other = claude_assistant(
        "msg_2",
        false,
        r#"{"input_tokens":5,"cache_creation_input_tokens":0,"cache_read_input_tokens":3200,"output_tokens":20}"#,
        "2026-12-01T10:01:00Z",
    );
    let user = r#"{"type":"user","message":{"role":"user","content":"hi"}}"#.to_string();
    let parsed = parse_claude(vec![user, first, second, other].into_iter(), false);

    assert_eq!(parsed.records.len(), 2);
    assert_eq!(parsed.records[0].key, "claude:msg_1");
    assert_eq!(
        parsed.records[0].counts,
        TokenCounts {
            input: 10,
            output: 450,
            cache_read: 3000,
            cache_write: 200,
            reasoning: 0
        }
    );
    assert_eq!(parsed.records[0].occurred_at, Some(1_796_119_200));
    assert!(!parsed.records[0].subagent);
    assert_eq!(parsed.model.as_deref(), Some("claude-opus-5-5"));
    assert_eq!(
        parsed.context,
        Some(ContextReading {
            used_tokens: 5 + 3200,
            window_tokens: None,
            observed_at: Some(1_796_119_260),
        })
    );
}

#[test]
fn claude_marks_sidechain_and_subagent_file_records_without_moving_context() {
    let main = claude_assistant(
        "msg_main",
        false,
        r#"{"input_tokens":1,"output_tokens":2,"cache_read_input_tokens":100}"#,
        "2026-12-01T10:00:00Z",
    );
    let side = claude_assistant(
        "msg_side",
        true,
        r#"{"input_tokens":7,"output_tokens":8,"cache_read_input_tokens":9000}"#,
        "2026-12-01T10:05:00Z",
    );
    let parsed = parse_claude(vec![main, side].into_iter(), false);
    assert!(!parsed.records[0].subagent);
    assert!(parsed.records[1].subagent);
    assert_eq!(parsed.context.unwrap().used_tokens, 101);

    let child = claude_assistant(
        "msg_child",
        false,
        r#"{"input_tokens":3,"output_tokens":4}"#,
        "2026-12-01T10:06:00Z",
    );
    let parsed = parse_claude(std::iter::once(child), true);
    assert!(parsed.records[0].subagent);
    assert_eq!(
        parsed.context, None,
        "a subagent's prompt is not the node's context"
    );
}

#[test]
fn claude_skips_zero_usage_malformed_and_non_assistant_lines() {
    let zero = claude_assistant(
        "msg_zero",
        false,
        r#"{"input_tokens":0,"output_tokens":0}"#,
        "2026-12-01T10:00:00Z",
    );
    let parsed = parse_claude(
        lines(&[
            "not json",
            r#"{"type":"summary","summary":"x"}"#,
            r#"{"type":"assistant","message":{"id":"msg_nousage"}}"#,
            r#"{"type":"assistant","uuid":"u-1","message":{"usage":{"input_tokens":7,"output_tokens":3}}}"#,
        ])
        .chain(std::iter::once(zero)),
        false,
    );
    assert_eq!(parsed, ParsedUsage::default());
}

fn codex_token_count(stamp: &str, input: i64, cached: i64, output: i64, reasoning: i64) -> String {
    format!(
        r#"{{"timestamp":"{stamp}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{input},"cached_input_tokens":{cached},"output_tokens":{output},"reasoning_output_tokens":{reasoning},"total_tokens":{}}},"last_token_usage":{{"input_tokens":900,"cached_input_tokens":800,"output_tokens":50,"reasoning_output_tokens":20,"total_tokens":950}},"model_context_window":272000}},"rate_limits":null}}}}"#,
        input + output
    )
}

#[test]
fn codex_turns_cumulative_totals_into_per_request_deltas() {
    let turn_context =
        r#"{"timestamp":"2026-12-01T10:00:00Z","type":"turn_context","payload":{"model":"gpt-5.2-codex"}}"#
            .to_string();
    let first = codex_token_count("2026-12-01T10:00:05Z", 1000, 600, 100, 40);
    let repeated = codex_token_count("2026-12-01T10:00:06Z", 1000, 600, 100, 40);
    let rate_only =
        r#"{"type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{}}}"#
            .to_string();
    let second = codex_token_count("2026-12-01T10:01:00Z", 2500, 1800, 160, 50);
    let parsed = parse_codex(
        vec![turn_context, first, repeated, rate_only, second].into_iter(),
        None,
    );

    let records = &parsed.usage.records;
    assert_eq!(records.len(), 2, "a repeated event adds nothing");
    assert_eq!(
        records[0].counts,
        TokenCounts {
            input: 400,
            output: 100,
            cache_read: 600,
            cache_write: 0,
            reasoning: 40
        }
    );
    assert_eq!(
        records[1].counts,
        TokenCounts {
            input: 300,
            output: 60,
            cache_read: 1200,
            cache_write: 0,
            reasoning: 10
        }
    );
    assert_eq!(records[1].key, "codex:1796119260:2500:1800:160:50");
    assert_eq!(parsed.usage.model.as_deref(), Some("gpt-5.2-codex"));
    assert_eq!(
        parsed.usage.context,
        Some(ContextReading {
            used_tokens: 930,
            window_tokens: Some(272_000),
            observed_at: Some(1_796_119_260),
        })
    );
    assert_eq!(
        parsed.last,
        Some(CodexCumulative {
            input: 2500,
            cached: 1800,
            output: 160,
            reasoning: 50
        })
    );
}

#[test]
fn codex_resumes_the_delta_chain_and_restarts_when_totals_go_back() {
    let previous = CodexCumulative::decode("1000:600:100:40");
    assert_eq!(
        previous.map(|p| p.encode()).as_deref(),
        Some("1000:600:100:40")
    );
    let next = codex_token_count("2026-12-01T11:00:00Z", 1100, 650, 130, 40);
    let parsed = parse_codex(std::iter::once(next), previous);
    assert_eq!(
        parsed.usage.records[0].counts,
        TokenCounts {
            input: 50,
            output: 30,
            cache_read: 50,
            cache_write: 0,
            reasoning: 0
        }
    );

    let reset = codex_token_count("2026-12-01T12:00:00Z", 300, 0, 10, 0);
    let parsed = parse_codex(std::iter::once(reset), previous);
    assert_eq!(parsed.usage.records[0].counts.input, 300);
    assert_eq!(parsed.usage.records[0].counts.output, 10);
}

#[test]
fn codex_state_decode_rejects_malformed_state() {
    assert_eq!(CodexCumulative::decode(""), None);
    assert_eq!(CodexCumulative::decode("1:2:3"), None);
    assert_eq!(CodexCumulative::decode("1:2:3:4:5"), None);
    assert_eq!(CodexCumulative::decode("1:x:3:4"), None);
}

#[test]
fn codex_minimal_token_count_without_components_records_nothing() {
    let parsed = parse_codex(
        lines(&[
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_tokens":1234}}}"#,
        ]),
        None,
    );
    assert!(parsed.usage.records.is_empty());
}

#[test]
fn codex_keeps_requests_apart_when_totals_repeat_after_a_reset() {
    let parsed = parse_codex(
        vec![
            codex_token_count("2026-12-01T10:00:05Z", 1000, 600, 100, 40),
            codex_token_count("2026-12-01T11:00:00Z", 10, 0, 5, 0),
            codex_token_count("2026-12-01T11:05:00Z", 1000, 600, 100, 40),
        ]
        .into_iter(),
        None,
    );
    let keys: Vec<&str> = parsed
        .usage
        .records
        .iter()
        .map(|record| record.key.as_str())
        .collect();
    assert_eq!(keys.len(), 3);
    assert_ne!(keys[0], keys[2]);
}
