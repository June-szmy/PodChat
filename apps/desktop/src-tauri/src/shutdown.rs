//! Native loopback HTTP shutdown: `POST /api/shutdown` with only the token
//! header and `Content-Length: 0` (no Origin, no Content-Type, no proxy
//! headers, no system proxy). Used by the GUI exit flow and `--diagnose
//! shutdown`; the diagnostic path only observes, it never kills.

use crate::contract::*;
use crate::instance::pid_is_alive;
use serde_json::Value;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShutdownHttpResult {
    pub requested: bool,
    pub status: Option<u16>,
    pub accepted: bool,
    pub attempts: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
pub enum ShutdownFollowup {
    /// 202 {ok:true}: watch our own child exit for up to 10s.
    WaitForOwnChild,
    /// No 202 after retries: do not wait, go straight to terminating our Job.
    TerminateOwnJob,
}

#[allow(dead_code)]
pub fn shutdown_followup(accepted: bool) -> ShutdownFollowup {
    if accepted {
        ShutdownFollowup::WaitForOwnChild
    } else {
        ShutdownFollowup::TerminateOwnJob
    }
}

/// The exact headers the shell sets itself. Host is added by the HTTP stack
/// and must be `127.0.0.1:<port>` because the URL is loopback.
pub fn shutdown_header_pairs(token: &str) -> [(&'static str, String); 2] {
    [
        ("X-PodChat-Shutdown-Token", token.to_string()),
        ("Content-Length", "0".to_string()),
    ]
}

fn accepted_202(status: u16, body: &str) -> bool {
    if status != 202 {
        return false;
    }
    let v: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(_) => return false,
    };
    if v.get("ok").and_then(|x| x.as_bool()) != Some(true) {
        return false;
    }
    if let Some(shutting) = v.get("shuttingDown").and_then(|x| x.as_bool()) {
        if !shutting {
            return false;
        }
    }
    true
}

/// One POST attempt. Returns (HTTP status or None on transport failure,
/// whether the response was 202 with `{ok:true}`).
pub fn post_shutdown_once(port: u16, token: &str, timeout_ms: u64) -> (Option<u16>, bool) {
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_millis(timeout_ms))
        .timeout_connect(Duration::from_millis(timeout_ms))
        // Never read HTTP(S)_PROXY / ALL_PROXY: shutdown must hit loopback directly.
        .try_proxy_from_env(false)
        .redirects(0)
        .user_agent("PodChat-Shell/0.1.0")
        .build();
    let url = format!("http://127.0.0.1:{port}/api/shutdown");
    let mut req = agent.post(&url).set("Content-Length", "0");
    for (name, value) in shutdown_header_pairs(token) {
        req = req.set(name, &value);
    }
    match req.call() {
        Ok(resp) => {
            let status = resp.status();
            let body = resp.into_string().unwrap_or_default();
            let accepted = accepted_202(status, &body);
            (Some(status), accepted)
        }
        Err(ureq::Error::Status(code, resp)) => {
            let _ = resp.into_string();
            (Some(code), false)
        }
        Err(_) => (None, false),
    }
}

/// POST with at most `retries` additional attempts, `interval_ms` apart.
pub fn post_shutdown_with_retries(
    port: u16,
    token: &str,
    timeout_ms: u64,
    retries: usize,
    interval_ms: u64,
) -> ShutdownHttpResult {
    let mut status = None;
    let mut accepted = false;
    let mut attempts = 0;
    for i in 0..=retries {
        attempts = i + 1;
        let (s, ok) = post_shutdown_once(port, token, timeout_ms);
        status = s;
        accepted = ok;
        if ok || i == retries {
            break;
        }
        std::thread::sleep(Duration::from_millis(interval_ms));
    }
    ShutdownHttpResult {
        requested: true,
        status,
        accepted,
        attempts,
    }
}

/// GUI exit-flow request: 3s timeout, up to 2 retries, 500ms apart.
pub fn request_shutdown(port: u16, token: &str) -> ShutdownHttpResult {
    post_shutdown_with_retries(
        port,
        token,
        SHUTDOWN_REQUEST_TIMEOUT_MS,
        SHUTDOWN_RETRIES,
        SHUTDOWN_RETRY_INTERVAL_MS,
    )
}

