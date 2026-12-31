//! Tauri v2 shell: tray, main window, single-instance wake-up, background
//! startup/readiness/monitor threads, close-to-tray and graceful exit.
//!
//! The page served by Node has zero Tauri IPC: no `#[tauri::command]` is
//! defined, capabilities only contain `core:default`, and the tray/window
//! actions all live in Rust.

use crate::contract::*;
use crate::instance::*;
use crate::job::Job;
use crate::shutdown::*;
use crate::state::*;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::WebviewWindowBuilder;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, Wry};
use tauri_plugin_opener::OpenerExt;

pub struct AppState(pub Arc<Mutex<ShellState>>);

pub struct ShellState {
    pub status: ShellStatus,
    pub run_id: u64,
    pub child: Option<Child>,
    pub job: Option<Job>,
    /// Runtime confirmed by readiness (owned) or by the external probe.
    pub runtime: Option<RuntimeInfo>,
    /// Runtime file seen while our own child was starting; used to prove that
    /// a runtime file is still ours before removing it on exit.
    pub owned_runtime: Option<RuntimeInfo>,
    pub config: Option<ShellConfig>,
    pub wake_pending: bool,
    pub toggle_item: Option<MenuItem<Wry>>,
    pub restart_item: Option<MenuItem<Wry>>,
}

impl ShellState {
    fn new() -> Self {
        Self {
            status: ShellStatus::Starting,
            run_id: 1,
            child: None,
            job: None,
            runtime: None,
            owned_runtime: None,
            config: None,
            wake_pending: false,
            toggle_item: None,
            restart_item: None,
        }
    }
}

const TRAY_ID: &str = "podchat-tray";
const WINDOW_LABEL: &str = "main";

fn shared_of(app: &AppHandle) -> Arc<Mutex<ShellState>> {
    app.state::<AppState>().0.clone()
}

/// Update the tray's toggle menu item text from a background thread so
/// main-thread callbacks (`on_window_event`, `on_tray_icon_event`, etc.)
/// never deadlock by calling `MenuItem::set_text` directly.
fn sync_toggle_item_async(app: &AppHandle, visible: bool) {
    let app = app.clone();
    std::thread::spawn(move || {
        let shared = shared_of(&app);
        let item = shared.lock().unwrap().toggle_item.clone();
        if let Some(item) = item {
            let _ = item.set_text(toggle_menu_label(visible));
        }
    });
}

fn show_focus(window: &WebviewWindow) {
    let _ = window.unminimize();
    let shown = window.show().is_ok();
    let _ = window.set_focus();
    if shown {
        sync_toggle_item_async(window.app_handle(), true);
    }
}

/// Main entry for the GUI path. Never called from `--diagnose`.
pub fn run_gui() {
    let shared = Arc::new(Mutex::new(ShellState::new()));
    let app_state = AppState(shared.clone());
    let builder = tauri::Builder::default()
        // Must be the first plugin registered (design §3.2 / §3.5).
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            handle_wake(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .manage(app_state)
        .setup(move |app| {
            setup_shell(app.handle(), &shared)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let shared = shared_of(window.app_handle());
                let status = shared.lock().unwrap().status.clone();
                if close_requested_decision(&status) == CloseDecision::PreventAndHide {
                    api.prevent_close();
                    let _ = window.hide();
                    sync_toggle_item_async(window.app_handle(), false);
                }
            }
        });
    let app = builder
        .build(tauri::generate_context!())
        .expect("PodChat: failed to build Tauri application");
    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            let shared = shared_of(app_handle);
            let decision = {
                let guard = shared.lock().unwrap();
                exit_requested_decision(&guard.status)
            };
            if decision == ExitGuardDecision::Prevent {
                api.prevent_exit();
            }
        }
    });
}

