//! Existing-instance detection: `.runtime.json` parsing, process identity
//! prefilter (image + creation time), strict `/api/health` verification and
//! the five-state decision. `--diagnose state` and the GUI share this module.

use crate::contract::*;
use serde_json::Value;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeInfo {
    pub port: Option<u16>,
    pub pid: Option<u32>,
    pub instance_id: Option<String>,
    pub started_at: Option<i64>,
    pub version: Option<String>,
    /// Read-only in the shell: only ever sent to loopback `/api/shutdown`.
    pub shutdown_token: Option<String>,
    pub url: Option<String>,
}

impl RuntimeInfo {
    pub fn from_json_str(raw: &str) -> Option<Self> {
        let v: Value = serde_json::from_str(raw).ok()?;
        let obj = v.as_object()?;
        let u = |key: &str| obj.get(key).and_then(|x| x.as_u64());
        Some(Self {
            port: u("port").and_then(|n| u16::try_from(n).ok()),
            pid: u("pid").and_then(|n| u32::try_from(n).ok()),
            instance_id: obj
                .get("instanceId")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
            started_at: obj.get("startedAt").and_then(|x| x.as_i64()),
            version: obj
                .get("version")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
            shutdown_token: obj
                .get("shutdownToken")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
            url: obj
                .get("url")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string()),
        })
    }

    pub fn usable_candidate(&self) -> bool {
        matches!((self.port, self.pid), (Some(p), Some(pid)) if p > 0 && pid > 0)
    }

    /// Exactly the four fields allowed in `--diagnose` output. No token.
    pub fn diagnostic_json(&self) -> Value {
        serde_json::json!({
            "port": self.port,
            "pid": self.pid,
            "instanceId": self.instance_id,
            "version": self.version,
        })
    }
}

