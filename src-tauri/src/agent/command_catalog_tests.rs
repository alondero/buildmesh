use super::*;
use crate::env::test_helpers::TestDir;
use crate::models::Provider;

fn write(root: &Path, path: &str, text: &str) {
    let file = root.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

fn named<'a>(commands: &'a [HarnessCommand], name: &str) -> &'a HarnessCommand {
    commands
        .iter()
        .find(|command| command.name == name)
        .unwrap_or_else(|| panic!("{name} is missing from {commands:?}"))
}

#[test]
fn claude_code_lists_what_it_reported() {
    let adapter = Provider::Anthropic.adapter();
    assert!(adapter
        .parse_command_report(r#"{"type":"active_goal","value":null}"#)
        .is_none());
    let commands = adapter
        .parse_command_report(
            r#"{"type":"control_response","response":{"subtype":"success","request_id":"commands","response":{"commands":[
            {"name":"ship","description":"Ship it (project)","argumentHint":"<env>","source":"project","descriptionEnding":" (project)"},
            {"name":"docs","description":"Docs","argumentHint":"","aliases":["skills:docs"],"source":"synced"},
            {"name":"verify","description":"Long text for the model","menuDescription":"Try your change","builtin":true}]}}}"#,
        )
        .unwrap()
        .unwrap();
    let ship = named(&commands, "ship");
    assert_eq!(ship.insert, "/ship");
    assert_eq!(ship.description.as_deref(), Some("Ship it"));
    assert_eq!(ship.arguments.as_deref(), Some("<env>"));
    assert_eq!(ship.origin, HarnessCommandOrigin::Project);
    assert_eq!(ship.kind, HarnessCommandKind::Skill);
    let docs = named(&commands, "docs");
    assert_eq!(docs.origin, HarnessCommandOrigin::Personal);
    assert_eq!(docs.aliases, ["skills:docs"]);
    assert_eq!(docs.arguments, None);
    let verify = named(&commands, "verify");
    assert_eq!(verify.origin, HarnessCommandOrigin::BuiltIn);
    assert_eq!(verify.kind, HarnessCommandKind::Command);
    assert_eq!(verify.description.as_deref(), Some("Try your change"));
}

#[test]
fn codex_skills_take_its_own_mark_and_leave_out_the_disabled() {
    let adapter = Provider::Codex.adapter();
    assert!(adapter
        .parse_command_report(r#"{"id":1,"result":{}}"#)
        .is_none());
    let commands = adapter
        .parse_command_report(
            r#"{"id":2,"result":{"data":[{"cwd":"/w","skills":[
            {"name":"hello","description":"Says hello","scope":"repo","enabled":true},
            {"name":"off","description":"Off","scope":"user","enabled":false},
            {"name":"imagegen","description":"Long","interface":{"shortDescription":"Make images"},"scope":"system","enabled":true}]}]}}"#,
        )
        .unwrap()
        .unwrap();
    assert_eq!(commands.len(), 2);
    assert_eq!(named(&commands, "hello").insert, "$hello");
    assert_eq!(
        named(&commands, "imagegen").description.as_deref(),
        Some("Make images")
    );
    assert!(adapter
        .parse_command_report(r#"{"id":2,"error":{"message":"no"}}"#)
        .unwrap()
        .is_err());
}

