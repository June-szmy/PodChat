//! `PodChat.exe --diagnose ...`: a plain CLI path that never initializes
//! Tauri, never creates a window, never touches the single-instance lock or
//! the tray. stdout is exactly one line of JSON; normal diagnostics exit 0
//! (even refuse/fail_preflight); usage or gate refusals exit 2.

use crate::contract::*;
use crate::instance::*;
use crate::job::{spawn_sleeper, Job};
use crate::shutdown::*;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiagVerb {
    Config,
    State,
    Shutdown,
    JobSelftest,
}

impl DiagVerb {
    pub fn mode(self) -> &'static str {
        match self {
            Self::Config => "config",
            Self::State => "state",
            Self::Shutdown => "shutdown",
            Self::JobSelftest => "job-selftest",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiagCli {
    pub verb: DiagVerb,
    pub root: Option<String>,
    pub expect_pid: Option<String>,
    pub expect_instance: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiagArgError {
    Usage(String),
    ExpectPidRequired(String),
}

/// Parse arguments after `--diagnose`.
pub fn parse_diag_args(args: &[String]) -> Result<DiagCli, DiagArgError> {
    let mut verb: Option<DiagVerb> = None;
    let mut root = None;
    let mut expect_pid = None;
    let mut expect_instance = None;
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        match arg {
            "config" | "state" | "shutdown" | "job-selftest" => {
                if verb.is_some() {
                    return Err(DiagArgError::Usage(format!(
                        "只能指定一个诊断动词，多余：{arg}"
                    )));
                }
                verb = Some(match arg {
                    "config" => DiagVerb::Config,
                    "state" => DiagVerb::State,
                    "shutdown" => DiagVerb::Shutdown,
                    _ => DiagVerb::JobSelftest,
                });
            }
            "--root" | "--expect-pid" | "--expect-instance" => {
                let value = args.get(i + 1).cloned().ok_or_else(|| {
                    DiagArgError::Usage(format!("{arg} 缺少参数值"))
                })?;
                if value.starts_with("--") {
                    return Err(DiagArgError::Usage(format!("{arg} 缺少参数值")));
                }
                match arg {
                    "--root" => root = Some(value),
                    "--expect-pid" => expect_pid = Some(value),
                    _ => expect_instance = Some(value),
                }
                i += 1;
            }
            other => {
                return Err(DiagArgError::Usage(format!("未知参数：{other}")));
            }
        }
        i += 1;
    }
    Ok(DiagCli {
        verb: verb.unwrap_or(DiagVerb::State),
        root,
        expect_pid,
        expect_instance,
    })
}

/// `--expect-pid` must be present and a positive integer for the shutdown gate.
pub fn validate_expect_pid(raw: Option<&str>) -> Result<u32, DiagArgError> {
    match raw.and_then(|s| s.trim().parse::<u32>().ok()) {
        Some(pid) if pid > 0 => Ok(pid),
        _ => Err(DiagArgError::ExpectPidRequired(
            "缺少或非法的 --expect-pid（必须为正整数）；未发送任何请求".to_string(),
        )),
    }
}

fn resolve_root(cli: &DiagCli) -> PathBuf {
    let raw = match &cli.root {
        Some(r) => PathBuf::from(r),
        None => std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.to_path_buf()))
            .unwrap_or_else(|| PathBuf::from(".")),
    };
    let joined = if raw.is_absolute() {
        raw
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(raw)
    };
    std::path::absolute(&joined).unwrap_or(joined)
}

fn print_json(value: &Value) {
    println!(
        "{}",
        serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string())
    );
}

fn err_json(mode: &str, error: &str, message: &str) -> Value {
    json!({"mode": mode, "ok": false, "error": error, "message": message})
}

/// Build the `config`/`state` success envelope. `runtime` is emitted only for
/// external/conflict and contains exactly the four allowed fields.
pub fn build_state_success(
    mode: &str,
    root: &str,
    cfg: &ShellConfig,
    pre: &Preflight,
    state: Option<InstanceState>,
    runtime: Option<&RuntimeInfo>,
) -> Value {
    let mut out = match (mode, state) {
        ("config", _) => json!({
            "mode": "config",
            "ok": true,
            "root": root,
            "config": cfg,
            "preflight": pre,
            "state": Value::Null,
            "decision": "spawn_own",
            "exitPolicy": "owned_graceful",
        }),
        (_, Some(st)) => {
            let (decision, policy) = decision_and_policy(st);
            json!({
                "mode": "state",
                "ok": true,
                "root": root,
                "config": cfg,
                "preflight": pre,
                "state": st.as_str(),
                "decision": decision,
                "exitPolicy": policy,
            })
        }
        (_, None) => json!({
            "mode": "state",
            "ok": true,
            "root": root,
            "config": cfg,
            "preflight": pre,
            "state": Value::Null,
            "decision": "spawn_own",
            "exitPolicy": "owned_graceful",
        }),
    };
    if let (Some(st), Some(rt)) = (state, runtime) {
        if matches!(st, InstanceState::External | InstanceState::Conflict) {
            out["runtime"] = rt.diagnostic_json();
            if st == InstanceState::External {
                if let Some(port) = rt.port {
                    out["url"] = Value::String(format!("http://127.0.0.1:{port}"));
                }
            }
        }
    }
    out
}