pub fn read_runtime_file(path: &Path) -> Option<RuntimeInfo> {
    let raw = fs::read_to_string(path).ok()?;
    RuntimeInfo::from_json_str(&raw)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeRead {
    Missing,
    Unreadable,
    Parsed(RuntimeInfo),
}

pub fn read_runtime_classified(path: &Path) -> RuntimeRead {
    match fs::read_to_string(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => RuntimeRead::Missing,
        Err(_) => RuntimeRead::Unreadable,
        Ok(raw) => match RuntimeInfo::from_json_str(&raw) {
            Some(rt) => RuntimeRead::Parsed(rt),
            None => RuntimeRead::Unreadable,
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstanceState {
    None,
    Stale,
    External,
    Conflict,
    Unconfirmed,
}

impl InstanceState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Stale => "stale",
            Self::External => "external",
            Self::Conflict => "conflict",
            Self::Unconfirmed => "unconfirmed",
        }
    }
}

/// Map a state to (decision, exitPolicy) exactly as DESKTOP-CONTRACT §2.1.
pub fn decision_and_policy(state: InstanceState) -> (&'static str, &'static str) {
    match state {
        InstanceState::None | InstanceState::Stale => ("spawn_own", "owned_graceful"),
        InstanceState::External => ("adopt_external", "external_none"),
        InstanceState::Conflict => ("refuse_conflict", "refuse"),
        InstanceState::Unconfirmed => ("refuse_unconfirmed", "refuse"),
    }
}

/// Exit policy for the shell's own exit path (unit test #12).
#[allow(dead_code)]
pub fn owned_exit_policy(state: InstanceState) -> &'static str {
    match state {
        InstanceState::None | InstanceState::Stale => "owned_graceful",
        InstanceState::External => "external_none",
        InstanceState::Conflict | InstanceState::Unconfirmed => "refuse",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenOutcome {
    NotFound,
    OtherError,
    Opened,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessCheck {
    /// pid dead, image is not node.exe, or the process is newer than the
    /// runtime file's startedAt + 5s: pid was reused or the instance is gone.
    Stale,
    /// The process exists but we cannot prove who it is.
    Unconfirmed,
    /// Looks like the node process recorded in the runtime file.
    Alive,
}

pub fn basename_ci(image: &str) -> &str {
    image.rsplit(['\\', '/']).next().unwrap_or(image)
}

/// Pure process identity prefilter.
pub fn prefilter_decision(
    open: OpenOutcome,
    image: Option<&str>,
    created_unix_ms: Option<i64>,
    started_at_ms: Option<i64>,
) -> ProcessCheck {
    match open {
        OpenOutcome::NotFound => ProcessCheck::Stale,
        OpenOutcome::OtherError => ProcessCheck::Unconfirmed,
        OpenOutcome::Opened => {
            let image = match image {
                Some(i) => i,
                None => return ProcessCheck::Unconfirmed,
            };
            if !basename_ci(image).eq_ignore_ascii_case("node.exe") {
                return ProcessCheck::Stale;
            }
            match (created_unix_ms, started_at_ms) {
                (Some(created), Some(started)) => {
                    if created > started.saturating_add(PROCESS_START_SKEW_MS) {
                        ProcessCheck::Stale
                    } else {
                        ProcessCheck::Alive
                    }
                }
                // startedAt is absent in old runtime files: skip the time check.
                (_, None) => ProcessCheck::Alive,
                // Creation time could not be read.
                (None, Some(_)) => ProcessCheck::Unconfirmed,
            }
        }
    }
}

/// Convert a Windows FILETIME (100ns ticks since 1601-01-01 UTC) to unix ms.
pub fn filetime_to_unix_ms(low: u32, high: u32) -> i64 {
    let ticks = ((high as u64) << 32) | (low as u64);
    (ticks / 10_000) as i64 - 11_644_473_600_000
}

#[cfg(windows)]
pub fn probe_process(pid: u32, started_at_ms: Option<i64>) -> ProcessCheck {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, FILETIME, STILL_ACTIVE,
    };
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            let err = GetLastError();
            let open = if err == ERROR_INVALID_PARAMETER {
                OpenOutcome::NotFound
            } else {
                OpenOutcome::OtherError
            };
            return prefilter_decision(open, None, None, started_at_ms);
        }
        // A terminated process object can still be opened while some other
        // process holds a handle to it (zombie PID). OpenProcess succeeding is
        // therefore not proof of life; require STILL_ACTIVE.
        let mut exit_code: u32 = 0;
        if GetExitCodeProcess(handle, &mut exit_code) == 0 {
            CloseHandle(handle);
            return ProcessCheck::Unconfirmed;
        }
        if exit_code != STILL_ACTIVE as u32 {
            CloseHandle(handle);
            return prefilter_decision(
                OpenOutcome::NotFound,
                None,
                None,
                started_at_ms,
            );
        }
        let mut name = [0u16; 1024];
        let mut len = name.len() as u32;
        let name_ok = QueryFullProcessImageNameW(handle, 0, name.as_mut_ptr(), &mut len);
        let image = if name_ok != 0 {
            Some(String::from_utf16_lossy(&name[..len as usize]))
        } else {
            None
        };
        let mut creation = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut exit = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut kernel = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let mut user = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let times_ok = GetProcessTimes(
            handle,
            &mut creation,
            &mut exit,
            &mut kernel,
            &mut user,
        );
        let created_ms = if times_ok != 0 {
            Some(filetime_to_unix_ms(
                creation.dwLowDateTime,
                creation.dwHighDateTime,
            ))
        } else {
            None
        };
        let result = prefilter_decision(
            OpenOutcome::Opened,
            image.as_deref(),
            created_ms,
            started_at_ms,
        );
        CloseHandle(handle);
        result
    }
}

#[cfg(not(windows))]
pub fn probe_process(_pid: u32, _started_at_ms: Option<i64>) -> ProcessCheck {
    ProcessCheck::Unconfirmed
}

/// Is the pid a live process? Uses OpenProcess + GetExitCodeProcess.
#[cfg(windows)]
pub fn pid_is_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, STILL_ACTIVE,
    };
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    if pid == 0 {
        return false;
    }
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return GetLastError() != ERROR_INVALID_PARAMETER;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(h, &mut code);
        CloseHandle(h);
        if ok == 0 {
            true
        } else {
            code == STILL_ACTIVE as u32
        }
    }
}

