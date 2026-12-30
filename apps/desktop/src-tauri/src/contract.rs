//! Shell-side contract helpers: config JSON parsing, preflight, exit policy and
//! navigation decisions. Everything in this module is pure or only touches the
//! paths it is explicitly given, so it is safe to unit test.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const ERR_PACKAGE_INCOMPLETE: &str = "PACKAGE_INCOMPLETE";
pub const ERR_DATA_DIR_UNWRITABLE: &str = "DATA_DIR_UNWRITABLE";
pub const ERR_DATA_DIR_UNSUPPORTED_UNC: &str = "DATA_DIR_UNSUPPORTED_UNC";
pub const ERR_PORTABLE_CONFIG_INVALID: &str = "PORTABLE_CONFIG_INVALID";
pub const ERR_CONFIG_HELPER_FAILED: &str = "CONFIG_HELPER_FAILED";
pub const ERR_IDENTITY_CONFLICT: &str = "IDENTITY_CONFLICT";
pub const ERR_UNCONFIRMED_INSTANCE: &str = "UNCONFIRMED_INSTANCE";
pub const ERR_SERVER_EXITED: &str = "SERVER_EXITED";
pub const ERR_STARTUP_TIMEOUT: &str = "STARTUP_TIMEOUT";
#[allow(dead_code)]
pub const ERR_SHUTDOWN_UNAVAILABLE: &str = "SHUTDOWN_UNAVAILABLE";
pub const ERR_EXPECT_PID_REQUIRED: &str = "EXPECT_PID_REQUIRED";
pub const ERR_EXPECT_MISMATCH: &str = "EXPECT_MISMATCH";
pub const ERR_USAGE: &str = "USAGE";

/// `CREATE_NO_WINDOW` (winbase.h). Console children (node.exe) get no black box.
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// Timing contract (see DESIGN §3 and DESKTOP-CONTRACT §2).
pub const CONFIG_HELPER_TIMEOUT_MS: u64 = 5_000;
pub const HEALTH_TIMEOUT_MS: u64 = 1_500;
pub const HEALTH_ATTEMPTS: usize = 3;
pub const HEALTH_RETRY_INTERVAL_MS: u64 = 400;
pub const HEALTH_TOTAL_BUDGET_MS: u64 = 5_500;
pub const SHUTDOWN_REQUEST_TIMEOUT_MS: u64 = 3_000;
pub const SHUTDOWN_RETRIES: usize = 2;
pub const SHUTDOWN_RETRY_INTERVAL_MS: u64 = 500;
pub const SHUTDOWN_WAIT_MS: u64 = 10_000;
pub const SHUTDOWN_POLL_MS: u64 = 150;
/// Server-side hard watchdog (main.ts). The shell must wait strictly longer.
#[allow(dead_code)]
pub const SERVER_WATCHDOG_MS: u64 = 8_000;
pub const READY_POLL_MS: u64 = 300;
pub const READY_TIMEOUT_MS: u64 = 45_000;
pub const READY_HEALTH_TIMEOUT_MS: u64 = 800;
pub const MONITOR_POLL_MS: u64 = 500;
/// Tolerance when comparing a process creation time with runtime.startedAt.
pub const PROCESS_START_SKEW_MS: i64 = 5_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellError {
    pub code: &'static str,
    pub message: String,
}

impl ShellError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShellConfig {
    pub ok: bool,
    pub root: String,
    pub node: String,
    pub server: String,
    pub data_dir: String,
    pub runtime_file: String,
    pub log_dir: String,
    pub config_source: String,
}

impl ShellConfig {
    #[allow(dead_code)]
    pub fn data_dir_path(&self) -> PathBuf {
        PathBuf::from(&self.data_dir)
    }
    pub fn runtime_path(&self) -> PathBuf {
        PathBuf::from(&self.runtime_file)
    }
    pub fn log_dir_path(&self) -> PathBuf {
        PathBuf::from(&self.log_dir)
    }
}

