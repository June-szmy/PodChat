#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// PodChat Windows desktop shell (Tauri v2 thin shell).
//
// `--diagnose` is handled before Tauri starts: it never initializes Tauri,
// never opens a window and never touches the single-instance lock or tray.
// Everything else goes through the GUI shell.

mod contract;
mod diagnose;
mod gui;
mod instance;
mod job;
mod shutdown;
mod state;

use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(|a| a == "--diagnose").unwrap_or(false) {
        return ExitCode::from(diagnose::run(&args[1..]));
    }
    gui::run_gui();
    ExitCode::SUCCESS
}
