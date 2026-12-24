#![cfg(windows)]

use std::env;
use std::ffi::OsStr;
use std::io::{self, BufRead, Write};
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;

type HANDLE = *mut core::ffi::c_void;
type LPVOID = *mut core::ffi::c_void;
type LPCWSTR = *const u16;
type LPWSTR = *mut u16;
type BOOL = i32;
type DWORD = u32;
type HRESULT = i32;
type PSID = *mut core::ffi::c_void;
type PACL = *mut core::ffi::c_void;

const INVALID_HANDLE_VALUE: HANDLE = (-1isize) as HANDLE;
const FALSE: BOOL = 0;
const TRUE: BOOL = 1;

const STD_OUTPUT_HANDLE: DWORD = (-11i32) as DWORD;
const STD_ERROR_HANDLE: DWORD = (-12i32) as DWORD;

const CREATE_SUSPENDED: DWORD = 0x0000_0004;
const CREATE_UNICODE_ENVIRONMENT: DWORD = 0x0000_0400;
const CREATE_NO_WINDOW: DWORD = 0x0800_0000;
const EXTENDED_STARTUPINFO_PRESENT: DWORD = 0x0008_0000;
const STARTF_USESTDHANDLES: DWORD = 0x0000_0100;

const HANDLE_FLAG_INHERIT: DWORD = 0x0000_0001;

const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
const JOB_OBJECT_LIMIT_ACTIVE_PROCESS: DWORD = 0x0000_0008;
const JOB_OBJECT_LIMIT_JOB_MEMORY: DWORD = 0x0000_0200;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: DWORD = 0x0000_2000;

const WAIT_OBJECT_0: DWORD = 0x0000_0000;
const WAIT_ABANDONED: DWORD = 0x0000_0080;
const WAIT_TIMEOUT: DWORD = 0x0000_0102;
const INFINITE: DWORD = 0xFFFF_FFFF;

const PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES: usize = 0x0002_0009;
const HRESULT_ALREADY_EXISTS: HRESULT = -2147024713; // 0x800700B7

const SE_FILE_OBJECT: u32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 0x0000_0004;
const GRANT_ACCESS: u32 = 1;
const SUB_CONTAINERS_AND_OBJECTS_INHERIT: u32 = 0x3;
const TRUSTEE_IS_SID: u32 = 0;
const TRUSTEE_IS_UNKNOWN: u32 = 0;
const GENERIC_READ_EXEC: u32 = 0x8000_0000 | 0x2000_0000;
const GENERIC_ALL_RWX: u32 = 0x1000_0000;

#[repr(C)]
struct SECURITY_ATTRIBUTES {
    n_length: DWORD,
    lp_security_descriptor: LPVOID,
    b_inherit_handle: BOOL,
}

#[repr(C)]
struct STARTUPINFOW {
    cb: DWORD,
    lp_reserved: LPWSTR,
    lp_desktop: LPWSTR,
    lp_title: LPWSTR,
    dw_x: DWORD,
    dw_y: DWORD,
    dw_x_size: DWORD,
    dw_y_size: DWORD,
    dw_x_count_chars: DWORD,
    dw_y_count_chars: DWORD,
    dw_fill_attribute: DWORD,
    dw_flags: DWORD,
    w_show_window: u16,
    cb_reserved2: u16,
    lp_reserved2: *mut u8,
    h_std_input: HANDLE,
    h_std_output: HANDLE,
    h_std_error: HANDLE,
}

#[repr(C)]
struct STARTUPINFOEXW {
    startup_info: STARTUPINFOW,
    lp_attribute_list: LPVOID,
}

#[repr(C)]
struct PROCESS_INFORMATION {
    h_process: HANDLE,
    h_thread: HANDLE,
    dw_process_id: DWORD,
    dw_thread_id: DWORD,
}

#[repr(C)]
struct IO_COUNTERS {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: DWORD,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: DWORD,
    affinity: usize,
    priority_class: DWORD,
    scheduling_class: DWORD,
}

#[repr(C)]
struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    basic_limit_information: JOBOBJECT_BASIC_LIMIT_INFORMATION,
    io_info: IO_COUNTERS,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[repr(C)]
struct SECURITY_CAPABILITIES {
    app_container_sid: PSID,
    capabilities: LPVOID,
    capability_count: DWORD,
    reserved: DWORD,
}