fn setup_shell(app: &AppHandle, shared: &Arc<Mutex<ShellState>>) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "显示 PodChat", true, None::<&str>)?;
    let restart_item =
        MenuItem::with_id(app, "restart", "重新启动服务", false, None::<&str>)?;
    let open_data_item =
        MenuItem::with_id(app, "open-data", "打开数据目录", true, None::<&str>)?;
    let open_logs_item =
        MenuItem::with_id(app, "open-logs", "打开日志目录", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 PodChat", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &show_item,
            &restart_item,
            &sep1,
            &open_data_item,
            &open_logs_item,
            &sep2,
            &quit_item,
        ],
    )?;

    let mut tray_builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("PodChat（启动中…）")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let app = app.clone();
            let id = event.id().as_ref().to_string();
            // Menu handlers run on the main thread; blocking Tauri helpers
            // (set_enabled / set_tooltip / window build) must run off it.
            std::thread::spawn(move || handle_menu(&app, &id));
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                handle_wake(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon().cloned() {
        tray_builder = tray_builder.icon(icon);
    }
    let _tray = tray_builder.build(app)?;
    {
        let mut g = shared.lock().unwrap();
        g.toggle_item = Some(show_item);
        g.restart_item = Some(restart_item);
    }

    let app_handle = app.clone();
    let shared_start = shared.clone();
    std::thread::spawn(move || run_start_flow(app_handle, shared_start, 1));
    Ok(())
}

/// Refresh the tray tooltip and the restart item's enabled state. Must be
/// called from a background thread (the Tauri menu/tray setters block on the
/// main thread).
fn refresh_tray(app: &AppHandle, status: &ShellStatus) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(status.tooltip()));
    }
    let shared = shared_of(app);
    let item = shared.lock().unwrap().restart_item.clone();
    if let Some(item) = item {
        let _ = item.set_enabled(status.restart_enabled());
    }
}

#[cfg(windows)]
fn show_error_dialog(title: &str, text: &str) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, MB_ICONERROR, MB_OK, MB_SETFOREGROUND,
    };
    let wide = |s: &str| -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };
    let title_w = wide(title);
    let text_w = wide(text);
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text_w.as_ptr(),
            title_w.as_ptr(),
            MB_OK | MB_ICONERROR | MB_SETFOREGROUND,
        );
    }
}

#[cfg(not(windows))]
fn show_error_dialog(title: &str, text: &str) {
    eprintln!("{title}: {text}");
}

fn cancelled(shared: &Arc<Mutex<ShellState>>, run_id: u64) -> bool {
    let g = shared.lock().unwrap();
    g.status.is_exiting() || g.run_id != run_id
}

/// Put the shell in Failed(code), terminate/drop the Job and child it owns
/// (never another process), refresh the tray and show a native error dialog.
/// The existing main window (if any) is kept for the retry path.
fn fail_run(
    app: &AppHandle,
    shared: &Arc<Mutex<ShellState>>,
    run_id: u64,
    code: &'static str,
    message: String,
    log_dir: &str,
    dialog_title: &str,
) {
    let (taken_child, taken_job) = {
        let mut g = shared.lock().unwrap();
        if g.run_id != run_id || g.status.is_exiting() {
            return;
        }
        g.status = ShellStatus::Failed {
            code: code.to_string(),
            message: message.clone(),
        };
        g.runtime = None;
        g.owned_runtime = None;
        (g.child.take(), g.job.take())
    };
    if let Some(job) = taken_job.as_ref() {
        job.terminate(1);
    }
    if let Some(mut child) = taken_child {
        for _ in 0..40 {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => std::thread::sleep(Duration::from_millis(25)),
                Err(_) => break,
            }
        }
    }
    drop(taken_job);
    let status = ShellStatus::Failed {
        code: code.to_string(),
        message: message.clone(),
    };
    refresh_tray(app, &status);
    show_error_dialog(
        dialog_title,
        &format_failure_dialog(code, &message, log_dir),
    );
}

fn fallback_log_dir(root: &Path) -> String {
    root.join("data")
        .join("logs")
        .to_string_lossy()
        .to_string()
}