fn helper_error_from_value(v: &serde_json::Value) -> Option<ShellError> {
    let obj = v.as_object()?;
    if obj.get("ok").and_then(|x| x.as_bool()) != Some(false) {
        return None;
    }
    let code = obj.get("error").and_then(|x| x.as_str());
    let message = obj
        .get("message")
        .and_then(|x| x.as_str())
        .unwrap_or("配置助手返回了错误")
        .to_string();
    match code {
        Some(ERR_PORTABLE_CONFIG_INVALID) => {
            Some(ShellError::new(ERR_PORTABLE_CONFIG_INVALID, message))
        }
        _ => Some(ShellError::new(
            ERR_CONFIG_HELPER_FAILED,
            format!("配置助手失败：{message}"),
        )),
    }
}

/// Interpret `<root>/node.exe <root>/launcher.mjs --print-config`.
///
/// The helper must print exactly one line of JSON on stdout. A clean
/// `PORTABLE_CONFIG_INVALID` failure is passed through; every other non-zero
/// exit, bad line or malformed payload becomes `CONFIG_HELPER_FAILED`.
pub fn parse_helper_output(exit_success: bool, stdout: &str) -> Result<ShellConfig, ShellError> {
    let s = stdout.trim();
    if s.is_empty() || s.contains('\n') || s.contains('\r') {
        return Err(ShellError::new(
            ERR_CONFIG_HELPER_FAILED,
            "配置助手没有输出单行 JSON",
        ));
    }
    let value: serde_json::Value = serde_json::from_str(s).map_err(|_| {
        ShellError::new(ERR_CONFIG_HELPER_FAILED, "配置助手输出的 JSON 无法解析")
    })?;
    if let Some(err) = helper_error_from_value(&value) {
        return Err(err);
    }
    if !exit_success {
        return Err(ShellError::new(
            ERR_CONFIG_HELPER_FAILED,
            "配置助手以非 0 退出码结束",
        ));
    }
    if value.get("ok").and_then(|x| x.as_bool()) != Some(true) {
        return Err(ShellError::new(
            ERR_CONFIG_HELPER_FAILED,
            "配置助手没有返回 ok:true",
        ));
    }
    let cfg: ShellConfig = serde_json::from_value(value).map_err(|_| {
        ShellError::new(ERR_CONFIG_HELPER_FAILED, "配置助手的 JSON 字段不完整")
    })?;
    if cfg.root.trim().is_empty()
        || cfg.node.trim().is_empty()
        || cfg.server.trim().is_empty()
        || cfg.data_dir.trim().is_empty()
        || cfg.runtime_file.trim().is_empty()
        || cfg.log_dir.trim().is_empty()
        || !matches!(cfg.config_source.as_str(), "env" | "portable" | "default")
    {
        return Err(ShellError::new(
            ERR_CONFIG_HELPER_FAILED,
            "配置助手的 JSON 含空字段或非法 configSource",
        ));
    }
    Ok(cfg)
}

/// Run the launcher's read-only `--print-config` branch with a 5s timeout.
pub fn run_config_helper(root: &Path) -> Result<ShellConfig, ShellError> {
    let node = root.join("node.exe");
    let launcher = root.join("launcher.mjs");
    if !node.is_file() || !launcher.is_file() {
        return Err(ShellError::new(
            ERR_CONFIG_HELPER_FAILED,
            "缺少 node.exe 或 launcher.mjs，无法读取配置",
        ));
    }
    let mut cmd = Command::new(&node);
    cmd.arg(&launcher)
        .arg("--print-config")
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| {
        ShellError::new(
            ERR_CONFIG_HELPER_FAILED,
            format!("无法启动配置助手：{e}"),
        )
    })?;
    let stdout = child.stdout.take();
    let reader = std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::new();
        if let Some(mut out) = stdout {
            let _ = out.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });
    let deadline = Instant::now() + Duration::from_millis(CONFIG_HELPER_TIMEOUT_MS);
    let mut status = None;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                status = Some(st);
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader.join();
                    return Err(ShellError::new(
                        ERR_CONFIG_HELPER_FAILED,
                        "配置助手超过 5 秒未返回",
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => break,
        }
    }
    let stdout = reader.join().unwrap_or_default();
    let exit_success = status.map(|s| s.success()).unwrap_or(false);
    parse_helper_output(exit_success, &stdout)
}

