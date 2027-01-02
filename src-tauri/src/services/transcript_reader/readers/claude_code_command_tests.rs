use super::*;

#[test]
fn a_slash_command_reads_back_as_it_was_typed() {
    let parsed = parse_turns(
        [
            r#"{"type":"user","message":{"role":"user","content":"<command-message>ship</command-message>\n<command-name>/ship</command-name>\n<command-args>prod now</command-args>"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"<command-name>/init</command-name>\n<command-args></command-args>"}}"#,
            r#"{"type":"user","message":{"role":"user","content":"Explain <command-name>x</command-name>"}}"#,
        ]
        .into_iter()
        .map(str::to_string),
        10,
    );
    let texts: Vec<&str> = parsed.turns.iter().map(|turn| turn.text.as_str()).collect();
    assert_eq!(
        texts,
        [
            "/ship prod now",
            "/init",
            "Explain <command-name>x</command-name>"
        ]
    );
}

#[test]
fn what_a_command_adds_for_the_model_is_not_something_the_person_said() {
    let lines = [
        r#"{"type":"user","message":{"role":"user","content":"<command-message>hi</command-message>\n<command-name>/hi</command-name>\n<command-args>3</command-args>"}}"#,
        r##"{"type":"user","isMeta":true,"message":{"role":"user","content":[{"type":"text","text":"Base directory for this skill: /w/.claude/skills/hi\n\n# Hi"}]}}"##,
        r#"{"type":"system","subtype":"local_command","content":"<command-name>/context</command-name>"}"#,
        r###"{"type":"user","isMeta":true,"message":{"role":"user","content":"## Context Usage"}}"###,
    ];
    let parsed = parse_turns(lines.into_iter().map(str::to_string), 10);
    assert_eq!(parsed.turns.len(), 1);
    assert_eq!(parsed.turns[0].text, "/hi 3");
}
