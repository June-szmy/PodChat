//! Shell state machine and exit-guard policy. Pure functions so the tricky
//! transitions (retry destroying the last window, exiting while a child dies,
//! external exit having no shutdown/kill) can be unit tested without Tauri.

use crate::contract::ERR_SERVER_EXITED;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShellStatus {
    Starting,
    ReadyOwned {
        port: u16,
        pid: u32,
        instance_id: String,
    },
    ReadyExternal {
        port: u16,
    },
    Failed {
        code: String,
        message: String,
    },
    Exiting,
}

impl ShellStatus {
    pub fn tooltip(&self) -> &'static str {
        match self {
            Self::Starting => "PodChat（启动中…）",
            Self::ReadyOwned { .. } => "PodChat",
            Self::ReadyExternal { .. } => "PodChat（外部运行）",
            Self::Failed { .. } => "PodChat（启动失败）",
            Self::Exiting => "PodChat（正在退出…）",
        }
    }

    /// Only Failed enables the tray's "restart service" item.
    pub fn restart_enabled(&self) -> bool {
        matches!(self, Self::Failed { .. })
    }

    pub fn is_exiting(&self) -> bool {
        matches!(self, Self::Exiting)
    }

    #[allow(dead_code)]
    pub fn ready_owned(&self) -> Option<(u16, u32, &str)> {
        match self {
            Self::ReadyOwned {
                port,
                pid,
                instance_id,
            } => Some((*port, *pid, instance_id.as_str())),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitGuardDecision {
    Prevent,
    Allow,
}

/// `RunEvent::ExitRequested` guard: only an explicit Exiting state may exit.
pub fn exit_requested_decision(status: &ShellStatus) -> ExitGuardDecision {
    if status.is_exiting() {
        ExitGuardDecision::Allow
    } else {
        ExitGuardDecision::Prevent
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseDecision {
    Allow,
    PreventAndHide,
}

/// Window close button: hide to tray, except while the shell is exiting.
pub fn close_requested_decision(status: &ShellStatus) -> CloseDecision {
    if status.is_exiting() {
        CloseDecision::Allow
    } else {
        CloseDecision::PreventAndHide
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeDecision {
    Ignore,
    ShowWindow,
    RememberPending,
}

/// Tray right-click first item label derived from main window visibility.
pub fn toggle_menu_label(window_visible: bool) -> &'static str {
    if window_visible {
        "隐藏 PodChat"
    } else {
        "显示 PodChat"
    }
}

/// Second-instance / tray-left-click wake behaviour.
pub fn wake_decision(status: &ShellStatus, window_exists: bool) -> WakeDecision {
    if status.is_exiting() {
        WakeDecision::Ignore
    } else if window_exists {
        WakeDecision::ShowWindow
    } else {
        WakeDecision::RememberPending
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetryTransition {
    pub new_status: ShellStatus,
    /// Retry always destroys an old main window if one is still around.
    pub destroy_old_window: bool,
}

/// Tray "restart service" is only accepted from Failed.
pub fn retry_transition(status: &ShellStatus) -> Option<RetryTransition> {
    match status {
        ShellStatus::Failed { .. } => Some(RetryTransition {
            new_status: ShellStatus::Starting,
            destroy_old_window: true,
        }),
        _ => None,
    }
}

/// A ReadyOwned child that exits on its own moves the shell to
/// Failed(SERVER_EXITED). The main window (if any) is kept for retry.
pub fn child_exited_transition(status: &ShellStatus, exit_code: Option<i32>) -> Option<ShellStatus> {
    match status {
        ShellStatus::ReadyOwned { .. } => {
            let detail = match exit_code {
                Some(code) => format!("服务意外退出（exit code {code}）"),
                None => "服务意外退出".to_string(),
            };
            Some(ShellStatus::Failed {
                code: ERR_SERVER_EXITED.to_string(),
                message: detail,
            })
        }
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitPlan {
    /// Already exiting: second request is a no-op.
    None,
    /// Owned ready instance: read runtime, verify identity, POST shutdown,
    /// wait up to 10s, then terminate own Job if needed, clean own runtime.
    GracefulOwned,
    /// Owned child exists (still starting or left over): no shutdown request,
    /// terminate own Job if it is still alive. Never touches another pid.
    TerminateOwnedIfAny,
    /// External instance: no shutdown, no kill, no runtime deletion.
    ExternalNone,
}

/// Decide the exit path from the status observed before switching to Exiting.
pub fn exit_plan(status: &ShellStatus) -> ExitPlan {
    match status {
        ShellStatus::Exiting => ExitPlan::None,
        ShellStatus::ReadyOwned { .. } => ExitPlan::GracefulOwned,
        ShellStatus::ReadyExternal { .. } => ExitPlan::ExternalNone,
        ShellStatus::Starting | ShellStatus::Failed { .. } => ExitPlan::TerminateOwnedIfAny,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::ERR_SERVER_EXITED;

    fn owned() -> ShellStatus {
        ShellStatus::ReadyOwned {
            port: 2333,
            pid: 4242,
            instance_id: "inst".to_string(),
        }
    }

    #[test]
    fn state_machine_ready_owned_child_exit_failed_retry_starting() {
        let failed = child_exited_transition(&owned(), Some(3)).expect("transition");
        match &failed {
            ShellStatus::Failed { code, message } => {
                assert_eq!(code, ERR_SERVER_EXITED);
                assert!(message.contains("3"));
            }
            _ => panic!("expected Failed"),
        }
        let retry = retry_transition(&failed).expect("retry allowed from Failed");
        assert_eq!(retry.new_status, ShellStatus::Starting);
        assert!(retry.destroy_old_window);

        // Retry is rejected in every non-Failed state.
        assert!(retry_transition(&ShellStatus::Starting).is_none());
        assert!(retry_transition(&owned()).is_none());
        assert!(retry_transition(&ShellStatus::ReadyExternal { port: 1 }).is_none());
        assert!(retry_transition(&ShellStatus::Exiting).is_none());
    }

    #[test]
    fn state_machine_exiting_is_idempotent_and_external_is_noop() {
        assert_eq!(exit_plan(&ShellStatus::Exiting), ExitPlan::None);
        assert_eq!(
            exit_plan(&ShellStatus::ReadyExternal { port: 2333 }),
            ExitPlan::ExternalNone
        );
        assert_eq!(exit_plan(&owned()), ExitPlan::GracefulOwned);
        assert_eq!(exit_plan(&ShellStatus::Starting), ExitPlan::TerminateOwnedIfAny);
        assert_eq!(exit_plan(&ShellStatus::Failed { code: "X".into(), message: "y".into() }), ExitPlan::TerminateOwnedIfAny);
    }

    #[test]
    fn exit_guard_prevents_unless_exiting_and_retry_destroy_never_exits() {
        for status in [
            ShellStatus::Starting,
            ShellStatus::ReadyExternal { port: 2333 },
            owned(),
            ShellStatus::Failed { code: "X".into(), message: "y".into() },
        ] {
            assert_eq!(exit_requested_decision(&status), ExitGuardDecision::Prevent);
            assert_eq!(close_requested_decision(&status), CloseDecision::PreventAndHide);
        }
        assert_eq!(exit_requested_decision(&ShellStatus::Exiting), ExitGuardDecision::Allow);
        assert_eq!(close_requested_decision(&ShellStatus::Exiting), CloseDecision::Allow);

        // Simulate: ReadyOwned -> Failed -> retry Starting -> destroy the only
        // old window (triggers ExitRequested) -> guard must prevent exit.
        let failed = child_exited_transition(&owned(), None).unwrap();
        let retry = retry_transition(&failed).unwrap();
        let during_retry = retry.new_status.clone();
        assert!(!during_retry.is_exiting());
        assert_eq!(
            exit_requested_decision(&during_retry),
            ExitGuardDecision::Prevent
        );
        // After the guard prevented the exit, the retry proceeds to a new window.
        let ready_again = ShellStatus::ReadyOwned {
            port: 2334,
            pid: 5151,
            instance_id: "inst2".into(),
        };
        assert_eq!(exit_requested_decision(&ready_again), ExitGuardDecision::Prevent);
        // Only tray quit sets Exiting, then app.exit(0) is allowed through.
        assert_eq!(exit_requested_decision(&ShellStatus::Exiting), ExitGuardDecision::Allow);
    }

    #[test]
    fn tray_tooltips_and_restart_enabled_match_design() {
        assert_eq!(ShellStatus::Starting.tooltip(), "PodChat（启动中…）");
        assert_eq!(owned().tooltip(), "PodChat");
        assert_eq!(ShellStatus::ReadyExternal { port: 1 }.tooltip(), "PodChat（外部运行）");
        let failed = ShellStatus::Failed { code: "X".into(), message: "y".into() };
        assert_eq!(failed.tooltip(), "PodChat（启动失败）");
        assert!(failed.restart_enabled());
        assert!(!ShellStatus::Starting.restart_enabled());
        assert!(!owned().restart_enabled());
        assert!(!ShellStatus::ReadyExternal { port: 1 }.restart_enabled());
        assert!(!ShellStatus::Exiting.restart_enabled());
    }

    #[test]
    fn wake_decision_and_exiting_ignored() {
        assert_eq!(wake_decision(&ShellStatus::Exiting, true), WakeDecision::Ignore);
        assert_eq!(wake_decision(&ShellStatus::Exiting, false), WakeDecision::Ignore);
        assert_eq!(wake_decision(&ShellStatus::Starting, true), WakeDecision::ShowWindow);
        assert_eq!(wake_decision(&ShellStatus::Starting, false), WakeDecision::RememberPending);
        assert_eq!(wake_decision(&owned(), false), WakeDecision::RememberPending);
        assert_eq!(wake_decision(&ShellStatus::Failed { code: "X".into(), message: "y".into() }, false), WakeDecision::RememberPending);
    }

    #[test]
    fn toggle_menu_label_reflects_window_visibility() {
        assert_eq!(toggle_menu_label(true), "隐藏 PodChat");
        assert_eq!(toggle_menu_label(false), "显示 PodChat");
    }
}