/// Paths of the package files that make up a complete portable bundle.
pub fn root_package_flags(root: &Path) -> (bool, bool, bool, bool) {
    (
        root.join("node.exe").is_file(),
        root.join("dist").join("server.js").is_file(),
        root.join("launcher.mjs").is_file(),
        root.join("node_modules").is_dir(),
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Preflight {
    pub node_exe: bool,
    pub server: bool,
    pub launcher: bool,
    pub node_modules: bool,
    pub data_dir_writable: bool,
    pub not_unc: bool,
}

pub fn is_unc_path(raw: &str) -> bool {
    let p = raw.trim();
    p.starts_with("\\\\") || p.starts_with("//")
}

fn probe_one_dir(dir: &Path) -> bool {
    let probe = dir.join(format!(".write-probe-{}", std::process::id()));
    let ok = fs::write(&probe, b"ok").is_ok();
    let removed = fs::remove_file(&probe).is_ok() || !probe.exists();
    ok && removed
}

/// True-write probe in `data_dir` (and `<data_dir>/.webview2`).
///
/// `create_dirs=false` is used by the read-only diagnostic modes: it never
/// creates `data_dir`; if the directory is missing it probes the nearest
/// existing ancestor instead. `create_dirs=true` is used by the GUI start
/// flow, which creates the data directory and the WebView2 profile directory.
pub fn probe_data_dir(raw: &str, create_dirs: bool) -> bool {
    if is_unc_path(raw) {
        return false;
    }
    let dir = Path::new(raw);
    if !dir.exists() {
        if create_dirs {
            if fs::create_dir_all(dir).is_err() {
                return false;
            }
        } else {
            let mut anc = dir.parent();
            while let Some(p) = anc {
                if p.exists() {
                    if !p.is_dir() {
                        return false;
                    }
                    return probe_one_dir(p);
                }
                anc = p.parent();
            }
            return false;
        }
    }
    if !dir.is_dir() {
        return false;
    }
    if !probe_one_dir(dir) {
        return false;
    }
    let webview = dir.join(".webview2");
    if create_dirs {
        if fs::create_dir_all(&webview).is_err() {
            return false;
        }
        if !probe_one_dir(&webview) {
            return false;
        }
    } else if webview.exists() {
        if !webview.is_dir() || !probe_one_dir(&webview) {
            return false;
        }
    }
    true
}

/// Run preflight checks. Returns the boolean summary plus the first blocking
/// error (package completeness first, then UNC, then writability).
pub fn run_preflight(cfg: &ShellConfig, create_dirs: bool) -> (Preflight, Option<ShellError>) {
    let root = Path::new(&cfg.root);
    let node_exe = Path::new(&cfg.node).is_file();
    let server = Path::new(&cfg.server).is_file();
    let launcher = root.join("launcher.mjs").is_file();
    let node_modules = root.join("node_modules").is_dir();
    let not_unc = !is_unc_path(&cfg.data_dir);
    let data_dir_writable = if not_unc {
        probe_data_dir(&cfg.data_dir, create_dirs)
    } else {
        false
    };
    let pre = Preflight {
        node_exe,
        server,
        launcher,
        node_modules,
        data_dir_writable,
        not_unc,
    };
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
    let err = if !missing.is_empty() {
        Some(ShellError::new(
            ERR_PACKAGE_INCOMPLETE,
            format!("包不完整：缺少 {}（根目录：{}）", missing.join("、"), cfg.root),
        ))
    } else if !not_unc {
        Some(ShellError::new(
            ERR_DATA_DIR_UNSUPPORTED_UNC,
            format!("数据目录位于 UNC/网络路径，不支持：{}", cfg.data_dir),
        ))
    } else if !data_dir_writable {
        Some(ShellError::new(
            ERR_DATA_DIR_UNWRITABLE,
            format!("数据目录不可写：{}", cfg.data_dir),
        ))
    } else {
        None
    };
    (pre, err)
}

/// Pure reference implementation of the `launcher.mjs --print-config`
/// resolution rules (CONTRACT §1). Production reads the config from the
/// launcher; this function exists so the contract rules can be unit tested in
/// Rust without spawning Node.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PortableInput<'a> {
    Missing,
    Content(&'a str),
}

#[allow(dead_code)]
pub fn resolve_data_dir_contract(
    root: &str,
    env_data_dir: Option<&str>,
    portable: PortableInput<'_>,
) -> Result<(String, &'static str), ShellError> {
    let root_path = Path::new(root);
    let resolve = |raw: &str| -> String {
        let raw = raw.trim();
        let p = Path::new(raw);
        if p.is_absolute() {
            raw.replace('/', "\\")
        } else {
            let joined = root_path.join(raw);
            std::path::absolute(&joined)
                .unwrap_or(joined)
                .to_string_lossy()
                .replace('/', "\\")
        }
    };
    let default_dir = || -> String {
        let joined = root_path.join("data");
        std::path::absolute(&joined)
            .unwrap_or(joined)
            .to_string_lossy()
            .replace('/', "\\")
    };
    if let Some(v) = env_data_dir {
        let v = v.trim();
        if !v.is_empty() {
            return Ok((resolve(v), "env"));
        }
    }
    let raw = match portable {
        PortableInput::Missing => return Ok((default_dir(), "default")),
        PortableInput::Content(s) => s,
    };
    let value: serde_json::Value = serde_json::from_str(raw).map_err(|_| {
        ShellError::new(ERR_PORTABLE_CONFIG_INVALID, "portable.json 不是合法 JSON")
    })?;
    let obj = value.as_object().ok_or_else(|| {
        ShellError::new(ERR_PORTABLE_CONFIG_INVALID, "portable.json 顶层不是对象")
    })?;
    match obj.get("dataDir") {
        None => Ok((default_dir(), "default")),
        Some(serde_json::Value::String(s)) if !s.trim().is_empty() => {
            Ok((resolve(s), "portable"))
        }
        Some(_) => Err(ShellError::new(
            ERR_PORTABLE_CONFIG_INVALID,
            "portable.json 的 dataDir 必须是非空字符串",
        )),
    }
}

// ------------------------------------------------------------------ navigation

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NavDecision {
    Allow,
    OpenExternal(String),
    Deny,
}

/// Navigation inside the main window:
/// only `http://127.0.0.1:<this port>` is allowed to load in-place. Any other
/// http(s) URL goes to the system browser; every other scheme is denied.
pub fn navigation_decision(raw: &str, port: u16) -> NavDecision {
    let url = match tauri::Url::parse(raw) {
        Ok(u) => u,
        Err(_) => return NavDecision::Deny,
    };
    match url.scheme() {
        "http" | "https" => {
            if url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port_or_known_default() == Some(port)
            {
                NavDecision::Allow
            } else {
                NavDecision::OpenExternal(url.to_string())
            }
        }
        _ => NavDecision::Deny,
    }
}

/// New-window requests (window.open / target=_blank) never create a second
/// Tauri window: http(s) targets are handed to the system browser, other
/// schemes are denied.
pub fn new_window_decision(raw: &str) -> NavDecision {
    match tauri::Url::parse(raw) {
        Ok(u) if matches!(u.scheme(), "http" | "https") => NavDecision::OpenExternal(u.to_string()),
        _ => NavDecision::Deny,
    }
}

/// Format a native `MessageBoxW` body. Never includes tokens or URLs.
pub fn format_failure_dialog(code: &str, message: &str, log_dir: &str) -> String {
    format!(
        "错误码：{code}\n{message}\n\n日志目录：{log_dir}\n\n可在托盘图标右键菜单选择「重新启动服务」或「退出 PodChat」。"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(name: &str) -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let p = std::env::temp_dir().join(format!(
            "podchat-contract-{name}-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    fn good_config_json() -> String {
        json!({
            "ok": true,
            "root": "C:\\PodChat",
            "node": "C:\\PodChat\\node.exe",
            "server": "C:\\PodChat\\dist\\server.js",
            "dataDir": "C:\\PodChat\\data",
            "runtimeFile": "C:\\PodChat\\data\\.runtime.json",
            "logDir": "C:\\PodChat\\data\\logs",
            "configSource": "portable"
        })
        .to_string()
    }

    #[test]
    fn config_helper_json_good_bad_and_error_lines() {
        let cfg = parse_helper_output(true, &format!("{}\n", good_config_json())).unwrap();
        assert!(cfg.ok);
        assert_eq!(cfg.data_dir, "C:\\PodChat\\data");
        assert_eq!(cfg.runtime_file, "C:\\PodChat\\data\\.runtime.json");
        assert_eq!(cfg.log_dir, "C:\\PodChat\\data\\logs");
        assert_eq!(cfg.config_source, "portable");

        // Banner + JSON is not a single JSON line.
        assert_eq!(
            parse_helper_output(true, &format!("PodChat banner\n{}", good_config_json()))
                .unwrap_err()
                .code,
            ERR_CONFIG_HELPER_FAILED
        );
        // Pretty-printed multi-line JSON is rejected as well.
        let pretty = serde_json::to_string_pretty(&serde_json::from_str::<Value>(
            &good_config_json(),
        )
        .unwrap())
        .unwrap();
        assert_eq!(
            parse_helper_output(true, &pretty).unwrap_err().code,
            ERR_CONFIG_HELPER_FAILED
        );
        assert_eq!(
            parse_helper_output(true, "not json").unwrap_err().code,
            ERR_CONFIG_HELPER_FAILED
        );
        assert_eq!(
            parse_helper_output(true, "").unwrap_err().code,
            ERR_CONFIG_HELPER_FAILED
        );
        // Non-zero exit with no JSON -> CONFIG_HELPER_FAILED.
        assert_eq!(
            parse_helper_output(false, &good_config_json()).unwrap_err().code,
            ERR_CONFIG_HELPER_FAILED
        );
        // Explicit PORTABLE_CONFIG_INVALID is passed through (even on exit 2).
        let inv = json!({"ok": false, "error": "PORTABLE_CONFIG_INVALID", "message": "坏的 portable.json"}).to_string();
        let err = parse_helper_output(false, &inv).unwrap_err();
        assert_eq!(err.code, ERR_PORTABLE_CONFIG_INVALID);
        assert!(err.message.contains("portable.json"));
        // Missing fields / bad source / ok:false with another code.
        let mut v: Value = serde_json::from_str(&good_config_json()).unwrap();
        v.as_object_mut().unwrap().remove("dataDir");
        assert_eq!(
            parse_helper_output(true, &v.to_string()).unwrap_err().code,
            ERR_CONFIG_HELPER_FAILED
        );
        let mut v: Value = serde_json::from_str(&good_config_json()).unwrap();
        v["configSource"] = json!("bogus");
        assert_eq!(
            parse_helper_output(true, &v.to_string()).unwrap_err().code,
            ERR_CONFIG_HELPER_FAILED
        );
        let other = json!({"ok": false, "error": "SOMETHING_ELSE", "message": "x"}).to_string();
        assert_eq!(
            parse_helper_output(false, &other).unwrap_err().code,
            ERR_CONFIG_HELPER_FAILED
        );
    }

    #[test]
    fn config_priority_env_portable_default_and_invalid() {
        let root = temp_dir("resolve");
        let root_s = root.to_string_lossy().to_string();
        let expect_join = |rel: &str| -> String {
            std::path::absolute(root.join(rel))
                .unwrap()
                .to_string_lossy()
                .replace('/', "\\")
        };
        // env relative wins over portable; whitespace is trimmed; surrounding spaces ignored.
        let (data, src) = resolve_data_dir_contract(
            &root_s,
            Some("  rel-env  "),
            PortableInput::Content(r#"{"dataDir":"rel-portable"}"#),
        )
        .unwrap();
        assert_eq!(src, "env");
        assert_eq!(data, expect_join("rel-env"));

        // blank env falls through to portable (relative to root).
        let (data, src) = resolve_data_dir_contract(
            &root_s,
            Some("   "),
            PortableInput::Content(r#"{"dataDir":"rel-portable"}"#),
        )
        .unwrap();
        assert_eq!(src, "portable");
        assert_eq!(data, expect_join("rel-portable"));

        // absolute env is returned as-is (windows separators).
        let (data, src) =
            resolve_data_dir_contract(&root_s, Some(r"C:\PodChatAbs\data"), PortableInput::Missing)
                .unwrap();
        assert_eq!(src, "env");
        assert_eq!(data, r"C:\PodChatAbs\data");

        // absolute portable dir.
        let (data, src) = resolve_data_dir_contract(
            &root_s,
            None,
            PortableInput::Content(r#"{"dataDir":"C:\\PodChatAbs\\portable"}"#),
        )
        .unwrap();
        assert_eq!(src, "portable");
        assert_eq!(data, r"C:\PodChatAbs\portable");

        // missing portable.json -> default ./data next to launcher.
        let (data, src) =
            resolve_data_dir_contract(&root_s, None, PortableInput::Missing).unwrap();
        assert_eq!(src, "default");
        assert_eq!(data, expect_join("data"));
        // valid object without dataDir -> default.
        let (data, src) =
            resolve_data_dir_contract(&root_s, None, PortableInput::Content("{}")).unwrap();
        assert_eq!(src, "default");
        assert_eq!(data, expect_join("data"));

        // bad JSON / top-level non-object / bad dataDir -> PORTABLE_CONFIG_INVALID.
        for bad in ["{", "[]", "null", r#"{"dataDir":5}"#, r#"{"dataDir":""}"#, r#"{"dataDir":"   "}"#] {
            let err = resolve_data_dir_contract(&root_s, None, PortableInput::Content(bad))
                .unwrap_err();
            assert_eq!(err.code, ERR_PORTABLE_CONFIG_INVALID, "input={bad}");
        }
        let _ = fs::remove_dir_all(&root);
    }

    fn cfg_for(root: &Path, data_dir: &str) -> ShellConfig {
        ShellConfig {
            ok: true,
            root: root.to_string_lossy().to_string(),
            node: root.join("node.exe").to_string_lossy().to_string(),
            server: root.join("dist").join("server.js").to_string_lossy().to_string(),
            data_dir: data_dir.to_string(),
            runtime_file: Path::new(data_dir).join(".runtime.json").to_string_lossy().to_string(),
            log_dir: Path::new(data_dir).join("logs").to_string_lossy().to_string(),
            config_source: "default".to_string(),
        }
    }

    fn make_package(root: &Path) {
        fs::create_dir_all(root.join("dist")).unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::write(root.join("node.exe"), b"stub").unwrap();
        fs::write(root.join("dist").join("server.js"), b"stub").unwrap();
        fs::write(root.join("launcher.mjs"), b"stub").unwrap();
    }

    #[test]
    fn preflight_package_unc_writable_and_no_probe_residue() {
        let root = temp_dir("preflight");
        make_package(&root);
        let data = root.join("data");
        fs::create_dir_all(&data).unwrap();
        let cfg = cfg_for(&root, &data.to_string_lossy());

        // read-only diagnostic probe (create_dirs=false) on an existing dir.
        let (pre, err) = run_preflight(&cfg, false);
        assert!(err.is_none(), "{err:?}");
        assert_eq!(
            pre,
            Preflight {
                node_exe: true,
                server: true,
                launcher: true,
                node_modules: true,
                data_dir_writable: true,
                not_unc: true
            }
        );
        let residue: Vec<_> = fs::read_dir(&data)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".write-probe-")
            })
            .collect();
        assert!(residue.is_empty(), "write probe must be removed");

        // missing dist/server.js -> PACKAGE_INCOMPLETE.
        fs::remove_file(root.join("dist").join("server.js")).unwrap();
        let (pre, err) = run_preflight(&cfg, false);
        assert_eq!(pre.server, false);
        assert_eq!(err.unwrap().code, ERR_PACKAGE_INCOMPLETE);
        fs::write(root.join("dist").join("server.js"), b"stub").unwrap();

        // data path is a file, not a directory -> DATA_DIR_UNWRITABLE.
        let not_dir = root.join("data-is-a-file");
        fs::write(&not_dir, b"x").unwrap();
        let cfg2 = cfg_for(&root, &not_dir.to_string_lossy());
        let (pre, err) = run_preflight(&cfg2, false);
        assert_eq!(pre.data_dir_writable, false);
        assert_eq!(err.unwrap().code, ERR_DATA_DIR_UNWRITABLE);

        // UNC data dir -> DATA_DIR_UNSUPPORTED_UNC and notUnc=false.
        let cfg3 = cfg_for(&root, r"\\server\share\podchat-data");
        let (pre, err) = run_preflight(&cfg3, false);
        assert_eq!(pre.not_unc, false);
        assert_eq!(pre.data_dir_writable, false);
        assert_eq!(err.unwrap().code, ERR_DATA_DIR_UNSUPPORTED_UNC);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn navigation_policy_dynamic_port_and_schemes() {
        assert_eq!(
            navigation_decision("http://127.0.0.1:2333/", 2333),
            NavDecision::Allow
        );
        assert_eq!(
            navigation_decision("http://127.0.0.1:2333/some/path?x=1#y", 2333),
            NavDecision::Allow
        );
        // Allow-list is bound to the current port.
        assert_eq!(
            navigation_decision("http://127.0.0.1:2333/", 2334),
            NavDecision::OpenExternal("http://127.0.0.1:2333/".to_string())
        );
        assert_eq!(
            navigation_decision("http://127.0.0.1:2334/", 2334),
            NavDecision::Allow
        );
        // Other hosts / schemes go to the system browser.
        assert!(matches!(
            navigation_decision("https://example.com/x", 2333),
            NavDecision::OpenExternal(_)
        ));
        assert!(matches!(
            navigation_decision("http://localhost:2333/", 2333),
            NavDecision::OpenExternal(_)
        ));
        assert!(matches!(
            navigation_decision("https://127.0.0.1:2333/", 2333),
            NavDecision::OpenExternal(_)
        ));
        assert!(matches!(
            navigation_decision("http://127.0.0.2:2333/", 2333),
            NavDecision::OpenExternal(_)
        ));
        // Everything else is denied.
        for bad in [
            "file:///C:/Windows/win.ini",
            "javascript:alert(1)",
            "data:text/html,<b>x</b>",
            "mailto:user@example.com",
            "ftp://example.com/x",
            "about:blank",
            "not a url",
        ] {
            assert_eq!(navigation_decision(bad, 2333), NavDecision::Deny, "{bad}");
        }
        // New windows: http(s) -> system browser; other schemes denied.
        assert!(matches!(
            new_window_decision("https://example.com/"),
            NavDecision::OpenExternal(_)
        ));
        assert!(matches!(
            new_window_decision("http://127.0.0.1:2333/"),
            NavDecision::OpenExternal(_)
        ));
        assert_eq!(new_window_decision("file:///C:/x"), NavDecision::Deny);
        assert_eq!(new_window_decision("javascript:alert(1)"), NavDecision::Deny);
    }

    #[test]
    fn failure_dialog_mentions_code_message_and_log_dir() {
        let text = format_failure_dialog("PACKAGE_INCOMPLETE", "包不完整", r"D:\PodChat\data\logs");
        assert!(text.contains("PACKAGE_INCOMPLETE"));
        assert!(text.contains("包不完整"));
        assert!(text.contains(r"D:\PodChat\data\logs"));
    }
}
