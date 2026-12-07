use std::collections::{BTreeMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use buildmesh_lib::circuit::classifier_eval::{
    self as eval, Answer, AnswerSource, Case, LaunchBackend, Run, Verdict,
};
use buildmesh_lib::circuit::classifier_questions::QuestionKind;
use serde_json::{json, Value};

const SNAP_ENDPOINT: &str = "https://api.subq.ai/v1/systemone";
const SNAP_DEFAULT_MODEL: &str = "subq-snap-1.3";
const PROFILE_NAME: &str = "com.alond.buildmesh";

pub fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = Options::parse(&args).and_then(|options| match options.command.as_str() {
        "export" => export(&options),
        "backends" => backends(&options),
        "run" => run(&options),
        "label" => label(&options),
        "report" => report(&options),
        _ => Err(USAGE.to_string()),
    });
    if let Err(error) = result {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

const USAGE: &str = "usage: classifier_eval <export|backends|run|label|report> [options]
  global:   --data-dir DIR   evaluation data (default %LOCALAPPDATA%\\buildmesh\\classifier-eval,
                             or BUILDMESH_CLASSIFIER_EVAL_DIR)
            --profile DIR    Buildmesh profile with buildmesh.db and preferences.json
                             (default %APPDATA%\\com.alond.buildmesh)
  export:   --since DATE (default 30 days ago)  --limit N (default 300)
  run:      --backend launch:<launch configuration id> | snap[:<model>]
            --concurrency N (default 4 for launch, 8 for snap)  --cases N (first N cases only)
  label:    --audit N (also spot-check N agreed answers)  --port P (default 8765)
  report:   --run ID ... (default: the latest run of every backend)";

struct Options {
    command: String,
    data_dir: PathBuf,
    profile: PathBuf,
    values: BTreeMap<String, Vec<String>>,
}

impl Options {
    fn parse(args: &[String]) -> Result<Self, String> {
        let command = args.first().cloned().ok_or(USAGE)?;
        let mut values: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut rest = args[1..].iter();
        while let Some(flag) = rest.next() {
            let name = flag
                .strip_prefix("--")
                .ok_or_else(|| format!("unexpected argument {flag:?}\n{USAGE}"))?;
            let value = rest
                .next()
                .ok_or_else(|| format!("--{name} needs a value"))?;
            values.entry(name.into()).or_default().push(value.clone());
        }
        let env_dir = |name: &str| std::env::var_os(name).map(PathBuf::from);
        let data_dir = values
            .remove("data-dir")
            .and_then(|mut v| v.pop())
            .map(PathBuf::from)
            .or_else(|| env_dir("BUILDMESH_CLASSIFIER_EVAL_DIR"))
            .or_else(|| {
                env_dir("LOCALAPPDATA").map(|d| d.join("buildmesh").join("classifier-eval"))
            })
            .ok_or("set --data-dir")?;
        let profile = values
            .remove("profile")
            .and_then(|mut v| v.pop())
            .map(PathBuf::from)
            .or_else(|| env_dir("APPDATA").map(|d| d.join(PROFILE_NAME)))
            .ok_or("set --profile")?;
        Ok(Self {
            command,
            data_dir,
            profile,
            values,
        })
    }

    fn one(&self, name: &str) -> Option<&str> {
        self.values
            .get(name)
            .and_then(|v| v.last())
            .map(String::as_str)
    }

    fn number(&self, name: &str) -> Result<Option<usize>, String> {
        self.one(name)
            .map(|value| {
                value
                    .parse()
                    .map_err(|_| format!("--{name} must be a number"))
            })
            .transpose()
    }

    fn path(&self, file: &str) -> PathBuf {
        self.data_dir.join(file)
    }
}

fn read_jsonl<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Vec<T>, String> {
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("{}: {error}", path.display())),
    };
    BufReader::new(file)
        .lines()
        .enumerate()
        .filter(|(_, line)| line.as_ref().map_or(true, |l| !l.trim().is_empty()))
        .map(|(n, line)| {
            let line = line.map_err(|error| error.to_string())?;
            serde_json::from_str(&line)
                .map_err(|error| format!("{}:{}: {error}", path.display(), n + 1))
        })
        .collect()
}

