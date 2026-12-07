use super::{git_command, run_command_with_timeout};
use std::io::{ErrorKind, Read};
use std::net::TcpListener;
use std::thread;
use std::time::{Duration, Instant};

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
    let transport = thread::spawn(move || observe_http_transport(listener));
    let result = tracing::subscriber::with_default(subscriber, || {
        run_command_with_timeout(cmd, "git fetch", Duration::from_secs(4))
    });
    transport.join().unwrap();
    assert_eq!(result.unwrap_err(), "git fetch timed out after 4s");

    let log = std::fs::read_to_string(log.path()).unwrap();
    assert!(
        log.contains(r#"Git subprocess deadline exceeded operation="fetch" timeout_ms=4000"#),
        "{log}"
    );
    assert!(!log.contains(&url), "{log}");
}

fn observe_http_transport(listener: TcpListener) {
    listener.set_nonblocking(true).unwrap();
    let accept_deadline = Instant::now() + Duration::from_secs(6);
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
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    let mut request = Vec::new();
    let closed = connection.read_to_end(&mut request);
    assert!(request.starts_with(b"GET /private-remote/info/refs"));
    assert!(
        closed.is_ok() || closed.unwrap_err().kind() == ErrorKind::ConnectionReset,
        "git's HTTP helper still holds the connection after the deadline"
    );
}
