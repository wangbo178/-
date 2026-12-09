using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Net;
using System.Net.Sockets;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Raccoon.ExecutionHost;

// This host currently exposes a built-in isolation probe only. No user code is accepted by the CLI.
internal static class AppContainerProbe
{
    internal enum Status { Completed, ProcessFailed, ResourceLimit, Cancelled }
    internal sealed record Result(Status Status, uint ExitCode, byte[] Output, byte[] ErrorOutput);
    private const int CreateSuspended=0x4, ExtendedStartup=0x80000, DetachedProcess=0x8, UnicodeEnvironment=0x400;
    private const uint Inherit=1, StdHandles=0x100, WaitObject=0, Infinite=0xffffffff;
    private const uint TimeLimit=0x2, ActiveProcess=0x8, ProcessMemory=0x100, JobMemory=0x200, KillOnClose=0x2000;
    private const int JobExtendedLimits=9, TokenIsAppContainer=29;
    private const uint ChildProcessPolicy=0x2000e, SecurityCapabilities=0x20009, HandleList=0x20002;
    private const string ProbeScript="import json, os; print(json.dumps({'isolated':True,'pathInherited':'PATH' in os.environ}))";
    private const string BurstScript="import sys; sys.stdout.write('x'*300000); sys.stdout.flush()";
    private const string BusyScript="while True: pass";
    private const string MemoryScript="""
        import json
        try:
            buffer = bytearray(320 * 1024 * 1024)
            blocked = False
        except MemoryError:
            blocked = True
        print(json.dumps({'memoryDenied':blocked}))
        """;
    private const string BrokerScript="""
        import base64, json, msvcrt, os, sys
        hello = json.loads(sys.stdin.readline())
        fd = msvcrt.open_osfhandle(hello['pipeHandle'], os.O_BINARY | os.O_RDWR)
        with open(fd, 'r+b', buffering=0) as pipe:
            def send(op, handle, **params):
                line = dict(taskId=hello['taskId'], nonce=hello['nonce'], handle=handle, op=op)
                line.update(params)
                pipe.write(json.dumps(line).encode() + b'\n')
                return json.loads(pipe.readline())
            good = send('read', hello['readHandle'])
            print(json.dumps({
                'approvedRead':good.get('ok') and base64.b64decode(good['value']) == b'approved example',
                'wrongNonceDenied':not send('read',hello['readHandle'],nonce='wrong')['ok'],
                'wrongTaskDenied':not send('read',hello['readHandle'],taskId='wrong')['ok'],
                'wrongHandleDenied':not send('read',hello['writeHandle'])['ok'],
                'pathFieldDenied':not send('read',hello['readHandle'],path='forbidden')['ok'],
                'authorizedWrite':send('write',hello['writeHandle'],value=base64.b64encode(b'fixture response').decode())['ok'],
                'repeatWriteDenied':not send('write',hello['writeHandle'],value='YWJj')['ok'],
            }))
        """;
    private const string BoundaryScript="""
        import json, pathlib, socket, subprocess, sys
        home = pathlib.Path(sys.executable).parent.parent
        task = home / '__TASK_DIRECTORY__'
        def denied(attempt):
            try:
                attempt()
                return False
            except (OSError, subprocess.SubprocessError):
                return True
        scratch = task / 'probe.txt'
        scratch.write_text('synthetic task bytes', encoding='utf-8')
        print(json.dumps({
            'taskWritable': scratch.read_text(encoding='utf-8') == 'synthetic task bytes',
            'outsideReadDenied': denied(lambda: (home / 'private-canary.txt').read_text(encoding='utf-8')),
            'runtimeWriteDenied': denied(lambda: (home / 'runtime' / 'probe-write.txt').write_text('test')),
            'networkDenied': denied(lambda: socket.create_connection(('127.0.0.1', __LOOPBACK_PORT__), 1)),
            'childDenied': denied(lambda: subprocess.run([sys.executable, '-c', 'pass'], check=True, capture_output=True, timeout=2)),
        }))
        """;