#[test]
fn folders_give_the_skills_a_harness_reads() {
    let dir = TestDir::new("command_catalog");
    let root = dir.path();
    let repo = root.join("repo");
    let home = root.join("home");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    write(
        &repo,
        ".claude/skills/verify-ui/SKILL.md",
        "---\nname: verify-ui\ndescription: >\n  Check the\n  screen\nargument-hint: \"[page]\"\n---\nbody: no\n",
    );
    write(
        &repo,
        ".opencode/commands/ship.md",
        "---\ndescription: 'Ship it'\n---\n",
    );
    write(
        &repo,
        ".claude/skills/hidden/SKILL.md",
        "---\nuser-invocable: false\n---\n",
    );
    write(&repo, ".claude/skills/notes.md", "not a skill");
    write(
        &home,
        ".claude/skills/verify-ui/SKILL.md",
        "---\ndescription: The personal one\n---\n",
    );
    write(&home, ".agents/skills/plain/SKILL.md", "No header");
    let inner = repo.join("packages/app");
    std::fs::create_dir_all(&inner).unwrap();

    let commands = tidy(in_folders(
        Provider::OpenCode2.adapter(),
        &inner,
        Some(&home),
        None,
    ));

    let names: Vec<&str> = commands
        .iter()
        .map(|command| command.name.as_str())
        .collect();
    assert_eq!(names, ["ship", "verify-ui", "plain"]);
    let verify = named(&commands, "verify-ui");
    assert_eq!(verify.description.as_deref(), Some("Check the screen"));
    assert_eq!(verify.arguments.as_deref(), Some("[page]"));
    assert_eq!(verify.origin, HarnessCommandOrigin::Project);
    assert_eq!(named(&commands, "ship").kind, HarnessCommandKind::Command);
    assert_eq!(
        named(&commands, "plain").origin,
        HarnessCommandOrigin::Personal
    );
}

#[test]
fn a_folder_outside_git_does_not_read_its_parents() {
    let dir = TestDir::new("command_catalog_no_git");
    let inner = dir.path().join("inner");
    std::fs::create_dir_all(&inner).unwrap();
    if dir
        .path()
        .ancestors()
        .any(|folder| folder.join(".git").exists())
    {
        return;
    }
    assert_eq!(project_folders(&inner), vec![inner]);
}

#[test]
fn an_entry_that_would_type_more_than_one_word_is_left_out() {
    let command = |insert: &str, description: &str| HarnessCommand {
        name: "x".into(),
        insert: insert.into(),
        description: Some(description.into()),
        arguments: None,
        aliases: Vec::new(),
        kind: HarnessCommandKind::Skill,
        origin: HarnessCommandOrigin::Project,
    };
    let kept = tidy(vec![
        command("/a\r", "return"),
        command("/a b", "space"),
        command("/a\u{1b}", "escape"),
        command("/a", &"word ".repeat(200)),
        command("/a", "again"),
    ]);
    assert_eq!(kept.len(), 1);
    let description = kept[0].description.as_deref().unwrap();
    assert!(description.chars().count() <= MAX_DESCRIPTION_CHARS);
    assert!(description.ends_with('…'));
}

#[cfg(unix)]
mod conversation {
    use super::*;

    fn shell(script: &str) -> Command {
        use std::os::unix::process::CommandExt;
        let mut command = Command::new("/bin/sh");
        command.args(["-c", script]).process_group(0);
        command
    }

    #[test]
    fn input_stays_open_until_the_answer() {
        let answer = converse(
            shell("read first; echo noise; exec 3<&0; (cat <&3 >/dev/null; echo closed) & sleep 0.2; echo \"got $first\"; sleep 60"),
            "question\n",
            Duration::from_secs(20),
            |line| match line {
                "closed" => Some(Err("input was closed first".into())),
                line => line.strip_prefix("got ").map(|text| Ok(text.to_string())),
            },
        );
        assert_eq!(answer.unwrap(), "question");
    }

    #[test]
    fn an_exit_without_an_answer_is_an_error() {
        let answer = converse::<()>(shell("echo hello"), "", Duration::from_secs(20), |_| None);
        assert!(answer.unwrap_err().contains("exited without an answer"));
    }

    #[test]
    fn silence_ends_at_the_deadline() {
        let answer = converse::<()>(shell("sleep 60"), "", Duration::from_millis(200), |_| None);
        assert!(answer.unwrap_err().contains("no answer"));
    }
}