/// Background start flow: config helper -> preflight -> five-state probe ->
/// adopt external / refuse conflict / spawn own + wait for readiness.
fn run_start_flow(app: AppHandle, shared: Arc<Mutex<ShellState>>, run_id: u64) {
    if cancelled(&shared, run_id) {
        return;
    }
    let root = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."));
    let fallback_logs = fallback_log_dir(&root);

    let (node_exe, server, launcher, node_modules) = root_package_flags(&root);
    if !(node_exe && server && launcher && node_modules) {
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
        fail_run(
            &app,
            &shared,
            run_id,
            ERR_PACKAGE_INCOMPLETE,
            format!(
                "包不完整：缺少 {}（根目录：{}）",
                missing.join("、"),
                root.display()
            ),
            &fallback_logs,
            "PodChat 启动失败",
        );
        return;
    }
    let cfg = match run_config_helper(&root) {
        Ok(c) => c,
        Err(e) => {
            fail_run(
                &app,
                &shared,
                run_id,
                e.code,
                e.message,
                &fallback_logs,
                "PodChat 启动失败",
            );
            return;
        }
    };
    if cancelled(&shared, run_id) {
        return;
    }
    let (_pre, perr) = run_preflight(&cfg, true);
    if let Some(e) = perr {
        fail_run(
            &app,
            &shared,
            run_id,
            e.code,
            e.message,
            &cfg.log_dir,
            "PodChat 启动失败",
        );
        return;
    }
    if cancelled(&shared, run_id) {
        return;
    }
    let (state, runtime) = probe_instance(&cfg.runtime_path());
    if cancelled(&shared, run_id) {
        return;
    }
    match state {
        InstanceState::External => {
            let Some(rt) = runtime else {
                fail_run(
                    &app,
                    &shared,
                    run_id,
                    ERR_IDENTITY_CONFLICT,
                    "外部实例信息不完整".to_string(),
                    &cfg.log_dir,
                    "PodChat 启动失败",
                );
                return;
            };
            let Some(port) = rt.port else {
                fail_run(
                    &app,
                    &shared,
                    run_id,
                    ERR_IDENTITY_CONFLICT,
                    "外部实例缺少端口".to_string(),
                    &cfg.log_dir,
                    "PodChat 启动失败",
                );
                return;
            };
            finish_external(&app, &shared, run_id, &cfg, &rt, port);
        }
        InstanceState::Conflict => {
            fail_run(
                &app,
                &shared,
                run_id,
                ERR_IDENTITY_CONFLICT,
                "检测到端口上有另一个 PodChat 实例或身份不一致；未启动新实例、未终止任何进程、未删除任何文件".to_string(),
                &cfg.log_dir,
                "PodChat 启动失败",
            );
        }
        InstanceState::Unconfirmed => {
            fail_run(
                &app,
                &shared,
                run_id,
                ERR_UNCONFIRMED_INSTANCE,
                "已有实例未确认（可能在忙），请稍后重试；不会启动第二个实例，也不会删除 runtime 文件".to_string(),
                &cfg.log_dir,
                "PodChat 启动失败",
            );
        }
        InstanceState::None | InstanceState::Stale => {
            run_owned_flow(&app, &shared, run_id, &cfg);
        }
    }
}

fn finish_external(
    app: &AppHandle,
    shared: &Arc<Mutex<ShellState>>,
    run_id: u64,
    cfg: &ShellConfig,
    rt: &RuntimeInfo,
    port: u16,
) {
    {
        let mut g = shared.lock().unwrap();
        if g.run_id != run_id || g.status.is_exiting() {
            return;
        }
        g.status = ShellStatus::ReadyExternal { port };
        g.runtime = Some(rt.clone());
        g.owned_runtime = None;
        g.config = Some(cfg.clone());
        g.child = None;
        g.job = None;
    }
    match build_main_window(app, cfg, port) {
        Ok(window) => {
            let (is_exiting, stale_run) = {
                let mut g = shared.lock().unwrap();
                let exiting = g.status.is_exiting();
                let stale = g.run_id != run_id;
                if !exiting && !stale {
                    g.wake_pending = false;
                }
                (exiting, stale)
            };
            if is_exiting || stale_run {
                let _ = window.destroy();
                sync_toggle_item_async(app, false);
                return;
            }
            refresh_tray(app, &ShellStatus::ReadyExternal { port });
            show_focus(&window);
        }
        Err(e) => {
            fail_run(
                app,
                shared,
                run_id,
                ERR_STARTUP_TIMEOUT,
                format!("外部实例可用，但创建主窗口失败：{e}"),
                &cfg.log_dir,
                "PodChat 启动失败",
            );
        }
    }
}