#[cfg(not(windows))]
pub fn pid_is_alive(_pid: u32) -> bool {
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HealthVerdict {
    External,
    Conflict,
    Unconfirmed,
}

/// Strict `/api/health` identity check (design §3.3):
/// 200 + JSON ok:true + pid/port equal + both instanceIds present and equal.
/// Any answered-but-mismatching identity is `conflict`; no answer, non-JSON,
/// ok!==true or 401 is `unconfirmed`.
pub fn health_verdict(status: u16, body: &str, rt: &RuntimeInfo) -> HealthVerdict {
    if status != 200 {
        return HealthVerdict::Unconfirmed;
    }
    let v: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(_) => return HealthVerdict::Unconfirmed,
    };
    if v.get("ok").and_then(|x| x.as_bool()) != Some(true) {
        return HealthVerdict::Unconfirmed;
    }
    let hpid = v.get("pid").and_then(|x| x.as_u64());
    let hport = v.get("port").and_then(|x| x.as_u64());
    let hid = v
        .get("instanceId")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty());
    if hpid != rt.pid.map(|p| p as u64) || hport != rt.port.map(|p| p as u64) {
        return HealthVerdict::Conflict;
    }
    match (hid, rt.instance_id.as_deref().filter(|s| !s.is_empty())) {
        (Some(a), Some(b)) if a == b => HealthVerdict::External,
        _ => HealthVerdict::Conflict,
    }
}

/// Pure state table. `process`/`health` are only consulted for a parsed,
/// usable runtime file.
pub fn decide_state(
    read: &RuntimeRead,
    process: Option<ProcessCheck>,
    health: Option<HealthVerdict>,
) -> InstanceState {
    match read {
        RuntimeRead::Missing => InstanceState::None,
        RuntimeRead::Unreadable => InstanceState::Stale,
        RuntimeRead::Parsed(rt) => {
            if !rt.usable_candidate() {
                return InstanceState::Stale;
            }
            match process.unwrap_or(ProcessCheck::Unconfirmed) {
                ProcessCheck::Stale => InstanceState::Stale,
                ProcessCheck::Unconfirmed => InstanceState::Unconfirmed,
                ProcessCheck::Alive => match health.unwrap_or(HealthVerdict::Unconfirmed) {
                    HealthVerdict::External => InstanceState::External,
                    HealthVerdict::Conflict => InstanceState::Conflict,
                    HealthVerdict::Unconfirmed => InstanceState::Unconfirmed,
                },
            }
        }
    }
}

/// Probe `/api/health` with per-attempt timeout and a total budget.
/// Stops early on a resolved identity (external/conflict); retries only when
/// the answer is unconfirmed (no answer, 401, non-JSON, ok!==true).
pub fn probe_health_budgeted(
    port: u16,
    rt: &RuntimeInfo,
    timeout_ms: u64,
    attempts: usize,
    interval_ms: u64,
    total_budget_ms: u64,
) -> HealthVerdict {
    let start = Instant::now();
    let url = format!("http://127.0.0.1:{port}/api/health");
    let mut attempt = 0;
    while attempt < attempts {
        attempt += 1;
        let elapsed = start.elapsed().as_millis() as u64;
        if elapsed >= total_budget_ms {
            break;
        }
        let remaining = total_budget_ms - elapsed;
        let this_timeout = timeout_ms.min(remaining);
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_millis(this_timeout))
            .timeout_connect(Duration::from_millis(this_timeout))
            .try_proxy_from_env(false)
            .redirects(0)
            .user_agent("PodChat-Shell/0.1.0")
            .build();
        let resp = agent.get(&url).call();
        let verdict = match resp {
            Ok(resp) => {
                let status = resp.status();
                let mut body = String::new();
                let _ = resp.into_reader().take(256 * 1024).read_to_string(&mut body);
                health_verdict(status, &body, rt)
            }
            Err(ureq::Error::Status(code, resp)) => {
                let mut body = String::new();
                let _ = resp.into_reader().take(64 * 1024).read_to_string(&mut body);
                health_verdict(code, &body, rt)
            }
            Err(_) => HealthVerdict::Unconfirmed,
        };
        if verdict != HealthVerdict::Unconfirmed {
            return verdict;
        }
        if attempt < attempts {
            let elapsed = start.elapsed().as_millis() as u64;
            if elapsed + interval_ms >= total_budget_ms {
                break;
            }
            std::thread::sleep(Duration::from_millis(interval_ms));
        }
    }
    HealthVerdict::Unconfirmed
}

/// One quick health probe (used by the readiness loop / TOCTOU re-check).
pub fn probe_health_once(port: u16, rt: &RuntimeInfo, timeout_ms: u64) -> HealthVerdict {
    probe_health_budgeted(port, rt, timeout_ms, 1, 0, timeout_ms)
}