#[repr(C)]
struct TRUSTEE_W {
    p_multiple_trustee: *mut TRUSTEE_W,
    multiple_trustee_operation: u32,
    trustee_form: u32,
    trustee_type: u32,
    ptstr_name: PSID,
}

#[repr(C)]
struct EXPLICIT_ACCESS_W {
    grf_access_permissions: DWORD,
    grf_access_mode: u32,
    grf_inheritance: DWORD,
    trustee: TRUSTEE_W,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetLastError() -> DWORD;
    fn CloseHandle(h: HANDLE) -> BOOL;
    fn LocalFree(h: LPVOID) -> LPVOID;
    fn GetStdHandle(n_std_handle: DWORD) -> HANDLE;
    fn SetHandleInformation(h: HANDLE, mask: DWORD, flags: DWORD) -> BOOL;
    fn CreateFileW(
        name: LPCWSTR,
        access: DWORD,
        share: DWORD,
        sa: *const SECURITY_ATTRIBUTES,
        disp: DWORD,
        flags: DWORD,
        template: HANDLE,
    ) -> HANDLE;
    fn CreateMutexW(sa: *const SECURITY_ATTRIBUTES, initial_owner: BOOL, name: LPCWSTR) -> HANDLE;
    fn ReleaseMutex(mutex: HANDLE) -> BOOL;
    fn CreateJobObjectW(sa: *const SECURITY_ATTRIBUTES, name: LPCWSTR) -> HANDLE;
    fn SetInformationJobObject(job: HANDLE, class: i32, info: LPVOID, len: DWORD) -> BOOL;
    fn AssignProcessToJobObject(job: HANDLE, process: HANDLE) -> BOOL;
    fn TerminateJobObject(job: HANDLE, exit_code: u32) -> BOOL;
    fn TerminateProcess(process: HANDLE, exit_code: u32) -> BOOL;
    fn ResumeThread(thread: HANDLE) -> DWORD;
    fn WaitForSingleObject(handle: HANDLE, ms: DWORD) -> DWORD;
    fn GetExitCodeProcess(process: HANDLE, code: *mut DWORD) -> BOOL;
    fn InitializeProcThreadAttributeList(
        list: LPVOID,
        count: DWORD,
        flags: DWORD,
        size: *mut usize,
    ) -> BOOL;
    fn UpdateProcThreadAttribute(
        list: LPVOID,
        flags: DWORD,
        attr: usize,
        val: LPVOID,
        size: usize,
        prev: LPVOID,
        ret_size: *mut usize,
    ) -> BOOL;
    fn DeleteProcThreadAttributeList(list: LPVOID);
    fn CreateProcessW(
        app: LPCWSTR,
        cmd: LPWSTR,
        proc_attr: *const SECURITY_ATTRIBUTES,
        thread_attr: *const SECURITY_ATTRIBUTES,
        inherit: BOOL,
        flags: DWORD,
        env: LPVOID,
        cwd: LPCWSTR,
        si: *const STARTUPINFOW,
        pi: *mut PROCESS_INFORMATION,
    ) -> BOOL;
}

#[link(name = "userenv")]
extern "system" {
    fn CreateAppContainerProfile(
        name: LPCWSTR,
        display_name: LPCWSTR,
        description: LPCWSTR,
        capabilities: LPVOID,
        capability_count: DWORD,
        sid: *mut PSID,
    ) -> HRESULT;
    fn DeriveAppContainerSidFromAppContainerName(name: LPCWSTR, sid: *mut PSID) -> HRESULT;
}

#[link(name = "advapi32")]
extern "system" {
    fn FreeSid(sid: PSID) -> LPVOID;
    fn GetNamedSecurityInfoW(
        name: LPCWSTR,
        obj_type: u32,
        sec_info: u32,
        owner: *mut PSID,
        group: *mut PSID,
        dacl: *mut PACL,
        sacl: *mut PACL,
        sd: *mut LPVOID,
    ) -> DWORD;
    fn SetEntriesInAclW(
        count: u32,
        entries: *const EXPLICIT_ACCESS_W,
        old_acl: PACL,
        new_acl: *mut PACL,
    ) -> DWORD;
    fn SetNamedSecurityInfoW(
        name: LPWSTR,
        obj_type: u32,
        sec_info: u32,
        owner: PSID,
        group: PSID,
        dacl: PACL,
        sacl: PACL,
    ) -> DWORD;
}

fn wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