fn run_owned_flow(
    app: &AppHandle,
    shared: &Arc<Mutex<ShellState>>,
    run_id: u64,
    cfg: &ShellConfig,
) {
    let job = match Job::new() {
        Ok(j) => j,
        Err(e) => {
            fail_run(
                app,
                shared,
                run_id,
                ERR_SERVER_EXITED,
                format!("无法创建 Job Object：{e}"),
                &cfg.log_dir,
                "PodChat 启动失败",
            );
            return;
        }
    };
    let log_dir = cfg.log_dir_path();
    if fs::create_dir_all(&log_dir).is_err() {
        fail_run(
            app,
            shared,
            run_id,
            ERR_DATA_DIR_UNWRITABLE,
            format!("无法创建日志目录：{}", log_dir.display()),
            &cfg.log_dir,
            "PodChat 启动失败",
        );
        return;
    }
    let out_file = OpenOptions::new()
        .append(true)
        .create(true)
        .open(log_dir.join("podchat.out.log"));
    let err_file = OpenOptions::new()
        .append(true)
        .create(true)
        .open(log_dir.join("podchat.err.log"));
    let (out_file, err_file) = match (out_file, err_file) {
        (Ok(o), Ok(e)) => (o, e),
        _ => {
            fail_run(
                app,
                shared,
                run_id,
                ERR_DATA_DIR_UNWRITABLE,
                format!("无法打开日志文件：{}", log_dir.display()),
                &cfg.log_dir,
                "PodChat 启动失败",
            );
            return;
        }
    };
    // Two independent append handles, one per stream; never clone one handle.
    let mut cmd = Command::new(&cfg.node);
    cmd.arg(&cfg.server)
        .current_dir(&cfg.root)
        .env("DATA_DIR", &cfg.data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(out_file))
        .stderr(Stdio::from(err_file));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            fail_run(
                app,
                shared,
                run_id,
                ERR_SERVER_EXITED,
                format!("无法启动服务进程：{e}"),
                &cfg.log_dir,
                "PodChat 启动失败",
            );
            return;
        }
    };
    let pid = child.id();
    let mut child_opt = Some(child);
    let mut job_opt = Some(job);
    let stored = {
        let mut g = shared.lock().unwrap();
        if g.run_id == run_id && !g.status.is_exiting() {
            if let Some(c) = child_opt.as_ref() {
                if let Err(e) = job_opt.as_ref().expect("job").assign_child(c) {
                    drop(g);
                    if let Some(c) = child_opt.as_mut() {
                        let _ = c.kill();
                        let _ = c.wait();
                    }
                    drop(job_opt);
                    fail_run(
                        app,
                        shared,
                        run_id,
                        ERR_SERVER_EXITED,
                        format!("无法把服务进程加入 Job：{e}"),
                        &cfg.log_dir,
                        "PodChat 启动失败",
                    );
                    return;
                }
            }
            g.child = child_opt.take();
            g.job = job_opt.take();
            g.runtime = None;
            g.owned_runtime = None;
            g.config = Some(cfg.clone());
            true
        } else {
            false
        }
    };
    if !stored {
        // Exit raced with spawn: closing our Job kills our own child.
        drop(job_opt);
        drop(child_opt);
        return;
    }

    let deadline = Instant::now() + Duration::from_millis(READY_TIMEOUT_MS);
    loop {
        if cancelled(shared, run_id) {
            return;
        }
        // 1. child exited early?
        let wait_result = {
            let mut g = shared.lock().unwrap();
            if g.run_id != run_id || g.status.is_exiting() {
                return;
            }
            match g.child.as_mut() {
                Some(c) => c.try_wait(),
                None => return,
            }
        };
        if let Ok(Some(status)) = wait_result {
            let code_text = match status.code() {
                Some(c) => format!("服务提前退出（exit code {c}）"),
                None => "服务提前退出".to_string(),
            };
            fail_run(
                app,
                shared,
                run_id,
                ERR_SERVER_EXITED,
                code_text,
                &cfg.log_dir,
                "PodChat 启动失败",
            );
            return;
        }
        // 2. read runtime and (when it names our child) verify health.
        let mut ready_rt: Option<RuntimeInfo> = None;
        if let RuntimeRead::Parsed(rt) = read_runtime_classified(&cfg.runtime_path()) {
            if rt.pid == Some(pid) && rt.usable_candidate() {
                {
                    let mut g = shared.lock().unwrap();
                    if g.run_id == run_id && !g.status.is_exiting() {
                        g.owned_runtime = Some(rt.clone());
                    }
                }
                if let Some(port) = rt.port {
                    if probe_health_once(port, &rt, READY_HEALTH_TIMEOUT_MS)
                        == HealthVerdict::External
                    {
                        ready_rt = Some(rt);
                    }
                }
            } else if rt.pid != Some(pid) && rt.usable_candidate() {
                // TOCTOU: another healthy instance may have replaced the
                // runtime file before our child could write it.
                let other_pid = rt.pid.expect("usable candidate has pid");
                let other_port = rt.port.expect("usable candidate has port");
                if pid_is_alive(other_pid)
                    && probe_health_once(other_port, &rt, READY_HEALTH_TIMEOUT_MS)
                        == HealthVerdict::External
                {
                    fail_run(
                        app,
                        shared,
                        run_id,
                        ERR_IDENTITY_CONFLICT,
                        "启动期间 runtime 被另一个健康 PodChat 实例改写；已终止自己的服务进程，未触碰对方".to_string(),
                        &cfg.log_dir,
                        "PodChat 启动失败",
                    );
                    return;
                }
            }
        }
        if let Some(rt) = ready_rt {
            finish_owned(app, shared, run_id, cfg, &rt, pid);
            return;
        }
        if Instant::now() >= deadline {
            fail_run(
                app,
                shared,
                run_id,
                ERR_STARTUP_TIMEOUT,
                "服务没有在 45 秒内就绪；已终止本次启动的服务进程".to_string(),
                &cfg.log_dir,
                "PodChat 启动失败",
            );
            return;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(
            Duration::from_millis(READY_POLL_MS).min(remaining.max(Duration::from_millis(1))),
        );
    }
}

