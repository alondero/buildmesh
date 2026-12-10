use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub(crate) const MARKER_ENV: &str = "BUILDMESH_PERCH_TURN_MARKER";
pub(super) const MARKER_FILE: &str = "turn-started";
pub(super) const WSL_SCRIPT_FILE: &str = "perch-state-report.sh";

pub(super) const PANE_HELP: &str =
    "Usage: buildmesh pane <COMMAND>\n\nCommands:\n  split  Start a Perch sub-session for this node\n";
pub(super) const SPLIT_HELP: &str =
    "Usage: buildmesh pane split <PANE_ID> --cwd <DIR> --command <COMMAND>\n";

pub(super) const WSL_SCRIPT: &str = r#"#!/bin/sh
[ "$1" = pane ] || exit 0
if [ "$2" = --help ]; then
  printf 'Usage: buildmesh pane <COMMAND>\n\nCommands:\n  split  Start a Perch sub-session for this node\n'
  exit 0
fi
if [ "$2" = split ]; then
  if [ "$3" = --help ]; then
    printf 'Usage: buildmesh pane split <PANE_ID> --cwd <DIR> --command <COMMAND>\n'
    exit 0
  fi
  shift 2
  cwd=
  command=
  while [ $# -gt 0 ]; do
    case "$1" in
      --cwd) cwd=$2; [ $# -gt 1 ] && shift ;;
      --command) command=$2; [ $# -gt 1 ] && shift ;;
    esac
    shift
  done
  case "$command" in
    *"'--thread' "*"'--session-origin' "*) ;;
    *) exit 1 ;;
  esac
  [ -d "$cwd" ] || exit 1
  background=$(printf '%s' "$command" | sed "s/'--thread' /'run' '--thread' /")
  cd "$cwd" || exit 1
  nohup sh -c "$background" >/dev/null 2>&1 </dev/null &
  exit 0
fi
[ "$2" = report-agent ] || exit 0
case " $* " in *" --agent perch "*) ;; *) exit 0 ;; esac
shift 2
state=
message=
while [ $# -gt 0 ]; do
  case "$1" in
    --) break ;;
    --state) state=$2; [ $# -gt 1 ] && shift ;;
    --message) message=$2; [ $# -gt 1 ] && shift ;;
  esac
  shift
done
marker=$BUILDMESH_PERCH_TURN_MARKER
case "$state" in
  working|blocked) [ -n "$marker" ] && : > "$marker" ;;
  idle) { [ -n "$marker" ] && [ -e "$marker" ]; } || state=started ;;
  *) exit 0 ;;
esac
case "$BUILDMESH_SESSION_ID" in ''|*[!0-9]*) exit 0 ;; esac
client=$(command -v curl.exe || command -v curl) || exit 0
message=$(printf '%s' "$message" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g')
if [ -n "$message" ]; then
  payload=$(printf '{"hook_event_name":"%s","message":"%s"}' "$state" "$message")
else
  payload=$(printf '{"hook_event_name":"%s"}' "$state")
fi
printf '%s' "$payload" | "$client" -sf --connect-timeout 1 --max-time 2 -X POST -H 'Content-Type: application/json' --data-binary @- "http://localhost:$BUILDMESH_PORT/api/attention/$BUILDMESH_SESSION_ID" >/dev/null 2>&1
exit 0
"#;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Report {
    pub(crate) event: &'static str,
    pub(crate) message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SubSession {
    pub(crate) cwd: String,
    pub(crate) environment: Vec<(String, String)>,
    pub(crate) program: String,
    pub(crate) arguments: Vec<String>,
}

pub(crate) fn is_pane_call(args: &[String]) -> bool {
    args.first().is_some_and(|first| first == "pane")
}

fn own(args: &[String]) -> &[String] {
    args.iter()
        .position(|arg| arg == "--")
        .map_or(args, |end| &args[..end])
}

fn option<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    own(args)
        .windows(2)
        .find(|pair| pair[0] == name)
        .map(|pair| pair[1].as_str())
}

pub(crate) fn help_for(args: &[String]) -> Option<&'static str> {
    match args {
        [_, flag] if flag == "--help" => Some(PANE_HELP),
        [_, verb, flag] if verb == "split" && flag == "--help" => Some(SPLIT_HELP),
        _ => None,
    }
}