fn write_jsonl<T: serde::Serialize>(path: &Path, items: &[T]) -> Result<(), String> {
    let mut text = String::new();
    for item in items {
        text.push_str(&serde_json::to_string(item).map_err(|e| e.to_string())?);
        text.push('\n');
    }
    write_atomic(path, text.as_bytes())
}

fn append_jsonl<T: serde::Serialize>(path: &Path, items: &[T]) -> Result<(), String> {
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("{}: {error}", path.display()))?;
    for item in items {
        let line = serde_json::to_string(item).map_err(|e| e.to_string())?;
        writeln!(file, "{line}").map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temporary = path.with_extension("tmp");
    std::fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
    std::fs::rename(&temporary, path).map_err(|error| error.to_string())
}

fn load_cases(options: &Options) -> Result<Vec<Case>, String> {
    let cases: Vec<Case> = read_jsonl(&options.path("cases.jsonl"))?;
    if cases.is_empty() {
        return Err("no cases yet: run `export` first".into());
    }
    Ok(cases)
}

fn load_runs(options: &Options) -> Result<Vec<Run>, String> {
    let directory = options.path("runs");
    let Ok(entries) = std::fs::read_dir(&directory) else {
        return Ok(Vec::new());
    };
    let mut runs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().is_some_and(|ext| ext == "json") {
            let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
            runs.push(
                serde_json::from_str::<Run>(&text)
                    .map_err(|error| format!("{}: {error}", path.display()))?,
            );
        }
    }
    runs.sort_by(|a, b| a.started_at.cmp(&b.started_at).then(a.id.cmp(&b.id)));
    Ok(runs)
}

fn latest_per_backend(runs: &[Run]) -> Vec<&Run> {
    let mut latest: BTreeMap<&str, &Run> = BTreeMap::new();
    for run in runs {
        latest.insert(&run.backend, run);
    }
    latest.into_values().collect()
}

fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn export(options: &Options) -> Result<(), String> {
    let since = options.one("since").map(str::to_owned).unwrap_or_else(|| {
        (chrono::Utc::now() - chrono::Duration::days(30))
            .format("%Y-%m-%d")
            .to_string()
    });
    let limit = options.number("limit")?.unwrap_or(300);
    let ledger = options.profile.join("buildmesh.db");
    let conn = rusqlite::Connection::open_with_flags(
        &ledger,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("{}: {error}", ledger.display()))?;
    let export = eval::export_cases(&conn, &since)?;
    let found = export.cases.len();
    let mut cases = eval::sample(export.cases, limit);
    let previous: Vec<Case> = read_jsonl(&options.path("cases.jsonl"))?;
    let mut ids: std::collections::BTreeSet<String> = cases.iter().map(|c| c.id.clone()).collect();
    let mut kept = 0;
    for case in previous {
        if ids.insert(case.id.clone()) {
            cases.push(case);
            kept += 1;
        }
    }
    cases.sort_by(|a, b| a.id.cmp(&b.id));
    write_jsonl(&options.path("cases.jsonl"), &cases)?;
    println!(
        "{found} distinct classifier reports since {since}; dataset now holds {} cases ({kept} kept from the previous export)",
        cases.len()
    );
    for (reason, count) in &export.skipped {
        println!("  skipped {count:>5}  {reason}");
    }
    let mut by_question: BTreeMap<(QuestionKind, &str), usize> = BTreeMap::new();
    for case in &cases {
        *by_question
            .entry((case.question, &case.origin.recorded))
            .or_default() += 1;
    }
    for ((question, recorded), count) in by_question {
        println!("  {count:>5}  {} (recorded {recorded})", question.name());
    }
    println!("written to {}", options.path("cases.jsonl").display());
    Ok(())
}