fn finish_owned(
    app: &AppHandle,
    shared: &Arc<Mutex<ShellState>>,
    run_id: u64,
    cfg: &ShellConfig,
    rt: &RuntimeInfo,
    pid: u32,
) {
    let (Some(port), Some(instance_id)) = (rt.port, rt.instance_id.clone()) else {
        return;
    };
    {
        let mut g = shared.lock().unwrap();
        if g.run_id != run_id || g.status.is_exiting() {
            return;
        }
        g.status = ShellStatus::ReadyOwned {
            port,
            pid,
            instance_id: instance_id.clone(),
        };
        g.runtime = Some(rt.clone());
        g.owned_runtime = Some(rt.clone());
        g.config = Some(cfg.clone());
    }
    match build_main_window(app, cfg, port) {
        Ok(window) => {
            let (is_exiting, stale_run) = {
                let mut g = shared.lock().unwrap();
                let exiting = g.status.is_exiting();
                let stale = g.run_id != run_id;
                if !exiting && !stale {
                    g.wake_pending = false;
                }
                (exiting, stale)
            };
            if is_exiting || stale_run {
                let _ = window.destroy();
                sync_toggle_item_async(app, false);
                return;
            }
            refresh_tray(
                app,
                &ShellStatus::ReadyOwned {
                    port,
                    pid,
                    instance_id: instance_id.clone(),
                },
            );
            show_focus(&window);
            spawn_monitor(app.clone(), shared.clone(), run_id, pid);
        }
        Err(e) => {
            fail_run(
                app,
                shared,
                run_id,
                ERR_STARTUP_TIMEOUT,
                format!("服务已就绪，但创建主窗口失败：{e}"),
                &cfg.log_dir,
                "PodChat 启动失败",
            );
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn spawn_monitor(app: AppHandle, shared: Arc<Mutex<ShellState>>, run_id: u64, pid: u32) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(MONITOR_POLL_MS));
        let (same_run, wait_result) = {
            let mut g = shared.lock().unwrap();
            let same = g.run_id == run_id
                && matches!(g.status, ShellStatus::ReadyOwned { pid: p, .. } if p == pid);
            if !same {
                return;
            }
            let res = match g.child.as_mut() {
                Some(c) => c.try_wait(),
                None => return,
            };
            (same, res)
        };
        if !same_run {
            return;
        }
        match wait_result {
            Ok(Some(status)) => {
                let mut log_dir = String::new();
                let message = {
                    let g = shared.lock().unwrap();
                    if let Some(cfg) = g.config.as_ref() {
                        log_dir = cfg.log_dir.clone();
                    }
                    match child_exited_transition(&g.status, status.code()) {
                        Some(ShellStatus::Failed { message, .. }) => Some(message),
                        _ => None,
                    }
                };
                if let Some(message) = message {
                    fail_run(
                        &app,
                        &shared,
                        run_id,
                        ERR_SERVER_EXITED,
                        message,
                        &log_dir,
                        "PodChat 服务退出",
                    );
                }
                return;
            }
            Ok(None) => {}
            Err(_) => {}
        }
    });
}

