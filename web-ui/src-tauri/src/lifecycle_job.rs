//! Create the lifecycle Job before spawning the sidecar. The backend waits for
//! verified membership before it can start its Low descendant, closing the
//! spawn/assign race without changing the sidecar's stdout/stderr transport.
use std::{mem::size_of, sync::OnceLock, time::{SystemTime, UNIX_EPOCH}};
use windows::{core::PCWSTR, Win32::{
    Foundation::{CloseHandle, HANDLE},
    System::{
        JobObjects::{AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject,
            JobObjectExtendedLimitInformation, JOBOBJECT_BASIC_LIMIT_INFORMATION,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE},
        Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
    },
}};

struct LifecycleJob { handle: usize, name: String }
static JOB: OnceLock<Result<LifecycleJob, String>> = OnceLock::new();

fn get() -> Result<&'static LifecycleJob, String> {
    JOB.get_or_init(|| unsafe {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|err| err.to_string())?.as_nanos();
        let name = format!("Local\\RikkaHub-Lifecycle-{}-{nonce}", std::process::id());
        let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
        let job = CreateJobObjectW(None, PCWSTR(wide.as_ptr()))
            .map_err(|err| format!("Create lifecycle Job failed: {err}"))?;
        let info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
            BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION {
                LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                ..Default::default()
            },
            ..Default::default()
        };
        if let Err(err) = SetInformationJobObject(job, JobObjectExtendedLimitInformation,
            &info as *const _ as *const _, size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) {
            let _ = CloseHandle(job);
            return Err(format!("Configure lifecycle Job failed: {err}"));
        }
        // The shell deliberately retains the sole lifetime handle until exit.
        Ok(LifecycleJob { handle: job.0 as usize, name })
    }).as_ref().map_err(Clone::clone)
}

pub fn name() -> Result<String, String> { Ok(get()?.name.clone()) }

pub fn bind(pid: u32) -> Result<(), String> {
    let job = get()?;
    unsafe {
        let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid)
            .map_err(|err| format!("Open sidecar for lifecycle Job failed: {err}"))?;
        let result = AssignProcessToJobObject(HANDLE(job.handle as *mut _), process);
        let _ = CloseHandle(process);
        result.map_err(|err| format!("Assign sidecar to lifecycle Job failed: {err}"))
    }
}
