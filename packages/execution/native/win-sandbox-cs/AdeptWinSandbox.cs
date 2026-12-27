using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class AdeptWinSandbox
{
    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
    private const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const uint WAIT_OBJECT_0 = 0x00000000;
    private const uint WAIT_TIMEOUT = 0x00000102;
    private const uint INFINITE = 0xFFFFFFFF;
    private const int PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
    private const int HRESULT_ALREADY_EXISTS = unchecked((int)0x800700B7);
    private const int SE_FILE_OBJECT = 1;
    private const uint DACL_SECURITY_INFORMATION = 0x00000004;
    private const int GRANT_ACCESS = 1;
    private const uint SUB_CONTAINERS_AND_OBJECTS_INHERIT = 0x3;
    private const uint GENERIC_READ_EXEC = 0x80000000u | 0x20000000u;
    private const uint GENERIC_ALL_RWX = 0x10000000u;

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public int bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFOW
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public ushort wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct STARTUPINFOEXW
    {
        public STARTUPINFOW StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_CAPABILITIES
    {
        public IntPtr AppContainerSid;
        public IntPtr Capabilities;
        public uint CapabilityCount;
        public uint Reserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TRUSTEE
    {
        public IntPtr pMultipleTrustee;
        public int MultipleTrusteeOperation;
        public int TrusteeForm;
        public int TrusteeType;
        public IntPtr ptstrName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct EXPLICIT_ACCESS
    {
        public uint grfAccessPermissions;
        public int grfAccessMode;
        public uint grfInheritance;
        public TRUSTEE Trustee;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr sa, string name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint ms);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LocalFree(IntPtr h);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int which);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disp, uint flags, IntPtr tmpl);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr val, IntPtr size, IntPtr prev, IntPtr retSize);

    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(
        string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags,
        IntPtr env, string cwd, ref STARTUPINFOEXW si, out PROCESS_INFORMATION pi);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int CreateAppContainerProfile(string name, string display, string desc, IntPtr caps, uint count, out IntPtr sid);

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    private static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);

    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr sid);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern uint GetNamedSecurityInfoW(string name, int objType, uint secInfo, IntPtr o, IntPtr g, out IntPtr dacl, IntPtr s, out IntPtr sd);

    [DllImport("advapi32.dll")]
    private static extern uint SetEntriesInAclW(uint count, ref EXPLICIT_ACCESS ea, IntPtr oldAcl, out IntPtr newAcl);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern uint SetNamedSecurityInfoW(string name, int objType, uint secInfo, IntPtr o, IntPtr g, IntPtr dacl, IntPtr s);

    private static string Quote(string arg)
    {
        if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return arg;
        var sb = new StringBuilder("\"");
        int bs = 0;
        foreach (char c in arg)
        {
            if (c == '\\') bs++;
            else if (c == '"') { sb.Append('\\', bs * 2 + 1).Append('"'); bs = 0; }
            else { sb.Append('\\', bs).Append(c); bs = 0; }
        }
        sb.Append('\\', bs * 2).Append('"');
        return sb.ToString();
    }

    // Simultaneous CreateAppContainerProfile calls destroy the profile, even one that exists, and every launch fails
    // until it is back. One caller at a time per logon session. The lock proves nothing about isolation, so a lock that
    // cannot be taken is no reason to refuse: the call itself or the launch then fails.
    private static int CreateProfileAlone(string profile, out IntPtr sid)
    {
        Mutex gate = null;
        bool held = false;
        try
        {
            try
            {
                gate = new Mutex(false, "Local\\ADEPT.Science.Sandbox.Profile");
                held = gate.WaitOne(5000);
            }
            catch (AbandonedMutexException) { held = true; }
            // Without the lock, as said above.
            catch (UnauthorizedAccessException) { }
            catch (IOException) { }
            catch (WaitHandleCannotBeOpenedException) { }
            return CreateAppContainerProfile(profile, "ADEPT Science Sandbox", "Least-privilege sandbox", IntPtr.Zero, 0, out sid);
        }
        finally
        {
            if (held) gate.ReleaseMutex();
            if (gate != null) gate.Dispose();
        }
    }

    private static IntPtr EnsureAppContainer(string profile, out string err)
    {
        err = "";
        IntPtr sid;
        int hr = CreateProfileAlone(profile, out sid);
        if (hr == 0 && sid != IntPtr.Zero) return sid;
        if (hr == HRESULT_ALREADY_EXISTS)
        {
            hr = DeriveAppContainerSidFromAppContainerName(profile, out sid);
            if (hr == 0 && sid != IntPtr.Zero) return sid;
            err = "DeriveAppContainerSid failed: 0x" + hr.ToString("x8");
            return IntPtr.Zero;
        }
        err = "CreateAppContainerProfile failed: 0x" + hr.ToString("x8");
        return IntPtr.Zero;
    }

    private static void GrantAcl(string dir, IntPtr sid, bool writable)
    {
        IntPtr oldDacl, sd;
        if (GetNamedSecurityInfoW(dir, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, out oldDacl, IntPtr.Zero, out sd) != 0) return;
        try
        {
            var ea = new EXPLICIT_ACCESS
            {
                grfAccessPermissions = writable ? GENERIC_ALL_RWX : GENERIC_READ_EXEC,
                grfAccessMode = GRANT_ACCESS,
                grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT,
                Trustee = new TRUSTEE { TrusteeForm = 0, TrusteeType = 0, ptstrName = sid }
            };
            IntPtr newDacl;
            if (SetEntriesInAclW(1, ref ea, oldDacl, out newDacl) == 0)
            {
                try { SetNamedSecurityInfoW(dir, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, newDacl, IntPtr.Zero); }
                finally { LocalFree(newDacl); }
            }
        }
        finally { LocalFree(sd); }
    }

    public static int Main(string[] args)
    {
        bool probe = false, useAc = false, noStdinCancel = false;
        string cwd = null, profile = "ADEPT.Science.Sandbox.v1";
        uint timeoutMs = 60000, maxProcs = 64;
        ulong maxMemMiB = 1024;
        var roDirs = new List<string>();
        var rwDirs = new List<string>();
        var envPairs = new List<string>();
        var cmd = new List<string>();

        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--probe": probe = true; break;
                case "--no-stdin-cancel": noStdinCancel = true; break;
                case "--appcontainer": useAc = true; break;
                case "--cwd": cwd = args[++i]; break;
                case "--profile": profile = args[++i]; break;
                case "--timeout-ms": timeoutMs = uint.Parse(args[++i]); break;
                case "--max-memory-mib": maxMemMiB = ulong.Parse(args[++i]); break;
                case "--max-processes": maxProcs = uint.Parse(args[++i]); break;
                case "--ro": roDirs.Add(args[++i]); break;
                case "--rw": rwDirs.Add(args[++i]); break;
                case "--env": envPairs.Add(args[++i]); break;
                case "--":
                    for (int j = i + 1; j < args.Length; j++) cmd.Add(args[j]);
                    i = args.Length;
                    break;
                default:
                    Console.Error.WriteLine("adept-win-sandbox: unknown flag " + args[i]);
                    return 2;
            }
        }

        if (probe)
        {
            IntPtr pj = CreateJobObjectW(IntPtr.Zero, null);
            bool jobOk = pj != IntPtr.Zero;
            if (jobOk) CloseHandle(pj);
            string acErr;
            IntPtr psid = EnsureAppContainer(profile, out acErr);
            bool acOk = psid != IntPtr.Zero;
            if (acOk) FreeSid(psid);
            string esc = acErr.Replace("\\", "\\\\").Replace("\"", "\\\"");
            Console.WriteLine("{\"jobObject\":" + (jobOk ? "true" : "false") + ",\"appContainer\":" + (acOk ? "true" : "false") + ",\"appContainerError\":\"" + esc + "\"}");
            return jobOk ? 0 : 1;
        }

        if (cmd.Count == 0) { Console.Error.WriteLine("adept-win-sandbox: missing command"); return 2; }

        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) { Console.Error.WriteLine("CreateJobObjectW failed: " + Marshal.GetLastWin32Error()); return 3; }

        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
        info.BasicLimitInformation.ActiveProcessLimit = maxProcs;
        info.JobMemoryLimit = new UIntPtr(maxMemMiB * 1024UL * 1024UL);
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
        {
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            info.JobMemoryLimit = UIntPtr.Zero;
            SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
        }

        IntPtr acSid = IntPtr.Zero, attrList = IntPtr.Zero, capsPtr = IntPtr.Zero;
        bool useExt = false;
        if (useAc)
        {
            string acErr;
            acSid = EnsureAppContainer(profile, out acErr);
            if (acSid == IntPtr.Zero) { CloseHandle(job); Console.Error.WriteLine("AppContainer failed: " + acErr); return 4; }
            foreach (var d in roDirs) GrantAcl(d, acSid, false);
            foreach (var d in rwDirs) GrantAcl(d, acSid, true);
            IntPtr sz = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref sz);
            attrList = Marshal.AllocHGlobal(sz);
            if (InitializeProcThreadAttributeList(attrList, 1, 0, ref sz))
            {
                var caps = new SECURITY_CAPABILITIES { AppContainerSid = acSid, Capabilities = IntPtr.Zero, CapabilityCount = 0, Reserved = 0 };
                capsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)));
                Marshal.StructureToPtr(caps, capsPtr, false);
                if (UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, capsPtr, (IntPtr)Marshal.SizeOf(typeof(SECURITY_CAPABILITIES)), IntPtr.Zero, IntPtr.Zero))
                    useExt = true;
            }
        }

        if (useAc && !useExt)
        {
            int attributeError = Marshal.GetLastWin32Error();
            CloseHandle(job);
            Console.Error.WriteLine("AppContainer attribute setup failed: " + attributeError);
            return 4;
        }

        var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 1 };
        IntPtr hNul = CreateFileW("NUL", 0x80000000u, 3, ref sa, 3, 0, IntPtr.Zero);
        IntPtr hOut = GetStdHandle(STD_OUTPUT_HANDLE);
        IntPtr hErr = GetStdHandle(STD_ERROR_HANDLE);
        if (hOut != IntPtr.Zero && hOut != new IntPtr(-1)) SetHandleInformation(hOut, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
        if (hErr != IntPtr.Zero && hErr != new IntPtr(-1)) SetHandleInformation(hErr, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);

        var envSb = new StringBuilder();
        foreach (var kv in envPairs) { envSb.Append(kv).Append('\0'); }
        if (envSb.Length == 0) envSb.Append('\0');
        envSb.Append('\0');
        byte[] envBytes = Encoding.Unicode.GetBytes(envSb.ToString());
        IntPtr envPtr = Marshal.AllocHGlobal(envBytes.Length);
        Marshal.Copy(envBytes, 0, envPtr, envBytes.Length);

        var cmdLine = new StringBuilder();
        for (int i = 0; i < cmd.Count; i++) { if (i > 0) cmdLine.Append(' '); cmdLine.Append(Quote(cmd[i])); }

        var si = new STARTUPINFOEXW();
        si.StartupInfo.cb = useExt ? Marshal.SizeOf(typeof(STARTUPINFOEXW)) : Marshal.SizeOf(typeof(STARTUPINFOW));
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = hNul;
        si.StartupInfo.hStdOutput = hOut;
        si.StartupInfo.hStdError = hErr;
        if (useExt) si.lpAttributeList = attrList;

        uint flags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | (useExt ? EXTENDED_STARTUPINFO_PRESENT : 0);
        PROCESS_INFORMATION pi;
        bool ok = CreateProcessW(null, cmdLine, IntPtr.Zero, IntPtr.Zero, true, flags, envPtr, cwd, ref si, out pi);
        int lastErr = ok ? 0 : Marshal.GetLastWin32Error();

        Marshal.FreeHGlobal(envPtr);
        if (hNul != IntPtr.Zero && hNul != new IntPtr(-1)) CloseHandle(hNul);
        if (useExt) DeleteProcThreadAttributeList(attrList);
        if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
        if (capsPtr != IntPtr.Zero) Marshal.FreeHGlobal(capsPtr);
        if (acSid != IntPtr.Zero) FreeSid(acSid);

        if (!ok) { CloseHandle(job); Console.Error.WriteLine("CreateProcessW failed: " + lastErr); return 5; }
        if (!AssignProcessToJobObject(job, pi.hProcess))
        {
            int assignErr = Marshal.GetLastWin32Error();
            TerminateProcess(pi.hProcess, 1);
            CloseHandle(pi.hThread); CloseHandle(pi.hProcess); CloseHandle(job);
            Console.Error.WriteLine("AssignProcessToJobObject failed: " + assignErr);
            return 6;
        }

        ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);

        int cancelled = 0;
        if (!noStdinCancel)
        {
            var watcher = new Thread(() =>
            {
                try
                {
                    string line;
                    while ((line = Console.In.ReadLine()) != null)
                    {
                        if (line.Trim() == "cancel") { Interlocked.Exchange(ref cancelled, 1); TerminateJobObject(job, 137); return; }
                    }
                }
                // An input that cannot be read is as good as closed: nobody can cancel the run any more, so it ends.
                catch { }
                Interlocked.Exchange(ref cancelled, 1);
                TerminateJobObject(job, 137);
            });
            watcher.IsBackground = true;
            watcher.Start();
        }

        uint w = WaitForSingleObject(pi.hProcess, timeoutMs == 0 ? INFINITE : timeoutMs);
        uint exitCode = 1;
        if (w == WAIT_TIMEOUT) { TerminateJobObject(job, 124); WaitForSingleObject(pi.hProcess, 5000); exitCode = 124; }
        else if (w == WAIT_OBJECT_0) { GetExitCodeProcess(pi.hProcess, out exitCode); TerminateJobObject(job, exitCode); }
        else { TerminateJobObject(job, 1); }

        CloseHandle(pi.hProcess);
        CloseHandle(job);
        return Volatile.Read(ref cancelled) == 1 ? 137 : (int)exitCode;
    }
}