fn build_main_window(
    app: &AppHandle,
    cfg: &ShellConfig,
    port: u16,
) -> tauri::Result<WebviewWindow> {
    let udf = PathBuf::from(&cfg.data_dir).join(".webview2");
    let _ = fs::create_dir_all(&udf);
    let url = tauri::Url::parse(&format!("http://127.0.0.1:{port}"))
        .expect("loopback url must parse");
    let app_nav = app.clone();
    let app_new = app.clone();
    let mut builder = WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::External(url))
        .title("PodChat")
        .inner_size(1280.0, 820.0)
        .min_inner_size(960.0, 640.0)
        .center()
        .resizable(true)
        .devtools(false)
        .data_directory(udf)
        .disable_drag_drop_handler()
        .on_navigation(move |url| match navigation_decision(url.as_str(), port) {
            NavDecision::Allow => true,
            NavDecision::OpenExternal(target) => {
                open_external(&app_nav, target);
                false
            }
            NavDecision::Deny => false,
        })
        .on_new_window(move |url, _features| {
            if let NavDecision::OpenExternal(target) = new_window_decision(url.as_str()) {
                open_external(&app_new, target);
            }
            tauri::webview::NewWindowResponse::<tauri::Wry>::Deny
        })
        // Allow downloads to the system default download location (WebView2's
        // default destination): both <a download> and target=_blank download.
        .on_download(|_webview, _event| true);
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon)?;
    }
    builder.build()
}

fn open_external(app: &AppHandle, target: String) {
    let app = app.clone();
    std::thread::spawn(move || {
        let _ = app.opener().open_url(target, None::<&str>);
    });
}