fn profile_copy(options: &Options) -> Result<(tempfile::TempDir, PathBuf), String> {
    let temporary = tempfile::tempdir().map_err(|e| e.to_string())?;
    let name = options
        .profile
        .file_name()
        .ok_or("--profile must name a directory")?;
    let copy = temporary.path().join(name);
    std::fs::create_dir_all(&copy).map_err(|e| e.to_string())?;
    std::fs::copy(
        options.profile.join("preferences.json"),
        copy.join("preferences.json"),
    )
    .map_err(|error| {
        format!(
            "{}: {error}",
            options.profile.join("preferences.json").display()
        )
    })?;
    Ok((temporary, copy))
}

fn backends(options: &Options) -> Result<(), String> {
    let text = std::fs::read_to_string(options.profile.join("preferences.json"))
        .map_err(|e| e.to_string())?;
    let prefs: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let current = prefs["circuit_classifier_provider"].as_str().unwrap_or("");
    println!("Saved launch configurations (use --backend launch:<id>):");
    for configuration in prefs["spawn_configurations"]
        .as_array()
        .into_iter()
        .flatten()
    {
        let id = configuration["id"].as_str().unwrap_or("");
        println!(
            "  {}{id}  {} ({}, model {})",
            if id == current { "* " } else { "  " },
            configuration["name"].as_str().unwrap_or(""),
            configuration["harness_id"].as_str().unwrap_or("?"),
            configuration["model"].as_str().unwrap_or("default"),
        );
    }
    println!("* = the configured Circuit classifier\nDecision model: --backend snap[:<model>] (default {SNAP_DEFAULT_MODEL}; needs SUBQ_API_KEY)");
    Ok(())
}

type BackendFactory = Box<dyn Fn() -> Result<Backend, String> + Send + Sync>;

enum Backend {
    Launch(Box<LaunchBackend>),
    Snap(Snap),
}

impl Backend {
    fn classify(&self, case: &Case) -> Verdict {
        let question = case.question.question();
        let started = Instant::now();
        let mut verdict = Verdict {
            case_id: case.id.clone(),
            verdict: None,
            probabilities: None,
            confidence: None,
            latency_ms: 0,
            error: None,
        };
        match self {
            Backend::Launch(launch) => {
                match launch.classify(&question.one_word_prompt(&case.report)) {
                    Ok(classification) => verdict.verdict = Some(classification.token().into()),
                    Err(error) => verdict.error = Some(error),
                }
            }
            Backend::Snap(snap) => match snap.decide(question, &case.report) {
                Ok(answer) => {
                    verdict.verdict = Some(answer.verdict.token().into());
                    verdict.probabilities = Some(answer.probabilities);
                    verdict.confidence = answer.confidence;
                }
                Err(error) => verdict.error = Some(error),
            },
        }
        verdict.latency_ms = started.elapsed().as_millis() as u64;
        verdict
    }
}

struct Snap {
    client: reqwest::blocking::Client,
    key: String,
    model: String,
}

impl Snap {
    fn new(model: &str) -> Result<Self, String> {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            let _ = rustls::crypto::ring::default_provider().install_default();
        }
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            client,
            key: subq_key()?,
            model: model.into(),
        })
    }

    fn decide(
        &self,
        question: &buildmesh_lib::circuit::classifier_questions::ClassifierQuestion,
        report: &str,
    ) -> Result<eval::SnapAnswer, String> {
        let body = eval::snap_request(&self.model, question, report);
        let mut delay = Duration::from_secs(2);
        for attempt in 1..=4 {
            let response = self
                .client
                .post(SNAP_ENDPOINT)
                .bearer_auth(&self.key)
                .json(&body)
                .send();
            let retry = match response {
                Ok(response) => {
                    let status = response.status();
                    let text = response.text().unwrap_or_default();
                    if status.is_success() {
                        let value: Value = serde_json::from_str(&text)
                            .map_err(|e| format!("Snap response: {e}"))?;
                        return eval::parse_snap_response(question, &value);
                    }
                    let error = format!(
                        "Snap HTTP {status}: {}",
                        text.chars().take(300).collect::<String>()
                    );
                    if status.as_u16() == 429 || status.is_server_error() {
                        error
                    } else {
                        return Err(error);
                    }
                }
                Err(error) => format!("Snap request failed: {error}"),
            };
            if attempt == 4 {
                return Err(retry);
            }
            std::thread::sleep(delay);
            delay *= 2;
        }
        unreachable!()
    }
}

