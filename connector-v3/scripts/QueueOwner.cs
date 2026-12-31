// Return process identity for a single Codex writer lock. The caller verifies the Store paths.
// No handle duplication, lock acquisition, message contents or process changes.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
using System.Text;

class QueueOwner {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string file, uint access, uint share,
        IntPtr security, uint mode, uint flags, IntPtr template);

    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationFile(SafeFileHandle file, [Out] IntPtr[] io,
        [Out] byte[] data, int length, int infoClass);

    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(SafeProcessHandle proc, int infoClass, [Out] IntPtr[] data,
        int length, out int copied);

    static bool SoleHolder(string file, int expected) {
        using (var handle = CreateFileW(file, 128, 7, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
            var buf = new byte[4096];
            if (handle.IsInvalid || NtQueryInformationFile(handle,new IntPtr[2],buf,buf.Length,47)!=0)
                return false;
            int count = BitConverter.ToInt32(buf, 0), matched=0;
            if (count < 1 || count > 2) return false;
            using (var self=Process.GetCurrentProcess()) {
                for(int i=1;i<=count;i++) {
                    long pid=BitConverter.ToInt64(buf,8*i);
                    if(pid==expected) matched++;
                    else if(pid!=self.Id) return false;
                }
                return matched==1 && expected!=self.Id;
            }
        }
    }

    [DllImport("kernel32.dll")]
    static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")]
    static extern bool GetProcessTimes(SafeProcessHandle p, out long start, out long end, out long kernel, out long user);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]
    static extern bool QueryFullProcessImageNameW(SafeProcessHandle p,uint flags,StringBuilder buf,ref int len);
    [DllImport("kernel32.dll")]
    static extern bool GetExitCodeProcess(SafeProcessHandle p,out uint code);

    static long Describe(SafeProcessHandle p) {
        long start,end,kernel,user;
        int len=2048;
        var buf=new StringBuilder(len);
        if (!GetProcessTimes(p,out start,out end,out kernel,out user) ||
            !QueryFullProcessImageNameW(p,0,buf,ref len)) throw new InvalidOperationException();
        Console.WriteLine(start);
        Console.WriteLine(buf.ToString());
        return start;
    }

    static bool Verify(string[] args, int i, long createdAfter) {
        int id=int.Parse(args[i]), size;
        uint code;
        using (var current=OpenProcess(0x1000,false,id)) {
            if (current.IsInvalid) return false;
            long created=Describe(current);
            if (created>createdAfter) return false;
            if (i+1<args.Length) {
                int parent=int.Parse(args[i+1]);
                var basic=new IntPtr[6];
                if (parent==id || NtQueryInformationProcess(current,0,basic,48,out size)!=0 ||
                    size!=48 || basic[5].ToInt64()!=parent || !Verify(args,i+1,created)) return false;
            }
            if (i==1 && !SoleHolder(args[0],id)) return false;
            return GetExitCodeProcess(current,out code) && code==259;
        }
    }

    static bool Discover(string file) {
        if (!System.Text.RegularExpressions.Regex.IsMatch(file,
            @"(?i)\\thread-writer-locks\\[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}\.lock\z")) return false;
        int id = 0;
        using (var h = CreateFileW(file, 128, 7, IntPtr.Zero, 3, 0, IntPtr.Zero))
        using (var self = Process.GetCurrentProcess()) {
            var buf = new byte[4096];
            if (h.IsInvalid || NtQueryInformationFile(h,new IntPtr[2],buf,buf.Length,47)!=0) return false;
            int count=BitConverter.ToInt32(buf,0);
            if (count<1 || count>2) return false;
            for (int i=1;i<=count;i++) {
                int candidate=checked((int)BitConverter.ToInt64(buf,8*i));
                if (candidate==self.Id) continue;
                if (id!=0) return false;
                id=candidate;
            }
        }
        long prev=long.MaxValue;
        for(int i=0;i<4 && id>0;i++) {
            using (var p=OpenProcess(0x1000,false,id)) {
                if (p.IsInvalid || (i==0 && !SoleHolder(file,id))) return false;
                Console.WriteLine(id);
                long started=Describe(p);
                if (started>prev) return false;
                prev=started;
                string name=Process.GetProcessById(id).ProcessName;
                if (i>=1 && (name.Equals("ChatGPT",StringComparison.OrdinalIgnoreCase) ||
                    name.Equals("Codex",StringComparison.OrdinalIgnoreCase))) return true;
                var basic=new IntPtr[6];
                int size;
                if (NtQueryInformationProcess(p,0,basic,48,out size)!=0 || size!=48) return false;
                id=basic[5].ToInt32();
            }
        }
        return false;
    }

    static int Main(string[] args) {
        try {
            if (IntPtr.Size==8 && args.Length==2 && args[0]=="--discover") {
                Console.OutputEncoding=new UTF8Encoding(false);
                return Discover(args[1]) ? 0 : 4;
            }
            if (IntPtr.Size!=8 || (args.Length!=3 && args.Length!=5)) return 2;
            Console.OutputEncoding=new UTF8Encoding(false);
            return Verify(args,1,long.MaxValue) ? 0 : 4;
        } catch { return 6; }
    }
}