/// Second instance / tray left click / tray "显示 PodChat".
fn handle_wake(app: &AppHandle) {
    let shared = shared_of(app);
    let window = app.get_webview_window(WINDOW_LABEL);
    let decision = {
        let g = shared.lock().unwrap();
        wake_decision(&g.status, window.is_some())
    };
    match decision {
        WakeDecision::Ignore => {}
        WakeDecision::ShowWindow => {
            if let Some(window) = window {
                let visible = window.show().is_ok();
                let _ = window.unminimize();
                let focused = window.set_focus().is_ok();
                if visible {
                    sync_toggle_item_async(app, true);
                }
                if !(visible && focused) {
                    shared.lock().unwrap().wake_pending = true;
                }
            }
        }
        WakeDecision::RememberPending => {
            shared.lock().unwrap().wake_pending = true;
        }
    }
}

/// Tray right-click first item: hide when main window is visible and not
/// minimized, otherwise wake/show and focus it.
fn handle_toggle_window(app: &AppHandle) {
    if shared_of(app).lock().unwrap().status.is_exiting() {
        return;
    }
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
            let _ = window.hide();
            sync_toggle_item_async(app, false);
            return;
        }
    }
    handle_wake(app);
}

fn handle_menu(app: &AppHandle, id: &str) {
    match id {
        "show" => handle_toggle_window(app),
        "restart" => handle_restart(app),
        "open-data" => open_state_dir(app, true),
        "open-logs" => open_state_dir(app, false),
        "quit" => request_exit(app.clone()),
        _ => {}
    }
}

fn handle_restart(app: &AppHandle) {
    let shared = shared_of(app);
    let new_run_id = {
        let mut g = shared.lock().unwrap();
        if g.status.is_exiting() {
            return;
        }
        let Some(t) = retry_transition(&g.status) else {
            return;
        };
        g.run_id += 1;
        g.status = t.new_status;
        g.runtime = None;
        g.owned_runtime = None;
        g.wake_pending = false;
        g.run_id
    };
    // Destroy the only old main window first (destroy(), not close()); the
    // ExitRequested guard keeps the shell alive because status is Starting.
    destroy_main_window(app);
    refresh_tray(app, &ShellStatus::Starting);
    run_start_flow(app.clone(), shared, new_run_id);
}

fn destroy_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.destroy();
        for _ in 0..100 {
            if app.get_webview_window(WINDOW_LABEL).is_none() {
                break;
            }
            std::thread::sleep(Duration::from_millis(30));
        }
        sync_toggle_item_async(app, false);
    }
}

fn open_state_dir(app: &AppHandle, data: bool) {
    let shared = shared_of(app);
    let path = {
        let g = shared.lock().unwrap();
        match g.config.as_ref() {
            Some(cfg) if data => Some(cfg.data_dir.clone()),
            Some(cfg) => Some(cfg.log_dir.clone()),
            None => None,
        }
    };
    let path = path.unwrap_or_else(|| {
        let root = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|p| p.to_path_buf()))
            .unwrap_or_else(|| PathBuf::from("."));
        if data {
            root.join("data").to_string_lossy().to_string()
        } else {
            fallback_log_dir(&root)
        }
    });
    let p = PathBuf::from(&path);
    let _ = fs::create_dir_all(&p);
    let _ = app
        .opener()
        .open_path(p.to_string_lossy().to_string(), None::<&str>);
}