fn quote_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
        return arg.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            out.push_str(&"\\".repeat(backslashes * 2 + 1));
            out.push('"');
            backslashes = 0;
        } else {
            out.push_str(&"\\".repeat(backslashes));
            out.push(ch);
            backslashes = 0;
        }
    }
    out.push_str(&"\\".repeat(backslashes * 2));
    out.push('"');
    out
}

fn build_env_block(pairs: &[(String, String)]) -> Vec<u16> {
    let mut block: Vec<u16> = Vec::new();
    for (k, v) in pairs {
        let entry = format!("{k}={v}");
        block.extend(OsStr::new(&entry).encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

/// Simultaneous CreateAppContainerProfile calls destroy the profile, even one that exists, and every launch fails until
/// it is back. One caller at a time per logon session. The lock proves nothing about isolation, so a lock that cannot be
/// taken is no reason to refuse: the call itself or the launch then fails.
struct ProfileLock {
    mutex: HANDLE,
    held: bool,
}

impl ProfileLock {
    fn acquire() -> Self {
        let name = wide("Local\\ADEPT.Science.Sandbox.Profile");
        let mutex = unsafe { CreateMutexW(null(), FALSE, name.as_ptr()) };
        let held = !mutex.is_null()
            && matches!(unsafe { WaitForSingleObject(mutex, 5_000) }, WAIT_OBJECT_0 | WAIT_ABANDONED);
        ProfileLock { mutex, held }
    }
}

impl Drop for ProfileLock {
    fn drop(&mut self) {
        unsafe {
            if self.held {
                ReleaseMutex(self.mutex);
            }
            if !self.mutex.is_null() {
                CloseHandle(self.mutex);
            }
        }
    }
}

fn ensure_appcontainer_sid(profile_name: &str) -> Result<PSID, String> {
    let name_w = wide(profile_name);
    let disp_w = wide("ADEPT Science Sandbox");
    let desc_w = wide("Least-privilege sandbox for ADEPT Science scripts");
    let mut sid: PSID = null_mut();
    let _lock = ProfileLock::acquire();
    let hr = unsafe {
        CreateAppContainerProfile(
            name_w.as_ptr(),
            disp_w.as_ptr(),
            desc_w.as_ptr(),
            null_mut(),
            0,
            &mut sid,
        )
    };
    if hr == 0 && !sid.is_null() {
        return Ok(sid);
    }
    if hr == HRESULT_ALREADY_EXISTS {
        let hr2 = unsafe { DeriveAppContainerSidFromAppContainerName(name_w.as_ptr(), &mut sid) };
        if hr2 == 0 && !sid.is_null() {
            return Ok(sid);
        }
        return Err(format!("DeriveAppContainerSid failed: 0x{:08x}", hr2 as u32));
    }
    Err(format!("CreateAppContainerProfile failed: 0x{:08x}", hr as u32))
}

fn grant_dir_acl(path_str: &str, sid: PSID, writable: bool) -> Result<(), String> {
    let mut path_w = wide(path_str);
    let mut old_dacl: PACL = null_mut();
    let mut sd: LPVOID = null_mut();
    let err = unsafe {
        GetNamedSecurityInfoW(
            path_w.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut old_dacl,
            null_mut(),
            &mut sd,
        )
    };
    if err != 0 {
        return Err(format!("GetNamedSecurityInfoW({path_str}) failed: {err}"));
    }
    let ea = EXPLICIT_ACCESS_W {
        grf_access_permissions: if writable { GENERIC_ALL_RWX } else { GENERIC_READ_EXEC },
        grf_access_mode: GRANT_ACCESS,
        grf_inheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        trustee: TRUSTEE_W {
            p_multiple_trustee: null_mut(),
            multiple_trustee_operation: 0,
            trustee_form: TRUSTEE_IS_SID,
            trustee_type: TRUSTEE_IS_UNKNOWN,
            ptstr_name: sid,
        },
    };
    let mut new_dacl: PACL = null_mut();
    let err2 = unsafe { SetEntriesInAclW(1, &ea, old_dacl, &mut new_dacl) };
    if err2 != 0 {
        unsafe { LocalFree(sd) };
        return Err(format!("SetEntriesInAclW({path_str}) failed: {err2}"));
    }
    let err3 = unsafe {
        SetNamedSecurityInfoW(
            path_w.as_mut_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            new_dacl,
            null_mut(),
        )
    };
    unsafe {
        LocalFree(new_dacl as LPVOID);
        LocalFree(sd);
    }
    if err3 != 0 {
        return Err(format!("SetNamedSecurityInfoW({path_str}) failed: {err3}"));
    }
    Ok(())
}

struct Config {
    probe: bool,
    no_stdin_cancel: bool,
    cwd: String,
    timeout_ms: u32,
    max_memory_mib: usize,
    max_processes: u32,
    use_appcontainer: bool,
    profile_name: String,
    ro_dirs: Vec<String>,
    rw_dirs: Vec<String>,
    env_pairs: Vec<(String, String)>,
    cmd: Vec<String>,
}

fn parse_args() -> Result<Config, String> {
    let args: Vec<String> = env::args().skip(1).collect();
    let mut cfg = Config {
        probe: false,
        no_stdin_cancel: false,
        cwd: String::new(),
        timeout_ms: 60_000,
        max_memory_mib: 1024,
        max_processes: 64,
        use_appcontainer: false,
        profile_name: "ADEPT.Science.Sandbox.v1".to_string(),
        ro_dirs: Vec::new(),
        rw_dirs: Vec::new(),
        env_pairs: Vec::new(),
        cmd: Vec::new(),
    };
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--probe" => {
                cfg.probe = true;
                i += 1;
            }
            "--no-stdin-cancel" => {
                cfg.no_stdin_cancel = true;
                i += 1;
            }
            "--cwd" => {
                i += 1;
                cfg.cwd = args.get(i).ok_or("missing --cwd")?.clone();
                i += 1;
            }
            "--timeout-ms" => {
                i += 1;
                cfg.timeout_ms = args
                    .get(i)
                    .ok_or("missing --timeout-ms")?
                    .parse()
                    .map_err(|_| "invalid --timeout-ms")?;
                i += 1;
            }
            "--max-memory-mib" => {
                i += 1;
                cfg.max_memory_mib = args
                    .get(i)
                    .ok_or("missing --max-memory-mib")?
                    .parse()
                    .map_err(|_| "invalid --max-memory-mib")?;
                i += 1;
            }
            "--max-processes" => {
                i += 1;
                cfg.max_processes = args
                    .get(i)
                    .ok_or("missing --max-processes")?
                    .parse()
                    .map_err(|_| "invalid --max-processes")?;
                i += 1;
            }
            "--appcontainer" => {
                cfg.use_appcontainer = true;
                i += 1;
            }
            "--profile" => {
                i += 1;
                cfg.profile_name = args.get(i).ok_or("missing --profile")?.clone();
                i += 1;
            }
            "--ro" => {
                i += 1;
                cfg.ro_dirs.push(args.get(i).ok_or("missing --ro")?.clone());
                i += 1;
            }
            "--rw" => {
                i += 1;
                cfg.rw_dirs.push(args.get(i).ok_or("missing --rw")?.clone());
                i += 1;
            }
            "--env" => {
                i += 1;
                let kv = args.get(i).ok_or("missing --env")?;
                let (k, v) = kv.split_once('=').ok_or("invalid --env KEY=VAL")?;
                cfg.env_pairs.push((k.to_string(), v.to_string()));
                i += 1;
            }
            "--" => {
                cfg.cmd = args[i + 1..].to_vec();
                break;
            }
            other => return Err(format!("unknown flag: {other}")),
        }
    }
    Ok(cfg)
}

