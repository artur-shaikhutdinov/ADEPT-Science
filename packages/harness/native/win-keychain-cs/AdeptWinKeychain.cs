using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace AdeptWinKeychain
{
    internal static class Program
    {
        private const uint CRED_TYPE_GENERIC = 1;
        private const uint CRED_PERSIST_LOCAL_MACHINE = 2;
        private const int ERROR_NOT_FOUND = 1168;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct CREDENTIAL
        {
            public uint Flags;
            public uint Type;
            public string TargetName;
            public string Comment;
            public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
            public uint CredentialBlobSize;
            public IntPtr CredentialBlob;
            public uint Persist;
            public uint AttributeCount;
            public IntPtr Attributes;
            public string TargetAlias;
            public string UserName;
        }

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CredWriteW([In] ref CREDENTIAL userCredential, [In] uint flags);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CredReadW(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CredDeleteW(string target, uint type, uint flags);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CredEnumerateW(string filter, uint flags, out uint count, out IntPtr credentialsPtr);

        [DllImport("advapi32.dll", SetLastError = false)]
        private static extern void CredFree(IntPtr buffer);

        private static int Main(string[] args)
        {
            try
            {
                Console.OutputEncoding = new UTF8Encoding(false);
                if (args.Length == 0)
                {
                    Console.Error.WriteLine("Usage: adept-win-keychain --probe | --set <target> | --get <target> | --delete <target> | --list <prefix>");
                    return 2;
                }

                string cmd = args[0];
                if (cmd == "--probe")
                {
                    // Probe CredEnumerateW with an impossible filter to confirm Credential Manager API works.
                    uint count;
                    IntPtr ptr;
                    bool ok = CredEnumerateW("ADEPT.Science.__probe__*", 0, out count, out ptr);
                    if (ok && ptr != IntPtr.Zero) CredFree(ptr);
                    int err = ok ? 0 : Marshal.GetLastWin32Error();
                    bool available = ok || err == ERROR_NOT_FOUND;
                    Console.WriteLine(available ? "{\"available\":true,\"backend\":\"windows-credman\"}" : "{\"available\":false,\"backend\":\"none\",\"error\":" + err + "}");
                    return available ? 0 : 1;
                }

                if (args.Length < 2 || string.IsNullOrWhiteSpace(args[1]))
                {
                    Console.Error.WriteLine("Missing target argument");
                    return 2;
                }
                string target = args[1];

                if (cmd == "--set")
                {
                    // Read secret strictly from stdin (never argv!)
                    byte[] secretBytes;
                    using (var ms = new MemoryStream())
                    {
                        Console.OpenStandardInput().CopyTo(ms);
                        secretBytes = ms.ToArray();
                    }
                    if (secretBytes.Length == 0)
                    {
                        Console.Error.WriteLine("Empty secret");
                        return 2;
                    }
                    if (secretBytes.Length > 2560)
                    {
                        Console.Error.WriteLine("Secret exceeds Windows Credential Manager blob limit (2560 bytes)");
                        return 2;
                    }
                    IntPtr blobPtr = Marshal.AllocHGlobal(secretBytes.Length);
                    try
                    {
                        Marshal.Copy(secretBytes, 0, blobPtr, secretBytes.Length);
                        var cred = new CREDENTIAL
                        {
                            Flags = 0,
                            Type = CRED_TYPE_GENERIC,
                            TargetName = target,
                            Comment = "ADEPT Science credential",
                            CredentialBlobSize = (uint)secretBytes.Length,
                            CredentialBlob = blobPtr,
                            Persist = CRED_PERSIST_LOCAL_MACHINE,
                            UserName = Environment.UserName
                        };
                        if (!CredWriteW(ref cred, 0))
                        {
                            Console.Error.WriteLine("CredWriteW failed: " + Marshal.GetLastWin32Error());
                            return 1;
                        }
                        Console.WriteLine("OK");
                        return 0;
                    }
                    finally
                    {
                        // Zero native buffer before freeing
                        byte[] zeros = new byte[secretBytes.Length];
                        Marshal.Copy(zeros, 0, blobPtr, zeros.Length);
                        Marshal.FreeHGlobal(blobPtr);
                    }
                }

                if (cmd == "--get")
                {
                    IntPtr credPtr;
                    if (!CredReadW(target, CRED_TYPE_GENERIC, 0, out credPtr))
                    {
                        int err = Marshal.GetLastWin32Error();
                        if (err == ERROR_NOT_FOUND) return 3;
                        Console.Error.WriteLine("CredReadW failed: " + err);
                        return 1;
                    }
                    try
                    {
                        var cred = (CREDENTIAL)Marshal.PtrToStructure(credPtr, typeof(CREDENTIAL));
                        if (cred.CredentialBlobSize > 0 && cred.CredentialBlob != IntPtr.Zero)
                        {
                            byte[] data = new byte[cred.CredentialBlobSize];
                            Marshal.Copy(cred.CredentialBlob, data, 0, (int)cred.CredentialBlobSize);
                            Console.OpenStandardOutput().Write(data, 0, data.Length);
                        }
                        return 0;
                    }
                    finally
                    {
                        CredFree(credPtr);
                    }
                }

                if (cmd == "--delete")
                {
                    if (!CredDeleteW(target, CRED_TYPE_GENERIC, 0))
                    {
                        int err = Marshal.GetLastWin32Error();
                        if (err == ERROR_NOT_FOUND)
                        {
                            Console.WriteLine("NOT_FOUND");
                            return 3;
                        }
                        Console.Error.WriteLine("CredDeleteW failed: " + err);
                        return 1;
                    }
                    Console.WriteLine("DELETED");
                    return 0;
                }

                if (cmd == "--list")
                {
                    uint count;
                    IntPtr ptr;
                    if (!CredEnumerateW(target + "*", 0, out count, out ptr))
                    {
                        int err = Marshal.GetLastWin32Error();
                        if (err == ERROR_NOT_FOUND)
                        {
                            Console.WriteLine("[]");
                            return 0;
                        }
                        Console.Error.WriteLine("CredEnumerateW failed: " + err);
                        return 1;
                    }
                    try
                    {
                        var names = new List<string>();
                        int ptrSize = IntPtr.Size;
                        for (uint i = 0; i < count; i++)
                        {
                            IntPtr itemPtr = Marshal.ReadIntPtr(ptr, (int)(i * ptrSize));
                            var cred = (CREDENTIAL)Marshal.PtrToStructure(itemPtr, typeof(CREDENTIAL));
                            if (!string.IsNullOrEmpty(cred.TargetName))
                            {
                                names.Add(cred.TargetName);
                            }
                        }
                        var sb = new StringBuilder("[");
                        for (int i = 0; i < names.Count; i++)
                        {
                            if (i > 0) sb.Append(",");
                            sb.Append("\"").Append(names[i].Replace("\\", "\\\\").Replace("\"", "\\\"")).Append("\"");
                        }
                        sb.Append("]");
                        Console.WriteLine(sb.ToString());
                        return 0;
                    }
                    finally
                    {
                        CredFree(ptr);
                    }
                }

                Console.Error.WriteLine("Unknown command: " + cmd);
                return 2;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine(ex.Message);
                return 1;
            }
        }
    }
}