fn subq_key() -> Result<String, String> {
    if let Some(key) = std::env::var("SUBQ_API_KEY")
        .ok()
        .filter(|k| !k.trim().is_empty())
    {
        return Ok(key.trim().to_owned());
    }
    #[cfg(windows)]
    {
        let output = std::process::Command::new("reg")
            .args(["query", r"HKCU\Environment", "/v", "SUBQ_API_KEY"])
            .output();
        if let Ok(output) = output {
            let text = String::from_utf8_lossy(&output.stdout);
            for line in text.lines() {
                let mut parts = line.split_whitespace();
                if parts.next() == Some("SUBQ_API_KEY") {
                    let _kind = parts.next();
                    if let Some(key) = parts.next().filter(|k| !k.is_empty()) {
                        return Ok(key.to_owned());
                    }
                }
            }
        }
    }
    Err("SUBQ_API_KEY is not set: see docs/development/classifier-eval.md".into())
}

fn run(options: &Options) -> Result<(), String> {
    let backend_spec = options.one("backend").ok_or("run needs --backend")?;
    let mut cases = load_cases(options)?;
    if let Some(limit) = options.number("cases")? {
        cases.truncate(limit);
    }
    let (_profile_dir, backend_name, concurrency, factory): (
        Option<tempfile::TempDir>,
        String,
        usize,
        BackendFactory,
    ) = if let Some(selection) = backend_spec.strip_prefix("launch:") {
        let (directory, copy) = profile_copy(options)?;
        let probe = LaunchBackend::open(&copy, selection)?;
        let name = format!(
            "launch:{}",
            probe.name.clone().unwrap_or_else(|| selection.into())
        );
        let selection = selection.to_owned();
        (
            Some(directory),
            name,
            options.number("concurrency")?.unwrap_or(4),
            Box::new(move || {
                LaunchBackend::open(&copy, &selection)
                    .map(|launch| Backend::Launch(Box::new(launch)))
            }),
        )
    } else if backend_spec == "snap" || backend_spec.starts_with("snap:") {
        let model = backend_spec
            .strip_prefix("snap:")
            .unwrap_or(SNAP_DEFAULT_MODEL)
            .to_owned();
        Snap::new(&model)?;
        (
            None,
            format!("snap:{model}"),
            options.number("concurrency")?.unwrap_or(8),
            Box::new(move || Snap::new(&model).map(Backend::Snap)),
        )
    } else {
        return Err(format!("unknown backend {backend_spec:?}\n{USAGE}"));
    };
    let started_at = now();
    let id = format!(
        "{}-{}",
        chrono::Utc::now().format("%Y%m%dT%H%M%SZ"),
        backend_name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '.' {
                c
            } else {
                '-'
            })
            .collect::<String>()
    );
    let path = options.path("runs").join(format!("{id}.json"));
    let total = cases.len();
    println!("{id}: {total} cases, {concurrency} at a time");
    let queue = Arc::new(Mutex::new(cases.into_iter().collect::<VecDeque<Case>>()));
    let record = Arc::new(Mutex::new(Run {
        id: id.clone(),
        backend: backend_name,
        started_at,
        fingerprints: eval::current_fingerprints(),
        verdicts: Vec::new(),
    }));
    let factory = Arc::new(factory);
    let workers: Vec<_> = (0..concurrency.max(1))
        .map(|_| {
            let queue = Arc::clone(&queue);
            let record = Arc::clone(&record);
            let factory = Arc::clone(&factory);
            let path = path.clone();
            std::thread::spawn(move || -> Result<(), String> {
                let backend = factory()?;
                loop {
                    let Some(case) = queue.lock().unwrap().pop_front() else {
                        return Ok(());
                    };
                    let verdict = backend.classify(&case);
                    let mut run = record.lock().unwrap();
                    run.verdicts.push(verdict);
                    let done = run.verdicts.len();
                    let last = run.verdicts.last().unwrap();
                    println!(
                        "[{done:>4}/{total}] {} {:<9} {:>6} ms{}",
                        case.id,
                        last.verdict.as_deref().unwrap_or("FAILED"),
                        last.latency_ms,
                        last.error
                            .as_deref()
                            .map(|e| format!("  {}", e.chars().take(120).collect::<String>()))
                            .unwrap_or_default()
                    );
                    let text = serde_json::to_vec_pretty(&*run).map_err(|e| e.to_string())?;
                    write_atomic(&path, &text)?;
                }
            })
        })
        .collect();
    for worker in workers {
        worker
            .join()
            .map_err(|_| "a worker panicked".to_string())??;
    }
    let run = record.lock().unwrap();
    let failures = run.verdicts.iter().filter(|v| v.verdict.is_none()).count();
    println!("saved {} ({failures} failed)", path.display());
    Ok(())
}