#[test]
fn a_harness_that_would_open_in_another_folder_is_not_asked() {
    let share = Path::new(r"\\server\share\repo");
    let shim = Path::new(r"C:\npm\codex.cmd");
    assert!(opens_elsewhere(EnvType::Windows, Some(shim), share));
    assert!(!opens_elsewhere(
        EnvType::Windows,
        Some(shim),
        Path::new(r"C:\repo")
    ));
    assert!(!opens_elsewhere(
        EnvType::Windows,
        Some(Path::new(r"C:\bin\claude.exe")),
        share
    ));
    assert!(opens_elsewhere(EnvType::WindowsInterop, None, share));
}

fn entry(name: &str, origin: HarnessCommandOrigin) -> HarnessCommand {
    HarnessCommand {
        name: name.to_string(),
        insert: format!("/{name}"),
        description: None,
        arguments: None,
        aliases: Vec::new(),
        kind: HarnessCommandKind::Command,
        origin,
    }
}

#[test]
fn a_long_report_keeps_the_projects_own_commands() {
    let mut reported: Vec<HarnessCommand> = (0..MAX_COMMANDS)
        .map(|n| entry(&format!("built-in-{n}"), HarnessCommandOrigin::BuiltIn))
        .collect();
    reported.push(entry("ship", HarnessCommandOrigin::Project));
    let kept = tidy(reported);
    assert_eq!(kept.len(), MAX_COMMANDS);
    assert_eq!(kept[0].name, "ship");
}

fn found(reported: bool) -> HarnessCommands {
    HarnessCommands {
        commands: Vec::new(),
        reported,
        menu_keys: "/".to_string(),
    }
}

#[test]
fn a_report_is_held_longer_than_a_fallback() {
    let start = Instant::now();
    for (reported, held_for) in [(true, REPORT_TTL), (false, FAILURE_TTL)] {
        let cache = CommandCache::default();
        let looks = std::cell::Cell::new(0);
        let read_at = |after: Duration| {
            cache.get_or_look(
                "a".into(),
                || start + after,
                || {
                    looks.set(looks.get() + 1);
                    found(reported)
                },
            )
        };
        read_at(Duration::ZERO);
        read_at(held_for - Duration::from_secs(1));
        assert_eq!(looks.get(), 1);
        read_at(held_for);
        assert_eq!(looks.get(), 2);
    }
}

#[test]
fn a_full_cache_drops_only_the_folder_read_longest_ago() {
    let start = Instant::now();
    let cache = CommandCache::default();
    for n in 0..=MAX_CACHED_FOLDERS {
        let at = start + Duration::from_millis(n as u64);
        cache.get_or_look(n.to_string(), || at, || found(true));
    }
    let slots = cache.slots.lock().unwrap();
    assert_eq!(slots.len(), MAX_CACHED_FOLDERS);
    assert!(!slots.contains_key("0"));
    assert!(slots.contains_key("1"));
}

#[test]
fn codex_folders_follow_the_nodes_login() {
    let root = TestDir::new("command-catalog-login");
    write(root.path(), "home/.codex/skills/usual/SKILL.md", "");
    write(root.path(), "work/skills/office/SKILL.md", "");
    let (project, home) = (root.path().join("repo"), root.path().join("home"));
    let login = root.path().join("work");
    let names = |login: Option<&Path>| -> Vec<String> {
        in_folders(Provider::Codex.adapter(), &project, Some(&home), login)
            .into_iter()
            .map(|command| command.name)
            .collect()
    };
    assert_eq!(names(None), ["usual"]);
    assert_eq!(names(Some(&login)), ["office"]);
}

#[test]
fn claude_code_waits_for_the_answer_to_its_own_question() {
    let adapter = Provider::Anthropic.adapter();
    let other = r#"{"type":"control_response","response":{"request_id":"other","response":{}}}"#;
    assert!(adapter.parse_command_report(other).is_none());
}
