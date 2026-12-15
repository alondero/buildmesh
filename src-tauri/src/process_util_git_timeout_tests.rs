use super::{git_command, run_command_with_timeout};
use std::io::{ErrorKind, Read};
use std::net::TcpListener;
use std::thread;
use std::time::{Duration, Instant};

const FETCH_DEADLINE: Duration = crate::git::sync::SPAWN_FETCH_TIMEOUT;
const OBSERVER_SLACK: Duration = Duration::from_secs(30);

#[test]
fn git_fetch_deadline_names_the_operation_and_closes_its_http_transport() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/private-remote", listener.local_addr().unwrap());
    let checkout = tempfile::tempdir().unwrap();
    git2::Repository::init(checkout.path()).unwrap();
    let mut cmd = git_command();
    cmd.current_dir(checkout.path())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            checkout.path().join("no-global-config"),
        )
        .args(["-c", "http.proxy=", "fetch", &url]);

    let log = tempfile::NamedTempFile::new().unwrap();
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(log.reopen().unwrap())
        .finish();
    let transport = thread::spawn(move || observe_http_transport(listener, FETCH_DEADLINE));
    let result = tracing::subscriber::with_default(subscriber, || {
        run_command_with_timeout(cmd, "git fetch", FETCH_DEADLINE)
    });
    transport.join().unwrap();
    assert_eq!(
        result.unwrap_err(),
        format!("git fetch timed out after {}s", FETCH_DEADLINE.as_secs())
    );

    let log = std::fs::read_to_string(log.path()).unwrap();
    assert!(
        log.contains(&format!(
            r#"Git subprocess deadline exceeded operation="fetch" timeout_ms={}"#,
            FETCH_DEADLINE.as_millis()
        )),
        "{log}"
    );
    assert!(!log.contains(&url), "{log}");
}

fn observe_http_transport(listener: TcpListener, fetch_deadline: Duration) {
    listener.set_nonblocking(true).unwrap();
    let accept_deadline = Instant::now() + fetch_deadline + OBSERVER_SLACK;
    let mut connection = loop {
        match listener.accept() {
            Ok((connection, _)) => break connection,
            Err(error)
                if error.kind() == ErrorKind::WouldBlock && Instant::now() < accept_deadline =>
            {
                thread::sleep(Duration::from_millis(20));
            }
            Err(error) => panic!("Git did not reach the HTTP transport: {error}"),
        }
    };
    connection.set_nonblocking(false).unwrap();
    connection
        .set_read_timeout(Some(fetch_deadline + OBSERVER_SLACK))
        .unwrap();
    let mut request = Vec::new();
    let closed = connection.read_to_end(&mut request);
    assert!(request.starts_with(b"GET /private-remote/info/refs"));
    assert!(
        closed.is_ok() || closed.unwrap_err().kind() == ErrorKind::ConnectionReset,
        "git's HTTP helper still holds the connection after the deadline"
    );
}