/// Poll `pid_is_alive(pid)` every `poll_ms` until it dies or `timeout_ms`.
/// Returns true as soon as the process is observed dead.
pub fn wait_pid_exit(pid: u32, timeout_ms: u64, poll_ms: u64) -> bool {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if !pid_is_alive(pid) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(
            Duration::from_millis(poll_ms).min(remaining.max(Duration::from_millis(1))),
        );
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShutdownObservation {
    pub requested: bool,
    pub status: Option<u16>,
    pub accepted: bool,
    pub wait_ms: u64,
    pub exited: bool,
}

/// Diagnostic shutdown: request once (with retries), and only if 202 was
/// accepted wait for the pid to exit. Never kills, never retries without 202.
pub fn perform_shutdown_and_observe(
    port: u16,
    token: &str,
    expect_pid: u32,
    timeout_ms: u64,
    retries: usize,
    interval_ms: u64,
    wait_ms: u64,
    poll_ms: u64,
) -> ShutdownObservation {
    let start = Instant::now();
    let req = post_shutdown_with_retries(port, token, timeout_ms, retries, interval_ms);
    let exited = if req.accepted {
        wait_pid_exit(expect_pid, wait_ms, poll_ms)
    } else {
        // Do not wait and do not kill; just report current liveness.
        !pid_is_alive(expect_pid)
    };
    ShutdownObservation {
        requested: true,
        status: req.status,
        accepted: req.accepted,
        wait_ms: start.elapsed().as_millis() as u64,
        exited,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;

    struct Fixture {
        port: u16,
        headers_rx: mpsc::Receiver<Vec<String>>,
        join: thread::JoinHandle<()>,
    }

    impl Fixture {
        fn finish(self) -> Vec<String> {
            let headers = self.headers_rx.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
            let _ = self.join.join();
            headers
        }
    }

    fn start_fixture(connections: usize, reply: Option<&'static str>) -> Fixture {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind fixture");
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        let join = thread::spawn(move || {
            for _ in 0..connections {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                stream
                    .set_read_timeout(Some(Duration::from_millis(1500)))
                    .ok();
                let mut buf = Vec::new();
                let mut chunk = [0u8; 1024];
                loop {
                    match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let text = String::from_utf8_lossy(&buf).to_string();
                let headers: Vec<String> = text
                    .split("\r\n\r\n")
                    .next()
                    .unwrap_or("")
                    .lines()
                    .map(|s| s.to_string())
                    .collect();
                let _ = tx.send(headers);
                if let Some(reply) = reply {
                    let _ = stream.write_all(reply.as_bytes());
                    let _ = stream.flush();
                }
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
        });
        Fixture {
            port,
            headers_rx: rx,
            join,
        }
    }

    fn header_value<'a>(headers: &'a [String], name: &str) -> Option<&'a str> {
        headers.iter().skip(1).find_map(|line| {
            let (k, v) = line.split_once(':')?;
            if k.trim().eq_ignore_ascii_case(name) {
                Some(v.trim())
            } else {
                None
            }
        })
    }

    fn has_header(headers: &[String], name: &str) -> bool {
        header_value(headers, name).is_some()
    }

    #[test]
    fn shutdown_constants_match_the_design() {
        assert_eq!(SHUTDOWN_REQUEST_TIMEOUT_MS, 3_000);
        assert_eq!(SHUTDOWN_RETRIES, 2);
        assert_eq!(SHUTDOWN_RETRY_INTERVAL_MS, 500);
        assert_eq!(SHUTDOWN_WAIT_MS, 10_000);
        assert_eq!(SHUTDOWN_POLL_MS, 150);
        assert!(SHUTDOWN_WAIT_MS > SERVER_WATCHDOG_MS);
        assert_eq!(SERVER_WATCHDOG_MS, 8_000);
    }

    #[test]
    fn shutdown_followup_decision() {
        assert_eq!(
            shutdown_followup(true),
            ShutdownFollowup::WaitForOwnChild
        );
        assert_eq!(
            shutdown_followup(false),
            ShutdownFollowup::TerminateOwnJob
        );
    }

    #[test]
    fn shutdown_request_headers_are_exact_and_no_forbidden_headers() {
        let fixture = start_fixture(
            1,
            Some("HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: 31\r\nConnection: close\r\n\r\n{\"ok\":true,\"shuttingDown\":true}"),
        );
        let port = fixture.port;
        let (status, accepted) =
            post_shutdown_once(port, "secret-token-value", 2_000);
        let headers = fixture.finish();
        assert_eq!(status, Some(202));
        assert!(accepted);
        assert_eq!(
            header_value(&headers, "host").map(|s| s.to_string()),
            Some(format!("127.0.0.1:{port}"))
        );
        assert_eq!(
            header_value(&headers, "x-podchat-shutdown-token"),
            Some("secret-token-value")
        );
        assert_eq!(header_value(&headers, "content-length"), Some("0"));
        assert!(!has_header(&headers, "origin"));
        assert!(!has_header(&headers, "content-type"));
        assert!(!has_header(&headers, "x-forwarded-for"));
        assert!(!has_header(&headers, "x-real-ip"));
        assert!(headers[0].starts_with("POST /api/shutdown HTTP/1.1"));
    }

    #[test]
    fn shutdown_403_is_not_accepted_and_retries_only_twice() {
        let fixture = start_fixture(
            3,
            Some("HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: 34\r\nConnection: close\r\n\r\n{\"error\":\"INVALID_SHUTDOWN_TOKEN\"}"),
        );
        let result = post_shutdown_with_retries(fixture.port, "wrong", 2_000, 2, 20);
        assert_eq!(result.attempts, 3);
        assert_eq!(result.status, Some(403));
        assert!(!result.accepted);
        assert!(result.requested);
        assert_eq!(shutdown_followup(result.accepted), ShutdownFollowup::TerminateOwnJob);
        let _ = fixture.finish();
    }

    #[test]
    fn shutdown_connection_drop_retries_and_status_is_none() {
        let fixture = start_fixture(3, None);
        let result = post_shutdown_with_retries(fixture.port, "token", 300, 2, 20);
        assert_eq!(result.attempts, 3);
        assert_eq!(result.status, None);
        assert!(!result.accepted);
        let _ = fixture.finish();
    }

    #[test]
    fn shutdown_202_with_ok_false_is_not_accepted() {
        let fixture = start_fixture(
            3,
            Some("HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: 12\r\nConnection: close\r\n\r\n{\"ok\":false}"),
        );
        let result = post_shutdown_with_retries(fixture.port, "token", 2_000, 2, 20);
        assert_eq!(result.attempts, 3);
        assert_eq!(result.status, Some(202));
        assert!(!result.accepted);
        let _ = fixture.finish();
    }
}