fn label(options: &Options) -> Result<(), String> {
    let cases = load_cases(options)?;
    let runs = load_runs(options)?;
    let latest = latest_per_backend(&runs);
    if latest.len() < 2 {
        return Err("label compares backends: run at least two backends first".into());
    }
    let answers_path = options.path("answers.jsonl");
    let entries: Vec<Answer> = read_jsonl(&answers_path)?;
    let key = eval::answer_key(&entries);
    let triage = eval::triage(&cases, &key, &latest, &now());
    append_jsonl(&answers_path, &triage.consensus)?;
    let key = eval::answer_key(&read_jsonl::<Answer>(&answers_path)?);
    println!(
        "Compared {}: {} new agreed answers added to the key, {} disagreements to review, {} with fewer than two answers.",
        latest.iter().map(|r| r.backend.as_str()).collect::<Vec<_>>().join(", "),
        triage.consensus.len(),
        triage.disagreements.len(),
        triage.unresolved
    );
    let audit = eval::audit_sample(&key, options.number("audit")?.unwrap_or(0));
    let by_id: BTreeMap<&str, &Case> = cases.iter().map(|c| (c.id.as_str(), c)).collect();
    let votes_for = |case_id: &str| -> BTreeMap<String, Value> {
        latest
            .iter()
            .map(|run| {
                let verdict = run.verdicts.iter().find(|v| v.case_id == case_id);
                (
                    run.backend.clone(),
                    json!({
                        "verdict": verdict.and_then(|v| v.verdict.clone()),
                        "probability": verdict.and_then(|v| v.chosen_probability()),
                        "error": verdict.and_then(|v| v.error.clone()),
                    }),
                )
            })
            .collect()
    };
    let item = |case_id: &str, reason: &str| -> Option<Value> {
        let case = by_id.get(case_id)?;
        let question = case.question.question();
        Some(json!({
            "case_id": case.id,
            "reason": reason,
            "question": case.question.name(),
            "instructions": question.instructions,
            "options": question.options.iter().map(|o| json!({"token": o.verdict.token(), "criterion": o.criterion})).collect::<Vec<_>>(),
            "report": case.report,
            "origin": case.origin,
            "votes": votes_for(&case.id),
            "agreed": key.get(&case.id).filter(|a| a.source == AnswerSource::Consensus).map(|a| a.answer.clone()),
        }))
    };
    let queue: Vec<Value> = triage
        .disagreements
        .iter()
        .filter_map(|d| item(&d.case_id, "disagreement"))
        .chain(audit.iter().filter_map(|id| item(id, "audit")))
        .collect();
    if queue.is_empty() {
        println!("Nothing to review.");
        return Ok(());
    }
    serve_labels(options, &answers_path, &cases, queue)
}