fn run_config_or_state(cli: &DiagCli, root: &Path) -> (Value, u8) {
    let mode = cli.verb.mode();
    let root_str = root.to_string_lossy().to_string();
    let (node_exe, server, launcher, node_modules) = root_package_flags(root);
    // Without node.exe or launcher.mjs we cannot ask the helper for a config.
    if !node_exe || !launcher {
        let mut missing = Vec::new();
        if !node_exe {
            missing.push("node.exe");
        }
        if !server {
            missing.push("dist/server.js");
        }
        if !launcher {
            missing.push("launcher.mjs");
        }
        if !node_modules {
            missing.push("node_modules/");
        }
        let pre = Preflight {
            node_exe,
            server,
            launcher,
            node_modules,
            data_dir_writable: false,
            not_unc: true,
        };
        let out = json!({
            "mode": mode,
            "ok": false,
            "root": root_str,
            "config": Value::Null,
            "preflight": pre,
            "state": Value::Null,
            "decision": "fail_preflight",
            "exitPolicy": Value::Null,
            "error": ERR_PACKAGE_INCOMPLETE,
            "message": format!("包不完整：缺少 {}", missing.join("、")),
        });
        return (out, 0);
    }
    match run_config_helper(root) {
        Err(e) => {
            let config_obj = json!({"ok": false, "error": e.code, "message": e.message});
            let out = json!({
                "mode": mode,
                "ok": false,
                "root": root_str,
                "config": config_obj,
                "preflight": Value::Null,
                "state": Value::Null,
                "decision": "fail_preflight",
                "exitPolicy": Value::Null,
                "error": e.code,
                "message": e.message,
            });
            (out, 0)
        }
        Ok(cfg) => {
            let (pre, perr) = run_preflight(&cfg, false);
            if let Some(e) = perr {
                let out = json!({
                    "mode": mode,
                    "ok": false,
                    "root": root_str,
                    "config": cfg,
                    "preflight": pre,
                    "state": Value::Null,
                    "decision": "fail_preflight",
                    "exitPolicy": Value::Null,
                    "error": e.code,
                    "message": e.message,
                });
                return (out, 0);
            }
            if cli.verb == DiagVerb::Config {
                return (
                    build_state_success("config", &root_str, &cfg, &pre, None, None),
                    0,
                );
            }
            let (state, rt) = probe_instance(&cfg.runtime_path());
            (
                build_state_success(
                    "state",
                    &root_str,
                    &cfg,
                    &pre,
                    Some(state),
                    rt.as_ref(),
                ),
                0,
            )
        }
    }
}

fn run_shutdown(cli: &DiagCli, root: &Path) -> (Value, u8) {
    let expect_pid = match validate_expect_pid(cli.expect_pid.as_deref()) {
        Ok(p) => p,
        Err(DiagArgError::ExpectPidRequired(m)) => {
            return (err_json("shutdown", ERR_EXPECT_PID_REQUIRED, &m), 2);
        }
        Err(e) => {
            return (err_json("shutdown", ERR_USAGE, &format!("{e:?}")), 2);
        }
    };
    let (node_exe, _server, launcher, _modules) = root_package_flags(root);
    if !node_exe || !launcher {
        return (
            err_json(
                "shutdown",
                ERR_PACKAGE_INCOMPLETE,
                "包不完整：缺少 node.exe 或 launcher.mjs，无法解析配置",
            ),
            2,
        );
    }
    let cfg = match run_config_helper(root) {
        Ok(c) => c,
        Err(e) => return (err_json("shutdown", e.code, &e.message), 2),
    };
    let rt = match read_runtime_file(&cfg.runtime_path()) {
        Some(rt) => rt,
        None => {
            return (
                err_json(
                    "shutdown",
                    ERR_EXPECT_MISMATCH,
                    "runtime 不存在或不可解析；未发送任何请求",
                ),
                2,
            );
        }
    };
    let mismatch = |why: &str| -> (Value, u8) {
        (
            err_json(
                "shutdown",
                ERR_EXPECT_MISMATCH,
                &format!("{why}；未发送任何请求"),
            ),
            2,
        )
    };
    if rt.pid != Some(expect_pid) {
        return mismatch("runtime.pid 与 --expect-pid 不一致");
    }
    if let Some(expected) = cli.expect_instance.as_deref() {
        if rt.instance_id.as_deref() != Some(expected) {
            return mismatch("runtime.instanceId 与 --expect-instance 不一致");
        }
    }
    let (Some(port), Some(token)) = (rt.port, rt.shutdown_token.as_deref()) else {
        return mismatch("runtime 缺少 port 或 shutdownToken");
    };
    if token.is_empty() {
        return mismatch("runtime 的 shutdownToken 为空");
    }
    let obs = perform_shutdown_and_observe(
        port,
        token,
        expect_pid,
        SHUTDOWN_REQUEST_TIMEOUT_MS,
        SHUTDOWN_RETRIES,
        SHUTDOWN_RETRY_INTERVAL_MS,
        SHUTDOWN_WAIT_MS,
        SHUTDOWN_POLL_MS,
    );
    (
        json!({
            "mode": "shutdown",
            "ok": true,
            "requested": obs.requested,
            "status": obs.status,
            "accepted": obs.accepted,
            "waitMs": obs.wait_ms,
            "exited": obs.exited,
            "forced": false,
        }),
        0,
    )
}