/// Tray "退出 PodChat": idempotent; runs in its own background thread.
fn request_exit(app: AppHandle) {
    let shared = shared_of(&app);
    let snapshot = {
        let mut g = shared.lock().unwrap();
        if g.status.is_exiting() {
            return;
        }
        let prev = g.status.clone();
        let plan = exit_plan(&prev);
        g.status = ShellStatus::Exiting;
        let child = g.child.take();
        let job = g.job.take();
        let owned_runtime = g.owned_runtime.clone();
        let cfg = g.config.clone();
        (prev, plan, child, job, owned_runtime, cfg)
    };
    let (prev, plan, mut child_opt, job_opt, owned_runtime, cfg) = snapshot;
    refresh_tray(&app, &ShellStatus::Exiting);
    let child_pid = child_opt.as_ref().map(|c| c.id());
    match plan {
        ExitPlan::None | ExitPlan::ExternalNone => {
            // External instance (or duplicate exit request): no shutdown, no
            // kill, no runtime deletion. Just leave.
        }
        ExitPlan::TerminateOwnedIfAny => {
            // Starting/Failed with an owned child: no readiness record exists
            // yet, so no graceful shutdown is attempted; only our own Job.
            terminate_owned(&mut child_opt, job_opt.as_ref(), 10_000);
            if let Some(cfg) = cfg.as_ref() {
                remove_runtime_if_ours(
                    cfg,
                    child_pid,
                    owned_runtime.as_ref().and_then(|r| r.instance_id.as_deref()),
                );
            }
        }
        ExitPlan::GracefulOwned => {
            let record = match &prev {
                ShellStatus::ReadyOwned {
                    pid, instance_id, ..
                } => Some((*pid, instance_id.as_str())),
                _ => None,
            };
            let mut graceful_wait_done = false;
            if let (Some(cfg), Some(record)) = (cfg.as_ref(), record) {
                let rt = read_runtime_file(&cfg.runtime_path());
                let is_ours = rt.as_ref().is_some_and(|r| {
                    r.pid == Some(record.0) && r.instance_id.as_deref() == Some(record.1)
                });
                if is_ours {
                    if let Some(rt) = rt {
                        if let (Some(port), Some(token)) =
                            (rt.port, rt.shutdown_token.as_deref())
                        {
                            if !token.is_empty() {
                                let res = request_shutdown(port, token);
                                if res.accepted {
                                    // Wait for our own child to exit (<=10s), then
                                    // terminate our Job only if it is still alive.
                                    let exited = wait_child_owned(
                                        &mut child_opt,
                                        SHUTDOWN_WAIT_MS,
                                    );
                                    graceful_wait_done = true;
                                    if !exited {
                                        if let Some(job) = job_opt.as_ref() {
                                            job.terminate(1);
                                        }
                                        wait_child_owned(&mut child_opt, 2_000);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if !graceful_wait_done {
                // Runtime was overwritten / not ours, or shutdown not accepted:
                // no waiting; terminate our own Job directly.
                terminate_owned(&mut child_opt, job_opt.as_ref(), 2_000);
            }
            // Only remove the runtime file if it still records our pid AND the
            // instanceId we observed during readiness.
            if let (Some(cfg), Some(record)) = (cfg.as_ref(), record) {
                remove_runtime_if_ours(cfg, Some(record.0), Some(record.1));
            }
        }
    }
    drop(child_opt);
    drop(job_opt);
    app.exit(0);
}

fn wait_child_owned(child: &mut Option<Child>, timeout_ms: u64) -> bool {
    let Some(child) = child.as_mut() else {
        return true;
    };
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => {}
            Err(_) => {}
        }
        if Instant::now() >= deadline {
            return false;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(
            Duration::from_millis(SHUTDOWN_POLL_MS)
                .min(remaining.max(Duration::from_millis(1))),
        );
    }
}

/// Terminate our own Job (never another process) and wait briefly for the
/// child handle to reap it.
fn terminate_owned(child: &mut Option<Child>, job: Option<&Job>, wait_ms: u64) {
    if let Some(job) = job {
        job.terminate(1);
    } else if let Some(c) = child.as_mut() {
        let _ = c.kill();
    }
    if let Some(c) = child.as_mut() {
        let deadline = Instant::now() + Duration::from_millis(wait_ms);
        loop {
            match c.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(_) => break,
            }
        }
    }
}

/// Remove `.runtime.json` only when it still records exactly the pid and
/// instanceId that belong to our own child.
fn remove_runtime_if_ours(cfg: &ShellConfig, pid: Option<u32>, instance_id: Option<&str>) {
    let (Some(pid), Some(instance_id)) = (pid, instance_id) else {
        return;
    };
    let path = cfg.runtime_path();
    if let Some(current) = read_runtime_file(&path) {
        if current.pid == Some(pid) && current.instance_id.as_deref() == Some(instance_id) {
            let _ = fs::remove_file(path);
        }
    }
}