fn run_probe(profile_name: &str) -> i32 {
    let job = unsafe { CreateJobObjectW(null(), null()) };
    let job_ok = !job.is_null();
    if job_ok {
        unsafe { CloseHandle(job) };
    }
    let ac = ensure_appcontainer_sid(profile_name);
    let (ac_ok, ac_err) = match ac {
        Ok(sid) => {
            unsafe { FreeSid(sid) };
            (true, String::new())
        }
        Err(e) => (false, e),
    };
    let escaped = ac_err.replace('\\', "\\\\").replace('"', "\\\"");
    println!(
        "{{\"jobObject\":{job_ok},\"appContainer\":{ac_ok},\"appContainerError\":\"{escaped}\"}}"
    );
    if job_ok { 0 } else { 1 }
}

fn main() {
    let cfg = match parse_args() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("adept-win-sandbox: {e}");
            std::process::exit(2);
        }
    };
    if cfg.probe {
        std::process::exit(run_probe(&cfg.profile_name));
    }
    if cfg.cmd.is_empty() {
        eprintln!("adept-win-sandbox: missing command after --");
        std::process::exit(2);
    }

    // Create Job Object with KILL_ON_JOB_CLOSE + memory + active process limits.
    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        eprintln!("adept-win-sandbox: CreateJobObjectW failed: {}", unsafe { GetLastError() });
        std::process::exit(3);
    }

    let mut limit_info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    limit_info.basic_limit_information.limit_flags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
    limit_info.basic_limit_information.active_process_limit = cfg.max_processes;
    limit_info.job_memory_limit = cfg.max_memory_mib.saturating_mul(1024 * 1024);

    let set_ok = unsafe {
        SetInformationJobObject(
            job,
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
            (&mut limit_info as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION) as LPVOID,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as DWORD,
        )
    };
    if set_ok == FALSE {
        // Fallback without memory cap if an outer job imposes stricter nested rules.
        limit_info.basic_limit_information.limit_flags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        limit_info.job_memory_limit = 0;
        let _ = unsafe {
            SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                (&mut limit_info as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION) as LPVOID,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as DWORD,
            )
        };
    }

    // Optional AppContainer security capabilities.
    let mut ac_sid: PSID = null_mut();
    let mut attr_buf: Vec<u8> = Vec::new();
    let mut sec_caps: SECURITY_CAPABILITIES = unsafe { zeroed() };
    let mut use_ext = false;

    if cfg.use_appcontainer {
        match ensure_appcontainer_sid(&cfg.profile_name) {
            Ok(sid) => {
                ac_sid = sid;
                for dir in &cfg.ro_dirs {
                    let _ = grant_dir_acl(dir, ac_sid, false);
                }
                for dir in &cfg.rw_dirs {
                    let _ = grant_dir_acl(dir, ac_sid, true);
                }
                let mut attr_size: usize = 0;
                unsafe {
                    InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut attr_size);
                }
                attr_buf.resize(attr_size, 0);
                let init_ok = unsafe {
                    InitializeProcThreadAttributeList(
                        attr_buf.as_mut_ptr() as LPVOID,
                        1,
                        0,
                        &mut attr_size,
                    )
                };
                if init_ok != FALSE {
                    sec_caps.app_container_sid = ac_sid;
                    sec_caps.capabilities = null_mut();
                    sec_caps.capability_count = 0;
                    sec_caps.reserved = 0;
                    let upd_ok = unsafe {
                        UpdateProcThreadAttribute(
                            attr_buf.as_mut_ptr() as LPVOID,
                            0,
                            PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                            (&mut sec_caps as *mut SECURITY_CAPABILITIES) as LPVOID,
                            size_of::<SECURITY_CAPABILITIES>(),
                            null_mut(),
                            null_mut(),
                        )
                    };
                    if upd_ok != FALSE {
                        use_ext = true;
                    }
                }
            }
            Err(e) => {
                eprintln!("adept-win-sandbox: appcontainer unavailable: {e}");
                unsafe { CloseHandle(job) };
                std::process::exit(4);
            }
        }
    }

    if cfg.use_appcontainer && !use_ext {
        let error = unsafe { GetLastError() };
        unsafe { CloseHandle(job) };
        eprintln!("adept-win-sandbox: AppContainer attribute setup failed: {error}");
        std::process::exit(4);
    }

    // Prepare NUL stdin for the child so parent stdin can serve as cancel control channel.
    let nul_w = wide("NUL");
    let nul_sa = SECURITY_ATTRIBUTES {
        n_length: size_of::<SECURITY_ATTRIBUTES>() as DWORD,
        lp_security_descriptor: null_mut(),
        b_inherit_handle: TRUE,
    };
    let h_nul = unsafe { CreateFileW(nul_w.as_ptr(), 0x8000_0000, 3, &nul_sa, 3, 0, null_mut()) };
    let h_out = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    let h_err = unsafe { GetStdHandle(STD_ERROR_HANDLE) };
    unsafe {
        if h_out != INVALID_HANDLE_VALUE && !h_out.is_null() {
            SetHandleInformation(h_out, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        }
        if h_err != INVALID_HANDLE_VALUE && !h_err.is_null() {
            SetHandleInformation(h_err, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        }
    }

    let cmdline = cfg.cmd.iter().map(|a| quote_arg(a)).collect::<Vec<_>>().join(" ");
    let mut cmd_w = wide(&cmdline);
    let cwd_w = if cfg.cwd.is_empty() { None } else { Some(wide(&cfg.cwd)) };
    let mut env_w = build_env_block(&cfg.env_pairs);

    let mut si_ex: STARTUPINFOEXW = unsafe { zeroed() };
    si_ex.startup_info.cb = if use_ext {
        size_of::<STARTUPINFOEXW>() as DWORD
    } else {
        size_of::<STARTUPINFOW>() as DWORD
    };
    si_ex.startup_info.dw_flags = STARTF_USESTDHANDLES;
    si_ex.startup_info.h_std_input = if h_nul != INVALID_HANDLE_VALUE { h_nul } else { null_mut() };
    si_ex.startup_info.h_std_output = h_out;
    si_ex.startup_info.h_std_error = h_err;
    if use_ext {
        si_ex.lp_attribute_list = attr_buf.as_mut_ptr() as LPVOID;
    }

    let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };
    let mut flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
    if use_ext {
        flags |= EXTENDED_STARTUPINFO_PRESENT;
    }

    let created = unsafe {
        CreateProcessW(
            null(),
            cmd_w.as_mut_ptr(),
            null(),
            null(),
            TRUE,
            flags,
            env_w.as_mut_ptr() as LPVOID,
            cwd_w.as_ref().map(|v| v.as_ptr()).unwrap_or(null()),
            &si_ex.startup_info,
            &mut pi,
        )
    };
    let create_error = if created == FALSE { unsafe { GetLastError() } } else { 0 };
    if h_nul != INVALID_HANDLE_VALUE && !h_nul.is_null() {
        unsafe { CloseHandle(h_nul) };
    }
    if use_ext {
        unsafe { DeleteProcThreadAttributeList(attr_buf.as_mut_ptr() as LPVOID) };
    }
    if !ac_sid.is_null() {
        unsafe { FreeSid(ac_sid) };
    }
    if created == FALSE {
        let code = create_error;
        unsafe { CloseHandle(job) };
        eprintln!("adept-win-sandbox: CreateProcessW failed: {code}");
        std::process::exit(5);
    }

    let assigned = unsafe { AssignProcessToJobObject(job, pi.h_process) };
    if assigned == FALSE {
        let code = unsafe { GetLastError() };
        unsafe {
            TerminateProcess(pi.h_process, 1);
            CloseHandle(pi.h_thread);
            CloseHandle(pi.h_process);
            CloseHandle(job);
        }
        eprintln!("adept-win-sandbox: AssignProcessToJobObject failed: {code}");
        std::process::exit(6);
    }

    unsafe { ResumeThread(pi.h_thread) };
    unsafe { CloseHandle(pi.h_thread) };

    // Watch stdin for explicit cancel or parent disconnect.
    let cancelled = Arc::new(AtomicBool::new(false));
    if !cfg.no_stdin_cancel {
        let cancelled_bg = cancelled.clone();
        let job_addr = job as usize;
        thread::spawn(move || {
            let stdin = io::stdin();
            for line in stdin.lock().lines() {
                if let Ok(text) = line {
                    if text.trim() == "cancel" {
                        cancelled_bg.store(true, Ordering::SeqCst);
                        unsafe { TerminateJobObject(job_addr as HANDLE, 137) };
                        return;
                    }
                } else {
                    break;
                }
            }
            // EOF on control stdin -> parent died or closed pipe: kill entire job tree.
            cancelled_bg.store(true, Ordering::SeqCst);
            unsafe { TerminateJobObject(job_addr as HANDLE, 137) };
        });
    }

    let wait_ms = if cfg.timeout_ms == 0 { INFINITE } else { cfg.timeout_ms };
    let wait_res = unsafe { WaitForSingleObject(pi.h_process, wait_ms) };
    let mut exit_code: DWORD = 1;
    if wait_res == WAIT_TIMEOUT {
        unsafe { TerminateJobObject(job, 124) };
        unsafe { WaitForSingleObject(pi.h_process, 5_000) };
        exit_code = 124;
    } else if wait_res == WAIT_OBJECT_0 {
        unsafe { GetExitCodeProcess(pi.h_process, &mut exit_code) };
        // Ensure any lingering background grandchildren in the job are terminated cleanly.
        unsafe { TerminateJobObject(job, exit_code) };
    } else {
        unsafe { TerminateJobObject(job, 1) };
        exit_code = 1;
    }

    let _ = io::stdout().flush();
    let _ = io::stderr().flush();
    unsafe {
        CloseHandle(pi.h_process);
        CloseHandle(job);
    }
    if cancelled.load(Ordering::SeqCst) {
        std::process::exit(137);
    }
    std::process::exit(exit_code as i32);
}