fn run_job_selftest(root: &Path) -> u8 {
    let node = root.join("node.exe");
    if !node.is_file() {
        print_json(&err_json(
            "job-selftest",
            ERR_PACKAGE_INCOMPLETE,
            &format!("缺少 node.exe：{}", node.display()),
        ));
        return 2;
    }
    let job = match Job::new() {
        Ok(j) => j,
        Err(e) => {
            print_json(&err_json("job-selftest", "JOB_SELFTEST_FAILED", &e));
            return 2;
        }
    };
    // Keep both alive until after the JSON is printed; Process exits normally
    // and the OS closes the Job handle, which kills the child.
    let child = match spawn_sleeper(&job, &node, root) {
        Ok(c) => c,
        Err(e) => {
            print_json(&err_json("job-selftest", "JOB_SELFTEST_FAILED", &e));
            return 2;
        }
    };
    let pid = child.id();
    print_json(&json!({"mode": "job-selftest", "ok": true, "childPid": pid}));
    0
}

/// Entry point for the `--diagnose` CLI path. Returns the process exit code.
pub fn run(args: &[String]) -> u8 {
    let cli = match parse_diag_args(args) {
        Ok(c) => c,
        Err(DiagArgError::Usage(m)) => {
            print_json(&err_json("diagnose", ERR_USAGE, &m));
            return 2;
        }
        Err(DiagArgError::ExpectPidRequired(m)) => {
            print_json(&err_json("shutdown", ERR_EXPECT_PID_REQUIRED, &m));
            return 2;
        }
    };
    let root = resolve_root(&cli);
    match cli.verb {
        DiagVerb::Config | DiagVerb::State => {
            let (out, code) = run_config_or_state(&cli, &root);
            print_json(&out);
            code
        }
        DiagVerb::Shutdown => {
            let (out, code) = run_shutdown(&cli, &root);
            print_json(&out);
            code
        }
        DiagVerb::JobSelftest => run_job_selftest(&root),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn diagnose_args_default_state_and_verbs() {
        let cli = parse_diag_args(&[]).unwrap();
        assert_eq!(cli.verb, DiagVerb::State);
        let cli = parse_diag_args(&strings(&["--root", "C:/tmp/x"])).unwrap();
        assert_eq!(cli.verb, DiagVerb::State);
        assert_eq!(cli.root.as_deref(), Some("C:/tmp/x"));
        let cli = parse_diag_args(&strings(&[
            "shutdown",
            "--root",
            "r",
            "--expect-pid",
            "42",
            "--expect-instance",
            "abc",
        ]))
        .unwrap();
        assert_eq!(cli.verb, DiagVerb::Shutdown);
        assert_eq!(cli.expect_pid.as_deref(), Some("42"));
        assert_eq!(cli.expect_instance.as_deref(), Some("abc"));
        assert!(matches!(
            parse_diag_args(&strings(&["bogus"])),
            Err(DiagArgError::Usage(_))
        ));
        assert!(matches!(
            parse_diag_args(&strings(&["config", "--root"])),
            Err(DiagArgError::Usage(_))
        ));
        assert!(matches!(
            parse_diag_args(&strings(&["config", "state"])),
            Err(DiagArgError::Usage(_))
        ));
    }

    #[test]
    fn diagnose_shutdown_requires_positive_expect_pid() {
        assert!(validate_expect_pid(None).is_err());
        assert!(validate_expect_pid(Some("")).is_err());
        assert!(validate_expect_pid(Some("0")).is_err());
        assert!(validate_expect_pid(Some("-1")).is_err());
        assert!(validate_expect_pid(Some("abc")).is_err());
        assert_eq!(validate_expect_pid(Some("1234")).unwrap(), 1234);
        let cli = parse_diag_args(&strings(&["shutdown"])).unwrap();
        assert!(validate_expect_pid(cli.expect_pid.as_deref()).is_err());
        match validate_expect_pid(None).unwrap_err() {
            DiagArgError::ExpectPidRequired(_) => {}
            _ => panic!("expected EXPECT_PID_REQUIRED"),
        }
    }

    fn cfg() -> ShellConfig {
        ShellConfig {
            ok: true,
            root: r"D:\PodChat".to_string(),
            node: r"D:\PodChat\node.exe".to_string(),
            server: r"D:\PodChat\dist\server.js".to_string(),
            data_dir: r"D:\PodChat\data".to_string(),
            runtime_file: r"D:\PodChat\data\.runtime.json".to_string(),
            log_dir: r"D:\PodChat\data\logs".to_string(),
            config_source: "default".to_string(),
        }
    }

    fn pre() -> Preflight {
        Preflight {
            node_exe: true,
            server: true,
            launcher: true,
            node_modules: true,
            data_dir_writable: true,
            not_unc: true,
        }
    }

    fn rt() -> RuntimeInfo {
        RuntimeInfo {
            port: Some(2333),
            pid: Some(4242),
            instance_id: Some("abc".to_string()),
            started_at: Some(1_000_000),
            version: Some("1.22.2".to_string()),
            shutdown_token: Some("SECRET-TOKEN-NEVER-PRINT".to_string()),
            url: Some("http://127.0.0.1:2333".to_string()),
        }
    }

    #[test]
    fn diagnose_state_json_has_no_token_and_expected_shape() {
        let out = build_state_success(
            "state",
            r"D:\PodChat",
            &cfg(),
            &pre(),
            Some(InstanceState::External),
            Some(&rt()),
        );
        let text = serde_json::to_string(&out).unwrap();
        assert!(!text.contains("SECRET-TOKEN"));
        assert!(!text.contains("shutdownToken"));
        assert_eq!(out["state"], "external");
        assert_eq!(out["decision"], "adopt_external");
        assert_eq!(out["exitPolicy"], "external_none");
        assert_eq!(out["url"], "http://127.0.0.1:2333");
        assert_eq!(out["runtime"]["port"], 2333);
        assert_eq!(out["runtime"]["pid"], 4242);
        assert_eq!(out["runtime"]["instanceId"], "abc");
        assert_eq!(out["runtime"]["version"], "1.22.2");
        assert!(out["runtime"].get("shutdownToken").is_none());

        // conflict keeps runtime; unconfirmed/none/stale omit runtime.
        let conflict = build_state_success(
            "state",
            r"D:\PodChat",
            &cfg(),
            &pre(),
            Some(InstanceState::Conflict),
            Some(&rt()),
        );
        assert_eq!(conflict["decision"], "refuse_conflict");
        assert_eq!(conflict["exitPolicy"], "refuse");
        assert!(conflict.get("url").is_none());
        assert!(conflict.get("runtime").is_some());
        for st in [InstanceState::None, InstanceState::Stale, InstanceState::Unconfirmed] {
            let v = build_state_success(
                "state",
                r"D:\PodChat",
                &cfg(),
                &pre(),
                Some(st),
                Some(&rt()),
            );
            assert!(v.get("runtime").is_none(), "runtime must be omitted for {st:?}");
            assert!(v.get("url").is_none());
            let (d, p) = decision_and_policy(st);
            assert_eq!(v["decision"], d);
            assert_eq!(v["exitPolicy"], p);
        }
    }

    #[test]
    fn diagnose_config_json_shape() {
        let out = build_state_success(
            "config",
            r"D:\PodChat",
            &cfg(),
            &pre(),
            None,
            None,
        );
        assert_eq!(out["mode"], "config");
        assert_eq!(out["ok"], true);
        assert_eq!(out["state"], Value::Null);
        assert_eq!(out["decision"], "spawn_own");
        assert_eq!(out["exitPolicy"], "owned_graceful");
        assert!(out.get("runtime").is_none());
        assert!(out.get("url").is_none());
        assert_eq!(out["config"]["dataDir"], r"D:\PodChat\data");
        assert_eq!(out["config"]["configSource"], "default");
    }
}
