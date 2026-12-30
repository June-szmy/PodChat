//! Windows Job Object wrapper: only the node.exe spawned by this shell is
//! assigned to the Job. KILL_ON_JOB_CLOSE makes the OS take the child down if
//! the shell crashes or is killed; SILENT_BREAKAWAY_OK keeps node's detached
//! helpers (explorer/cmd/default browser) out of the Job so exiting the shell
//! never kills them.

use crate::contract::CREATE_NO_WINDOW;

#[cfg(windows)]
mod imp {
    use super::CREATE_NO_WINDOW;
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::path::Path;
    use std::process::{Child, Command, Stdio};
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
    };

    pub struct Job {
        handle: HANDLE,
    }

    // The raw HANDLE is only used through &self methods; the Job is stored
    // behind a Mutex together with the rest of the shell state.
    unsafe impl Send for Job {}

    impl Job {
        pub fn new() -> Result<Self, String> {
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if handle.is_null() {
                    return Err(format!("CreateJobObjectW 失败（{}）", GetLastError()));
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION =
                    std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags =
                    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    let err = GetLastError();
                    CloseHandle(handle);
                    return Err(format!("SetInformationJobObject 失败（{err}）"));
                }
                Ok(Self { handle })
            }
        }

        pub fn assign_child(&self, child: &Child) -> Result<(), String> {
            unsafe {
                let raw = child.as_raw_handle() as HANDLE;
                if AssignProcessToJobObject(self.handle, raw) == 0 {
                    return Err(format!(
                        "AssignProcessToJobObject 失败（{}）",
                        GetLastError()
                    ));
                }
            }
            Ok(())
        }

        /// Terminate every process in this Job (only ever our own node.exe).
        pub fn terminate(&self, exit_code: u32) {
            unsafe {
                let _ = TerminateJobObject(self.handle, exit_code);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    CloseHandle(self.handle);
                }
            }
        }
    }

    /// Job-selftest helper: spawn a hidden node sleeper and assign it.
    pub fn spawn_sleeper(job: &Job, node: &Path, cwd: &Path) -> Result<Child, String> {
        let mut cmd = Command::new(node);
        cmd.arg("-e")
            .arg("setTimeout(()=>{},60000)")
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("无法启动 node.exe：{e}"))?;
        if let Err(e) = job.assign_child(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e);
        }
        Ok(child)
    }
}

#[cfg(not(windows))]
mod imp {
    use std::path::Path;
    use std::process::Child;

    pub struct Job;
    impl Job {
        pub fn new() -> Result<Self, String> {
            Err("Job Object 仅支持 Windows".to_string())
        }
        pub fn assign_child(&self, _child: &Child) -> Result<(), String> {
            Err("Job Object 仅支持 Windows".to_string())
        }
        pub fn terminate(&self, _exit_code: u32) {}
    }
    pub fn spawn_sleeper(_job: &Job, _node: &Path, _cwd: &Path) -> Result<Child, String> {
        Err("Job Object 仅支持 Windows".to_string())
    }
}

pub use imp::{spawn_sleeper, Job};

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    fn test_node() -> PathBuf {
        if let Ok(p) = std::env::var("PODCHAT_TEST_NODE") {
            let p = PathBuf::from(p);
            if p.is_file() {
                return p;
            }
        }
        let path = std::env::var_os("PATH").unwrap_or_default();
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join("node.exe");
            if candidate.is_file() {
                return candidate;
            }
        }
        PathBuf::from("node.exe")
    }

    #[test]
    fn dropping_job_kills_the_child_process() {
        let node = test_node();
        let cwd = std::env::temp_dir();
        let job = Job::new().expect("job object");
        let mut child = spawn_sleeper(&job, &node, &cwd)
            .unwrap_or_else(|e| panic!("spawn node {}: {e}", node.display()));
        assert!(child.try_wait().unwrap().is_none(), "child should be running");
        drop(job);
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut exited = false;
        while Instant::now() < deadline {
            if child.try_wait().unwrap().is_some() {
                exited = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if !exited {
            let _ = child.kill();
            let _ = child.wait();
        }
        assert!(exited, "closing the Job handle must terminate node.exe");
    }

    #[test]
    fn job_terminate_kills_the_child_process_immediately() {
        let node = test_node();
        let cwd = std::env::temp_dir();
        let job = Job::new().expect("job object");
        let mut child = spawn_sleeper(&job, &node, &cwd)
            .unwrap_or_else(|e| panic!("spawn node {}: {e}", node.display()));
        assert!(child.try_wait().unwrap().is_none());
        job.terminate(1);
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut exited = false;
        while Instant::now() < deadline {
            if child.try_wait().unwrap().is_some() {
                exited = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        if !exited {
            let _ = child.kill();
            let _ = child.wait();
        }
        assert!(exited, "TerminateJobObject must terminate node.exe");
    }
}