/// Full five-state probe of `<runtime file>`. Read-only: never writes or
/// removes any file. Returns the parsed runtime (when parseable) so callers
/// can emit it for external/conflict diagnostics.
pub fn probe_instance(runtime_file: &Path) -> (InstanceState, Option<RuntimeInfo>) {
    match read_runtime_classified(runtime_file) {
        RuntimeRead::Missing => (InstanceState::None, None),
        RuntimeRead::Unreadable => (InstanceState::Stale, None),
        RuntimeRead::Parsed(rt) => {
            if !rt.usable_candidate() {
                return (InstanceState::Stale, Some(rt));
            }
            let process = probe_process(
                rt.pid.expect("usable candidate has pid"),
                rt.started_at,
            );
            let state = match process {
                ProcessCheck::Stale => InstanceState::Stale,
                ProcessCheck::Unconfirmed => InstanceState::Unconfirmed,
                ProcessCheck::Alive => {
                    let hv = probe_health_budgeted(
                        rt.port.expect("usable candidate has port"),
                        &rt,
                        HEALTH_TIMEOUT_MS,
                        HEALTH_ATTEMPTS,
                        HEALTH_RETRY_INTERVAL_MS,
                        HEALTH_TOTAL_BUDGET_MS,
                    );
                    decide_state(
                        &RuntimeRead::Parsed(rt.clone()),
                        Some(ProcessCheck::Alive),
                        Some(hv),
                    )
                }
            };
            (state, Some(rt))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rt() -> RuntimeInfo {
        RuntimeInfo {
            port: Some(2333),
            pid: Some(4242),
            instance_id: Some("abc".to_string()),
            started_at: Some(1_700_000_000_000),
            version: Some("1.22.2".to_string()),
            shutdown_token: Some("TOP-SECRET-TOKEN".to_string()),
            url: Some("http://127.0.0.1:2333".to_string()),
        }
    }

    #[test]
    fn five_state_table_none_stale_external_conflict_unconfirmed() {
        let good = rt();
        assert_eq!(
            decide_state(&RuntimeRead::Missing, Some(ProcessCheck::Alive), Some(HealthVerdict::External)),
            InstanceState::None
        );
        assert_eq!(
            decide_state(&RuntimeRead::Unreadable, Some(ProcessCheck::Alive), Some(HealthVerdict::External)),
            InstanceState::Stale
        );
        assert_eq!(
            decide_state(
                &RuntimeRead::Parsed(good.clone()),
                Some(ProcessCheck::Stale),
                Some(HealthVerdict::External)
            ),
            InstanceState::Stale
        );
        assert_eq!(
            decide_state(
                &RuntimeRead::Parsed(good.clone()),
                Some(ProcessCheck::Unconfirmed),
                Some(HealthVerdict::External)
            ),
            InstanceState::Unconfirmed
        );
        assert_eq!(
            decide_state(
                &RuntimeRead::Parsed(good.clone()),
                Some(ProcessCheck::Alive),
                Some(HealthVerdict::External)
            ),
            InstanceState::External
        );
        assert_eq!(
            decide_state(
                &RuntimeRead::Parsed(good.clone()),
                Some(ProcessCheck::Alive),
                Some(HealthVerdict::Conflict)
            ),
            InstanceState::Conflict
        );
        assert_eq!(
            decide_state(
                &RuntimeRead::Parsed(good.clone()),
                Some(ProcessCheck::Alive),
                Some(HealthVerdict::Unconfirmed)
            ),
            InstanceState::Unconfirmed
        );
        // No answer from health is unconfirmed, never stale/external.
        assert_eq!(
            decide_state(
                &RuntimeRead::Parsed(good.clone()),
                Some(ProcessCheck::Alive),
                None
            ),
            InstanceState::Unconfirmed
        );
        // A runtime file without positive pid/port is stale.
        let mut unusable = good.clone();
        unusable.port = None;
        assert_eq!(
            decide_state(
                &RuntimeRead::Parsed(unusable),
                Some(ProcessCheck::Alive),
                Some(HealthVerdict::External)
            ),
            InstanceState::Stale
        );
        assert_eq!(
            decision_and_policy(InstanceState::None),
            ("spawn_own", "owned_graceful")
        );
        assert_eq!(
            decision_and_policy(InstanceState::Stale),
            ("spawn_own", "owned_graceful")
        );
        assert_eq!(
            decision_and_policy(InstanceState::External),
            ("adopt_external", "external_none")
        );
        assert_eq!(
            decision_and_policy(InstanceState::Conflict),
            ("refuse_conflict", "refuse")
        );
        assert_eq!(
            decision_and_policy(InstanceState::Unconfirmed),
            ("refuse_unconfirmed", "refuse")
        );
    }

    #[test]
    fn exit_policy_three_values() {
        assert_eq!(owned_exit_policy(InstanceState::None), "owned_graceful");
        assert_eq!(owned_exit_policy(InstanceState::Stale), "owned_graceful");
        assert_eq!(owned_exit_policy(InstanceState::External), "external_none");
        assert_eq!(owned_exit_policy(InstanceState::Conflict), "refuse");
        assert_eq!(owned_exit_policy(InstanceState::Unconfirmed), "refuse");
    }

    #[test]
    fn process_prefilter_dead_wrong_image_and_too_new() {
        assert_eq!(
            prefilter_decision(OpenOutcome::NotFound, None, None, Some(1000)),
            ProcessCheck::Stale
        );
        assert_eq!(
            prefilter_decision(OpenOutcome::OtherError, None, None, Some(1000)),
            ProcessCheck::Unconfirmed
        );
        let started = 1_700_000_000_000;
        // Normal node.exe, created before/at runtime start -> candidate alive.
        assert_eq!(
            prefilter_decision(
                OpenOutcome::Opened,
                Some(r"C:\Program Files\nodejs\node.exe"),
                Some(started - 1000),
                Some(started)
            ),
            ProcessCheck::Alive
        );
        // Case-insensitive basename; forward slashes also accepted.
        assert_eq!(
            prefilter_decision(
                OpenOutcome::Opened,
                Some(r"c:/tools/NODE.EXE"),
                Some(started),
                Some(started)
            ),
            ProcessCheck::Alive
        );
        // Image is another program -> pid was reused -> stale.
        assert_eq!(
            prefilter_decision(
                OpenOutcome::Opened,
                Some(r"C:\Windows\System32\powershell.exe"),
                Some(started),
                Some(started)
            ),
            ProcessCheck::Stale
        );
        // Process created later than startedAt + 5s -> stale (pid reuse).
        assert_eq!(
            prefilter_decision(
                OpenOutcome::Opened,
                Some("node.exe"),
                Some(started + PROCESS_START_SKEW_MS + 1),
                Some(started)
            ),
            ProcessCheck::Stale
        );
        // Exactly at +5s is still accepted.
        assert_eq!(
            prefilter_decision(
                OpenOutcome::Opened,
                Some("node.exe"),
                Some(started + PROCESS_START_SKEW_MS),
                Some(started)
            ),
            ProcessCheck::Alive
        );
        // startedAt absent -> time criterion skipped.
        assert_eq!(
            prefilter_decision(
                OpenOutcome::Opened,
                Some("node.exe"),
                Some(started + 999_999),
                None
            ),
            ProcessCheck::Alive
        );
        // QueryFullProcessImageName failed -> unconfirmed.
        assert_eq!(
            prefilter_decision(OpenOutcome::Opened, None, Some(started), Some(started)),
            ProcessCheck::Unconfirmed
        );
        // GetProcessTimes failed while startedAt exists -> unconfirmed.
        assert_eq!(
            prefilter_decision(OpenOutcome::Opened, Some("node.exe"), None, Some(started)),
            ProcessCheck::Unconfirmed
        );
        // FILETIME conversion: 1970-01-01 = unix 0 = 11644473600s since 1601.
        let unix_zero_ticks: u64 = 11_644_473_600 * 10_000_000;
        assert_eq!(
            filetime_to_unix_ms(
                unix_zero_ticks as u32,
                (unix_zero_ticks >> 32) as u32
            ),
            0
        );
        let ms: i64 = 1_700_000_000_000;
        let ticks = ((ms + 11_644_473_600_000) as u64) * 10_000;
        assert_eq!(
            filetime_to_unix_ms(ticks as u32, (ticks >> 32) as u32),
            ms
        );
    }

    #[test]
    fn health_identity_check_is_strict() {
        let good = rt();
        let body = json!({
            "ok": true, "pid": 4242, "port": 2333, "instanceId": "abc",
            "version": "1.22.2", "schema": {}
        })
        .to_string();
        assert_eq!(health_verdict(200, &body, &good), HealthVerdict::External);

        // PID mismatch / port mismatch / instanceId mismatch -> conflict.
        let mut v: serde_json::Value = serde_json::from_str(&body).unwrap();
        v["pid"] = json!(1);
        assert_eq!(
            health_verdict(200, &v.to_string(), &good),
            HealthVerdict::Conflict
        );
        let mut v: serde_json::Value = serde_json::from_str(&body).unwrap();
        v["port"] = json!(2334);
        assert_eq!(
            health_verdict(200, &v.to_string(), &good),
            HealthVerdict::Conflict
        );
        let mut v: serde_json::Value = serde_json::from_str(&body).unwrap();
        v["instanceId"] = json!("other");
        assert_eq!(
            health_verdict(200, &v.to_string(), &good),
            HealthVerdict::Conflict
        );
        // Any missing identity field on either side -> conflict.
        for missing in ["pid", "port", "instanceId"] {
            let mut v: serde_json::Value = serde_json::from_str(&body).unwrap();
            v.as_object_mut().unwrap().remove(missing);
            assert_eq!(
                health_verdict(200, &v.to_string(), &good),
                HealthVerdict::Conflict,
                "missing health.{missing}"
            );
        }
        let mut no_rt_id = good.clone();
        no_rt_id.instance_id = None;
        assert_eq!(
            health_verdict(200, &body, &no_rt_id),
            HealthVerdict::Conflict
        );
        let mut empty_rt_id = good.clone();
        empty_rt_id.instance_id = Some(String::new());
        assert_eq!(
            health_verdict(200, &body, &empty_rt_id),
            HealthVerdict::Conflict
        );

        // ok!==true / non-JSON / non-200 (401) -> unconfirmed.
        let mut v: serde_json::Value = serde_json::from_str(&body).unwrap();
        v["ok"] = json!(false);
        assert_eq!(
            health_verdict(200, &v.to_string(), &good),
            HealthVerdict::Unconfirmed
        );
        let mut v: serde_json::Value = serde_json::from_str(&body).unwrap();
        v.as_object_mut().unwrap().remove("ok");
        assert_eq!(
            health_verdict(200, &v.to_string(), &good),
            HealthVerdict::Unconfirmed
        );
        assert_eq!(
            health_verdict(200, "<html>not json</html>", &good),
            HealthVerdict::Unconfirmed
        );
        assert_eq!(health_verdict(401, &body, &good), HealthVerdict::Unconfirmed);
        assert_eq!(health_verdict(500, &body, &good), HealthVerdict::Unconfirmed);
        assert_eq!(health_verdict(200, "[]", &good), HealthVerdict::Unconfirmed);
    }

    #[test]
    fn runtime_parse_and_diagnostic_json_never_contains_token() {
        let raw = json!({
            "port": 2333, "pid": 4242, "instanceId": "abc",
            "startedAt": 1_700_000_000_000i64,
            "url": "http://127.0.0.1:2333", "appRoot": "D:\\PodChat",
            "version": "1.22.2", "shutdownToken": "TOP-SECRET-TOKEN"
        })
        .to_string();
        let parsed = RuntimeInfo::from_json_str(&raw).unwrap();
        assert!(parsed.usable_candidate());
        assert_eq!(parsed.shutdown_token.as_deref(), Some("TOP-SECRET-TOKEN"));
        let diag = parsed.diagnostic_json();
        let text = serde_json::to_string(&diag).unwrap();
        assert!(!text.contains("TOP-SECRET-TOKEN"));
        assert!(!text.contains("shutdownToken"));
        let obj = diag.as_object().unwrap();
        assert_eq!(obj.len(), 4);
        for k in ["port", "pid", "instanceId", "version"] {
            assert!(obj.contains_key(k), "missing {k}");
        }
        // Malformed / non-object / missing pid or port.
        assert!(RuntimeInfo::from_json_str("not json").is_none());
        assert!(RuntimeInfo::from_json_str("[]").is_none());
        let missing_pid: serde_json::Value = serde_json::json!({"port": 2333});
        let rt = RuntimeInfo::from_json_str(&missing_pid.to_string()).unwrap();
        assert!(!rt.usable_candidate());
        let rt_no_id = RuntimeInfo::from_json_str(&json!({"port": 2333, "pid": 1}).to_string()).unwrap();
        assert_eq!(
            health_verdict(200, &json!({"ok": true, "pid": 1, "port": 2333, "instanceId": "x"}).to_string(), &rt_no_id),
            HealthVerdict::Conflict
        );
    }
}