fn serve_labels(
    options: &Options,
    answers_path: &Path,
    cases: &[Case],
    queue: Vec<Value>,
) -> Result<(), String> {
    let port = options.number("port")?.unwrap_or(8765);
    let listener = std::net::TcpListener::bind(("127.0.0.1", port as u16))
        .map_err(|error| format!("port {port}: {error}"))?;
    println!(
        "Review {} cases at http://127.0.0.1:{port}/ — answers save as you go. Press Ctrl+C when finished.",
        queue.len()
    );
    let page = include_str!("label.html");
    let queue_json = serde_json::to_string(&queue).map_err(|e| e.to_string())?;
    let own_host = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
    let writes = Mutex::new(());
    std::thread::scope(|scope| {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let (own_host, queue_json, writes) = (&own_host, &queue_json, &writes);
            scope.spawn(move || {
                let Ok(request) = read_request(&mut stream) else {
                    return;
                };
                let trusted = own_host.contains(&request.host);
                let (status, content_type, response) =
                    match (request.method.as_str(), request.path.as_str()) {
                        _ if !trusted => ("403 Forbidden", "text/plain", "forbidden".into()),
                        ("GET", "/") => ("200 OK", "text/html; charset=utf-8", page.to_owned()),
                        ("GET", "/api/queue") => ("200 OK", "application/json", queue_json.clone()),
                        ("POST", "/api/answer") if !request.from_page => {
                            ("403 Forbidden", "text/plain", "forbidden".into())
                        }
                        ("POST", "/api/answer") => {
                            let _guard = writes.lock().unwrap_or_else(|e| e.into_inner());
                            match save_answer(answers_path, cases, &request.body) {
                                Ok(()) => ("200 OK", "application/json", "{\"ok\":true}".into()),
                                Err(error) => (
                                    "400 Bad Request",
                                    "application/json",
                                    json!({"error": error}).to_string(),
                                ),
                            }
                        }
                        _ => ("404 Not Found", "text/plain", "not found".into()),
                    };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{response}",
                    response.len()
                );
            });
        }
    });
    Ok(())
}

struct Request {
    method: String,
    path: String,
    host: String,
    from_page: bool,
    body: String,
}

fn read_request(stream: &mut std::net::TcpStream) -> Result<Request, String> {
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .map_err(|e| e.to_string())?;
    let mut reader = BufReader::new(stream.try_clone().map_err(|e| e.to_string())?);
    let mut request_line = String::new();
    reader
        .read_line(&mut request_line)
        .map_err(|e| e.to_string())?;
    let mut parts = request_line.split_whitespace();
    let mut request = Request {
        method: parts.next().unwrap_or_default().to_owned(),
        path: parts.next().unwrap_or_default().to_owned(),
        host: String::new(),
        from_page: false,
        body: String::new(),
    };
    let mut length = 0usize;
    loop {
        let mut header = String::new();
        reader.read_line(&mut header).map_err(|e| e.to_string())?;
        let header = header.trim_end();
        if header.is_empty() {
            break;
        }
        if let Some((name, value)) = header.split_once(':') {
            let value = value.trim();
            if name.eq_ignore_ascii_case("content-length") {
                length = value.parse().unwrap_or(0);
            } else if name.eq_ignore_ascii_case("host") {
                request.host = value.to_owned();
            } else if name.eq_ignore_ascii_case("x-classifier-eval") {
                request.from_page = true;
            }
        }
    }
    let mut body = vec![0; length.min(1 << 20)];
    reader.read_exact(&mut body).map_err(|e| e.to_string())?;
    request.body = String::from_utf8_lossy(&body).into_owned();
    Ok(request)
}

fn save_answer(path: &Path, cases: &[Case], body: &str) -> Result<(), String> {
    let value: Value = serde_json::from_str(body).map_err(|e| e.to_string())?;
    let answer = eval::confirmed_answer(
        cases,
        value["case_id"].as_str().ok_or("case_id missing")?,
        value["answer"].as_str().ok_or("answer missing")?,
        value["note"].as_str(),
        &now(),
    )?;
    append_jsonl(path, &[answer])
}