    [StructLayout(LayoutKind.Sequential)] private struct SecurityAttributes { public int Length;public IntPtr Descriptor;public int Inheritable; }
    [StructLayout(LayoutKind.Sequential)] private struct Capabilities { public IntPtr Sid;public IntPtr Entries;public uint Count,Reserved; }
    [StructLayout(LayoutKind.Sequential)] private struct Startup
    {
        public uint Size;
        public IntPtr Reserved,Desktop,Title;
        public uint X,Y,Width,Height,Cols,Rows,Fill,Flags;
        public ushort Show,Extra;
        public IntPtr ExtraPtr,Input,Output,Error;
    }
    [StructLayout(LayoutKind.Sequential)] private struct StartupEx { public Startup Info;public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { public IntPtr Process,Thread;public uint ProcessId,ThreadId; }
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimits
    {
        public long ProcessTime,JobTime;
        public uint Flags;
        public nuint MinimumWorkingSet,MaximumWorkingSet;
        public uint ProcessCount;
        public nuint Affinity;
        public uint PriorityClass,SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] private struct IoCounters { public ulong ReadOps,WriteOps,OtherOps,ReadBytes,WriteBytes,OtherBytes; }
    [StructLayout(LayoutKind.Sequential)] private struct ExtendedLimits
    {
        public BasicLimits Basic;public IoCounters Io;
        public nuint ProcessMemoryLimit,JobMemoryLimit,PeakProcessMemory,PeakJobMemory;
    }

    [DllImport("userenv.dll",CharSet=CharSet.Unicode)] private static extern int CreateAppContainerProfile(string name,string display,string description,
        IntPtr capabilities,uint count,out IntPtr sid);
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)] private static extern int DeleteAppContainerProfile(string name);
    [DllImport("advapi32.dll")] private static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref nuint size);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,nuint attr,IntPtr value,nuint size,
        IntPtr previous,IntPtr returnSize);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] private static extern bool CreateProcessW(string application,StringBuilder command,
        IntPtr processAttributes,IntPtr threadAttributes,bool inherit,uint flags,IntPtr environment,string currentDirectory,ref StartupEx startup,out ProcessInfo info);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool CreatePipe(out SafeFileHandle read,out SafeFileHandle write,ref SecurityAttributes attributes,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool SetHandleInformation(SafeFileHandle handle,uint mask,uint flags);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] private static extern SafeFileHandle CreateJobObjectW(IntPtr attributes,string? name);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool SetInformationJobObject(SafeFileHandle job,int infoClass,ref ExtendedLimits limits,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool AssignProcessToJobObject(SafeFileHandle job,SafeFileHandle process);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool IsProcessInJob(SafeFileHandle process,SafeFileHandle job,out bool result);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool TerminateJobObject(SafeFileHandle job,uint exitCode);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool TerminateProcess(SafeFileHandle process,uint exitCode);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern uint ResumeThread(SafeFileHandle thread);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern uint WaitForSingleObject(SafeFileHandle handle,uint ms);
    [DllImport("kernel32.dll",SetLastError=true)] private static extern bool GetExitCodeProcess(SafeFileHandle process,out uint exit);
    [DllImport("advapi32.dll",SetLastError=true)] private static extern bool OpenProcessToken(SafeFileHandle process,uint access,out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll",SetLastError=true)] private static extern bool GetTokenInformation(SafeAccessTokenHandle token,int kind,out uint result,uint len,out uint required);

    private static void Check(bool value,string action){if(!value)throw new Win32Exception(Marshal.GetLastWin32Error(),action);}
    private static IntPtr Native<T>(T value) where T:struct
    {
        var ptr=Marshal.AllocHGlobal(Marshal.SizeOf<T>());Marshal.StructureToPtr(value,ptr,false);return ptr;
    }
    private static (SafeFileHandle Read,SafeFileHandle Write) Pipe(bool parentReads)
    {
        var attrs=new SecurityAttributes{Length=Marshal.SizeOf<SecurityAttributes>(),Inheritable=1};
        Check(CreatePipe(out var read,out var write,ref attrs,4096),"CreatePipe");
        try{Check(SetHandleInformation(parentReads?read:write,Inherit,0),"SetHandleInformation");return(read,write);}
        catch{read.Dispose();write.Dispose();throw;}
    }
    private static async Task<byte[]> Drain(SafeFileHandle handle,int bound,Action limit)
    {
        using var stream=new FileStream(handle,FileAccess.Read,4096,false);
        using var content=new MemoryStream();var buffer=new byte[4096];
        for(;;){var n=await stream.ReadAsync(buffer);if(n==0)return content.ToArray();
            if(content.Length+n>bound){limit();return [];}
            content.Write(buffer,0,n);}
    }
    private static void AssertAppContainer(SafeFileHandle process)
    {
        Check(OpenProcessToken(process,8,out var token),"OpenProcessToken");
        using(token){Check(GetTokenInformation(token,TokenIsAppContainer,out var isRestricted,4,out _),"GetTokenInformation");
            if(isRestricted!=1)throw new InvalidOperationException("APP_CONTAINER_REQUIRED");}
    }
    private static string Validate(string path)
    {
        var full=Path.GetFullPath(path);
        if(!Path.IsPathFullyQualified(path)||full.StartsWith(@"\\",StringComparison.Ordinal)||!File.Exists(full)||
            !string.Equals(Path.GetFileName(full),"python.exe",StringComparison.OrdinalIgnoreCase))throw new ArgumentException("PYTHON_RUNTIME_PATH_INVALID");
        var runtime=Directory.GetParent(full)!;var fixture=runtime.Parent;
        if(!string.Equals(runtime.Name,"runtime",StringComparison.Ordinal)||fixture is null||!fixture.Name.StartsWith("raccoon-isolation-",StringComparison.Ordinal)||
           !string.Equals(fixture.Parent?.FullName.TrimEnd(Path.DirectorySeparatorChar),Path.GetFullPath(Path.GetTempPath()).TrimEnd(Path.DirectorySeparatorChar),StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("PROBE_REQUIRES_DISPOSABLE_RUNTIME");
        if((File.GetAttributes(full)&FileAttributes.ReparsePoint)!=0)throw new ArgumentException("PYTHON_RUNTIME_PATH_INVALID");
        for(var dir=Directory.GetParent(full);dir is not null;dir=dir.Parent)
            if((dir.Attributes&FileAttributes.ReparsePoint)!=0)throw new ArgumentException("PYTHON_RUNTIME_PATH_INVALID");
        var pending=new Stack<(DirectoryInfo Directory,int Depth)>();pending.Push((runtime,0));var entries=0;
        while(pending.TryPop(out var next)){
            if(next.Depth>24)throw new ArgumentException("PYTHON_RUNTIME_PATH_INVALID");
            foreach(var entry in next.Directory.EnumerateFileSystemInfos()){
                if(++entries>12000||(entry.Attributes&FileAttributes.ReparsePoint)!=0)throw new ArgumentException("PYTHON_RUNTIME_PATH_INVALID");
                if(entry is DirectoryInfo sub)pending.Push((sub,next.Depth+1));
            }
        }
        return full;
    }

    internal static async Task<Result> Run(string pythonPath,string mode,bool permitIsolatedProbeRuntime,CancellationToken parent)
    {
        var python=Validate(pythonPath);var runtimeDirectory=Path.GetDirectoryName(python)!;
        var fixture=Path.GetDirectoryName(runtimeDirectory)!;
        var task=Path.Combine(fixture,"task-"+Guid.NewGuid().ToString("N"));
        var canary=Path.Combine(fixture,"canary-"+Guid.NewGuid().ToString("N")+".txt");
        using var listener=new TcpListener(IPAddress.Loopback,0);
        if(mode=="boundaries")listener.Start();
        var command=mode switch{"json"=>ProbeScript,"output-limit"=>BurstScript,"timeout" or "cancel"=>BusyScript,"broker"=>BrokerScript,"memory"=>MemoryScript,
            "boundaries"=>BoundaryScript.Replace("__LOOPBACK_PORT__",((IPEndPoint)listener.LocalEndpoint).Port.ToString(System.Globalization.CultureInfo.InvariantCulture))
                .Replace("__TASK_DIRECTORY__",Path.GetFileName(task),StringComparison.Ordinal).Replace("private-canary.txt",Path.GetFileName(canary),StringComparison.Ordinal),
            _=>throw new ArgumentException("PROBE_MODE_INVALID")};
        var tag="RaccoonProbe."+Guid.NewGuid().ToString("N");
        var hr=CreateAppContainerProfile(tag,tag,"Raccoon isolated execution probe",IntPtr.Zero,0,out var sid);
        if(hr!=0)Marshal.ThrowExceptionForHR(hr);
        FileSystemAccessRule? stagedRule=null,taskRule=null;
        try
        {
            // The flag grants only this disposable profile read/execute on a caller-provisioned test copy.
            if(permitIsolatedProbeRuntime){
                var dir=new DirectoryInfo(runtimeDirectory);var acl=dir.GetAccessControl();
                stagedRule=new FileSystemAccessRule(new SecurityIdentifier(sid),FileSystemRights.ReadAndExecute,
                    InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow);
                acl.AddAccessRule(stagedRule);dir.SetAccessControl(acl);
            }
            if(mode=="boundaries"){
                using(var canaryStream=new FileStream(canary,FileMode.CreateNew,FileAccess.Write,FileShare.Read))canaryStream.Write("synthetic fixture"u8);
                var dir=Directory.CreateDirectory(task);var acl=dir.GetAccessControl();
                taskRule=new FileSystemAccessRule(new SecurityIdentifier(sid),FileSystemRights.Modify,
                    InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow);
                acl.AddAccessRule(taskRule);dir.SetAccessControl(acl);
            }
            await using var broker=mode=="broker"?new TaskResourceBroker(new SecurityIdentifier(sid),Encoding.UTF8.GetBytes("approved example")):null;
            var result=await Start(python,command,runtimeDirectory,sid,mode=="timeout"?TimeSpan.FromMilliseconds(450):TimeSpan.FromSeconds(8),parent,broker);
            if(mode=="broker"&&result.Status==Status.Completed&&!(broker!.Written?.AsSpan().SequenceEqual("fixture response"u8)??false))
                return result with { Status=Status.ProcessFailed };
            return result;
        }
        finally{
            try{if(stagedRule is not null){var dir=new DirectoryInfo(runtimeDirectory);var acl=dir.GetAccessControl();
                acl.RemoveAccessRuleSpecific(stagedRule);dir.SetAccessControl(acl);}
                if(taskRule is not null){var dir=new DirectoryInfo(task);var acl=dir.GetAccessControl();
                    acl.RemoveAccessRuleSpecific(taskRule);dir.SetAccessControl(acl);}
                if(mode=="boundaries"){
                    File.Delete(canary);
                    if(Directory.Exists(task)&&(File.GetAttributes(task)&FileAttributes.ReparsePoint)==0){
                        File.Delete(Path.Combine(task,"probe.txt"));Directory.Delete(task);
                    }
                }
            }
            finally{FreeSid(sid);DeleteAppContainerProfile(tag);}
        }
    }

    private static async Task<Result> Start(string python,string script,string cwd,IntPtr sid,TimeSpan wall,CancellationToken parent,TaskResourceBroker? broker)
    {
        using var job=CreateJobObjectW(IntPtr.Zero,null);Check(!job.IsInvalid,"CreateJobObject");
        var limits=new ExtendedLimits{Basic=new BasicLimits{Flags=ActiveProcess|ProcessMemory|JobMemory|TimeLimit|KillOnClose,
            ProcessCount=1,ProcessTime=TimeSpan.FromSeconds(5).Ticks},ProcessMemoryLimit=256u*1024*1024,JobMemoryLimit=256u*1024*1024};
        Check(SetInformationJobObject(job,JobExtendedLimits,ref limits,(uint)Marshal.SizeOf<ExtendedLimits>()),"SetInformationJobObject");
        var output=Pipe(true);using var outRead=output.Read;using var outWrite=output.Write;
        var errors=Pipe(true);using var errRead=errors.Read;using var errWrite=errors.Write;
        var input=Pipe(false);using var inRead=input.Read;using var inWrite=input.Write;
        nuint bytes=0;_=InitializeProcThreadAttributeList(IntPtr.Zero,3,0,ref bytes);
        if(bytes==0)throw new Win32Exception(Marshal.GetLastWin32Error(),"AttributeListSize");
        var list=Marshal.AllocHGlobal(checked((int)bytes));var cap=Native(new Capabilities{Sid=sid});
        var childHandles=new List<IntPtr>{inRead.DangerousGetHandle(),outWrite.DangerousGetHandle(),errWrite.DangerousGetHandle()};
        if(broker is not null)childHandles.Add(broker.ClientHandle);
        var handles=Marshal.AllocHGlobal(IntPtr.Size*childHandles.Count);var policy=Native(1u);
        var inputBytes=broker?.Handshake();
        var systemRoot=Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        var profile=Path.GetDirectoryName(cwd)!;
        var roaming=Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        var local=Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var user=Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var env=Marshal.StringToHGlobalUni($"APPDATA={roaming}\0LOCALAPPDATA={local}\0SystemRoot={systemRoot}\0TEMP={profile}\0TMP={profile}\0USERPROFILE={user}\0WINDIR={systemRoot}\0\0");
        var initialized=false;ProcessInfo info;
        try
        {
            Check(InitializeProcThreadAttributeList(list,3,0,ref bytes),"AttributeList");initialized=true;
            Marshal.Copy(childHandles.ToArray(),0,handles,childHandles.Count);
            Check(UpdateProcThreadAttribute(list,0,SecurityCapabilities,cap,(nuint)Marshal.SizeOf<Capabilities>(),IntPtr.Zero,IntPtr.Zero),"SecurityCapabilities");
            Check(UpdateProcThreadAttribute(list,0,HandleList,handles,(nuint)(IntPtr.Size*childHandles.Count),IntPtr.Zero,IntPtr.Zero),"HandleList");
            Check(UpdateProcThreadAttribute(list,0,ChildProcessPolicy,policy,4,IntPtr.Zero,IntPtr.Zero),"ChildProcessPolicy");
            var startup=new StartupEx{Attributes=list,Info=new Startup{Size=(uint)Marshal.SizeOf<StartupEx>(),Flags=StdHandles,
                Input=inRead.DangerousGetHandle(),Output=outWrite.DangerousGetHandle(),Error=errWrite.DangerousGetHandle()}};
            var payload=Convert.ToBase64String(Encoding.UTF8.GetBytes(script));
            var escaped=$"import base64;exec(base64.b64decode('{payload}'))";
            var arguments=new StringBuilder($"\"{python}\" -I -S -B -u -c \"{escaped}\"");
            parent.ThrowIfCancellationRequested();
            Check(CreateProcessW(python,arguments,IntPtr.Zero,IntPtr.Zero,true,CreateSuspended|ExtendedStartup|UnicodeEnvironment|DetachedProcess,
                env,cwd,ref startup,out info),"CreateProcessAppContainer");
        }
        finally{
            if(initialized)DeleteProcThreadAttributeList(list);
            Marshal.FreeHGlobal(list);Marshal.FreeHGlobal(cap);Marshal.FreeHGlobal(handles);Marshal.FreeHGlobal(policy);Marshal.FreeHGlobal(env);
        }
        using var process=new SafeFileHandle(info.Process,true);using var thread=new SafeFileHandle(info.Thread,true);
        try{
            Check(AssignProcessToJobObject(job,process),"AssignProcessToJobObject");
            Check(IsProcessInJob(process,job,out var assigned)&&assigned,"IsProcessInJob");
            AssertAppContainer(process);
            broker?.ReleaseParentClient();
            inRead.Dispose();outWrite.Dispose();errWrite.Dispose();
            using var deadline=new CancellationTokenSource(wall);int ended=0;
            void Stop(int reason){if(Interlocked.CompareExchange(ref ended,reason,0)==0)_=TerminateJobObject(job,1);}
            using var cancel=parent.Register(()=>Stop(2));using var timeout=deadline.Token.Register(()=>Stop(1));
            var feed=inputBytes is null?Task.CompletedTask:Task.Run(()=>{
                try{using var writer=new FileStream(inWrite,FileAccess.Write,4096,false);writer.Write(inputBytes);}
                catch(IOException){}
                finally{Array.Clear(inputBytes);}
            });
            if(inputBytes is null)inWrite.Dispose();
            var stdout=Task.Run(()=>Drain(outRead,256*1024,()=>Stop(1)));var stderr=Task.Run(()=>Drain(errRead,64*1024,()=>Stop(1)));
            if(Volatile.Read(ref ended)==0)Check(ResumeThread(thread)!=uint.MaxValue,"ResumeThread");
            await Task.Run(()=>Check(WaitForSingleObject(process,Infinite)==WaitObject,"WaitForProcess"));
            Check(GetExitCodeProcess(process,out var exit),"GetExitCodeProcess");
            await feed;
            var outputBytes=await stdout;var errorBytes=await stderr;
            var status=Volatile.Read(ref ended) switch{1=>Status.ResourceLimit,2=>Status.Cancelled,_=>exit==0?Status.Completed:Status.ProcessFailed};
            return new(status,exit,outputBytes,errorBytes);
        }catch{_=TerminateProcess(process,1);throw;}
    }
}