pub(crate) fn report_for(args: &[String], marker: Option<&Path>) -> Option<Report> {
    if args.get(1).map(String::as_str) != Some("report-agent")
        || option(args, "--agent") != Some("perch")
    {
        return None;
    }
    let message = option(args, "--message")
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .map(str::to_owned);
    let event = match option(args, "--state")? {
        "working" => "working",
        "blocked" => "blocked",
        "idle" if marker.is_some_and(Path::exists) => "idle",
        "idle" => "started",
        _ => return None,
    };
    if matches!(event, "working" | "blocked") {
        if let Some(marker) = marker {
            let _ = std::fs::write(marker, b"");
        }
    }
    Some(Report { event, message })
}

fn shell_words(command: &str) -> Option<Vec<String>> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut chars = command.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '\'' | '"' => {
                let text = word.get_or_insert_with(String::new);
                loop {
                    match chars.next()? {
                        end if end == ch => break,
                        inner => text.push(inner),
                    }
                }
            }
            space if space.is_whitespace() => words.extend(word.take()),
            plain => word.get_or_insert_with(String::new).push(plain),
        }
    }
    words.extend(word);
    Some(words)
}

fn assignment(word: &str) -> Option<(String, String)> {
    let (name, value) = word.split_once('=')?;
    let named = name
        .chars()
        .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == '_')
        && name.starts_with(|ch: char| ch.is_ascii_uppercase() || ch == '_');
    named.then(|| (name.to_owned(), value.to_owned()))
}

pub(crate) fn sub_session_for(args: &[String]) -> Option<SubSession> {
    if args.get(1).map(String::as_str) != Some("split") {
        return None;
    }
    let cwd = option(args, "--cwd")?.to_owned();
    let mut words = shell_words(option(args, "--command")?)?
        .into_iter()
        .peekable();
    let mut environment = Vec::new();
    while let Some(pair) = words.peek().and_then(|word| assignment(word)) {
        environment.push(pair);
        words.next();
    }
    let program = words.next()?;
    let mut arguments: Vec<String> = words.collect();
    let thread = arguments.iter().position(|arg| arg == "--thread")?;
    if !arguments[thread..]
        .iter()
        .any(|arg| arg == "--session-origin")
    {
        return None;
    }
    arguments.insert(thread, "run".into());
    Some(SubSession {
        cwd,
        environment,
        program,
        arguments,
    })
}

fn start_detached(session: &SubSession) -> std::io::Result<()> {
    let mut command = crate::process_util::command_detached(&session.program);
    command
        .args(&session.arguments)
        .envs(session.environment.iter().cloned())
        .current_dir(&session.cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    command.spawn().map(drop)
}

pub(crate) fn body(report: &Report) -> String {
    let mut payload = serde_json::Map::new();
    payload.insert("hook_event_name".into(), report.event.into());
    if let Some(message) = &report.message {
        payload.insert("message".into(), message.as_str().into());
    }
    serde_json::Value::Object(payload).to_string()
}

pub(crate) fn post(port: u16, session: &str, body: &str) -> std::io::Result<()> {
    if session.is_empty() || !session.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "the session is not a node id",
        ));
    }
    let mut stream = TcpStream::connect_timeout(
        &SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
        Duration::from_millis(500),
    )?;
    stream.set_write_timeout(Some(Duration::from_secs(1)))?;
    stream.set_read_timeout(Some(Duration::from_secs(1)))?;
    stream.set_nodelay(true)?;
    let request = format!(
        "POST /api/attention/{session} HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes())?;
    stream.flush()?;
    let mut status = [0u8; 64];
    let _ = stream.read(&mut status);
    Ok(())
}

pub(crate) fn run_if_requested() -> bool {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if !is_pane_call(&args) {
        return false;
    }
    if let Some(help) = help_for(&args) {
        let _ = std::io::stdout().write_all(help.as_bytes());
        return true;
    }
    if args.get(1).map(String::as_str) == Some("split") {
        let started = sub_session_for(&args)
            .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::InvalidInput))
            .and_then(|session| start_detached(&session));
        if started.is_err() {
            std::process::exit(1);
        }
        return true;
    }
    let marker = std::env::var_os(MARKER_ENV)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);
    let port = std::env::var("BUILDMESH_PORT")
        .ok()
        .and_then(|port| port.trim().parse::<u16>().ok());
    let session = std::env::var("BUILDMESH_SESSION_ID").unwrap_or_default();
    if let (Some(report), Some(port)) = (report_for(&args, marker.as_deref()), port) {
        let _ = post(port, session.trim(), &body(&report));
    }
    true
}

#[cfg(test)]
#[path = "state_report_tests.rs"]
mod tests;