fn report(options: &Options) -> Result<(), String> {
    let cases = load_cases(options)?;
    let runs = load_runs(options)?;
    let selected: Vec<&Run> = match options.values.get("run") {
        Some(ids) => ids
            .iter()
            .map(|id| {
                runs.iter()
                    .find(|run| &run.id == id)
                    .ok_or(format!("no run {id}"))
            })
            .collect::<Result<_, _>>()?,
        None => latest_per_backend(&runs),
    };
    if selected.is_empty() {
        return Err("no runs yet: use `run` first".into());
    }
    let key = eval::answer_key(&read_jsonl::<Answer>(&options.path("answers.jsonl"))?);
    let confirmed = key
        .values()
        .filter(|a| a.source == AnswerSource::Confirmed)
        .count();
    let by_id: BTreeMap<String, Case> = cases.into_iter().map(|c| (c.id.clone(), c)).collect();
    let percent = |value: Option<f64>| value.map_or("–".into(), |v| format!("{:.1}%", v * 100.0));
    let ms = |value: Option<u64>| value.map_or("–".into(), |v| format!("{v}"));
    let mut out = String::new();
    let mut line = |text: String| {
        out.push_str(&text);
        out.push('\n');
    };
    line("# Circuit classifier evaluation".into());
    line(String::new());
    line(format!(
        "{} cases; answer key: {} answers ({confirmed} confirmed by a person, {} agreed by backends).",
        by_id.len(),
        key.len(),
        key.len() - confirmed
    ));
    line(
        "Agreed answers favour the backends that agreed; the confirmed column is the unbiased one."
            .into(),
    );
    line(String::new());
    line("| Backend | Run | Cases | Failed | Accuracy (confirmed) | Accuracy (all keyed) | p50 ms | p95 ms |".into());
    line("|---|---|---:|---:|---:|---:|---:|---:|".into());
    let scores: Vec<eval::Score> = selected
        .iter()
        .map(|run| eval::score(run, &by_id, &key))
        .collect();
    for score in &scores {
        line(format!(
            "| {} | {} | {} | {} | {} (n={}) | {} (n={}) | {} | {} |",
            score.backend,
            score.run_id,
            score.cases,
            score.failures,
            percent(score.confirmed.accuracy()),
            score.confirmed.scored,
            percent(score.all.accuracy()),
            score.all.scored,
            ms(score.latency_p50_ms),
            ms(score.latency_p95_ms),
        ));
    }
    for (score, run) in scores.iter().zip(&selected) {
        line(String::new());
        line(format!("## {}", score.backend));
        if !score.floors.is_empty() {
            line(String::new());
            line("Treating answers below a probability floor as \"could not tell\":".into());
            line(String::new());
            line("| Floor | Still answered | Accuracy of those |".into());
            line("|---:|---:|---:|".into());
            for floor in &score.floors {
                line(format!(
                    "| {:.1} | {} | {} |",
                    floor.floor,
                    percent(Some(floor.coverage)),
                    percent(floor.accuracy)
                ));
            }
        }
        for (question, cells) in &score.confusion {
            let wrong: Vec<String> = cells
                .iter()
                .filter(|((expected, actual), _)| expected != actual)
                .map(|((expected, actual), count)| format!("{expected}→{actual} ×{count}"))
                .collect();
            let total: usize = cells.values().sum();
            line(format!(
                "- {}: {total} keyed, mistakes: {}",
                question.name(),
                if wrong.is_empty() {
                    "none".into()
                } else {
                    wrong.join(", ")
                }
            ));
        }
        let previous = runs
            .iter()
            .rfind(|other| other.backend == run.backend && other.started_at < run.started_at);
        if let Some(previous) = previous {
            let changed: Vec<&str> = run
                .fingerprints
                .iter()
                .filter(|(name, print)| previous.fingerprints.get(*name) != Some(print))
                .map(|(name, _)| name.as_str())
                .collect();
            let delta = eval::changes(previous, run, &key);
            line(format!(
                "- Since {}: {} fixed, {} broken{}{}",
                previous.id,
                delta.fixed.len(),
                delta.broken.len(),
                if changed.is_empty() {
                    String::from("; same rules")
                } else {
                    format!("; rules changed for {}", changed.join(", "))
                },
                if delta.broken.is_empty() {
                    String::new()
                } else {
                    format!(" (broken: {})", delta.broken.join(", "))
                }
            ));
        }
    }
    print!("{out}");
    let path = options.path("reports").join(format!(
        "{}.md",
        chrono::Utc::now().format("%Y%m%dT%H%M%SZ")
    ));
    write_atomic(&path, out.as_bytes())?;
    println!("\nsaved {}", path.display());
    Ok(())
}
