using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Raccoon.ExecutionHost;

// Commands reference approved in-memory objects. The client cannot supply paths or open arbitrary endpoints.
internal sealed class TaskResourceBroker : IAsyncDisposable
{
    private const int MaxRequest=8*1024,MaxResource=4096,MaxRequests=8;
    private readonly string _task=Guid.NewGuid().ToString("N"),_nonce=Key(),_read=Key(),_write=Key();
    private readonly string _name="LOCAL\\raccoon-task-"+Guid.NewGuid().ToString("N");
    private readonly byte[] _approved;
    private byte[]? _written;
    private readonly NamedPipeServerStream _pipe;
    private readonly NamedPipeClientStream _client;
    private readonly CancellationTokenSource _stop=new();
    private readonly Task _work;
    private int _disposed;
    internal byte[]? Written=>Volatile.Read(ref _written)?.ToArray();
    private static string Key()=>Convert.ToHexString(RandomNumberGenerator.GetBytes(24)).ToLowerInvariant();

    internal TaskResourceBroker(SecurityIdentifier appContainer,byte[] approved)
    {
        _approved=approved.Length<=MaxResource?approved.ToArray():throw new ArgumentOutOfRangeException(nameof(approved));
        using var identity=WindowsIdentity.GetCurrent();
        var acl=new PipeSecurity();acl.SetAccessRuleProtection(true,false);
        acl.AddAccessRule(new PipeAccessRule(identity.User!,PipeAccessRights.FullControl,AccessControlType.Allow));
        acl.AddAccessRule(new PipeAccessRule(appContainer,PipeAccessRights.ReadWrite|PipeAccessRights.Synchronize,AccessControlType.Allow));
        _pipe=Create(acl);
        _work=Loop(_stop.Token);
        _client=new NamedPipeClientStream(".",_name,PipeDirection.InOut,PipeOptions.None,TokenImpersonationLevel.Anonymous,HandleInheritability.Inheritable);
        try{_client.Connect(1200);}catch{_client.Dispose();_stop.Cancel();_pipe.Dispose();CryptographicOperations.ZeroMemory(_approved);throw;}
    }
    [StructLayout(LayoutKind.Sequential)] private struct SecurityAttributes { public int Length;public IntPtr SecurityDescriptor;public int Inherit; }
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    private static extern SafePipeHandle CreateNamedPipeW(string name,uint openMode,uint pipeMode,uint instances,uint outSize,uint inSize,
        uint timeout,ref SecurityAttributes attributes);
    private NamedPipeServerStream Create(PipeSecurity acl)
    {
        var descriptor=acl.GetSecurityDescriptorBinaryForm();var address=Marshal.AllocHGlobal(descriptor.Length);
        try{
            Marshal.Copy(descriptor,0,address,descriptor.Length);
            var attrs=new SecurityAttributes{Length=Marshal.SizeOf<SecurityAttributes>(),SecurityDescriptor=address};
            const uint duplex=3,overlapped=0x40000000,firstInstance=0x00080000,rejectRemote=8;
            var handle=CreateNamedPipeW(@"\\.\pipe\"+_name,duplex|overlapped|firstInstance,rejectRemote,1,MaxRequest,MaxRequest,0,ref attrs);
            if(handle.IsInvalid){var error=Marshal.GetLastWin32Error();handle.Dispose();throw new System.ComponentModel.Win32Exception(error,"CreateTaskPipe");}
            return new NamedPipeServerStream(PipeDirection.InOut,true,false,handle);
        }finally{Marshal.FreeHGlobal(address);}
    }

    internal IntPtr ClientHandle=>_client.SafePipeHandle.DangerousGetHandle();
    internal void ReleaseParentClient()=>_client.Dispose();
    internal byte[] Handshake()=>Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new {pipeHandle=ClientHandle.ToInt64(),taskId=_task,nonce=_nonce,
        readHandle=_read,writeHandle=_write})+"\n");

    private async Task Loop(CancellationToken ct)
    {
        try{
            await _pipe.WaitForConnectionAsync(ct);
            var buffer=new byte[MaxRequest];var one=new byte[1];
            for(int used=0,requests=0;requests<MaxRequests;){
                if(await _pipe.ReadAsync(one,ct)==0)return;
                if(one[0]!=10){if(used==buffer.Length)return;buffer[used++]=one[0];continue;}
                var answer=Respond(buffer.AsMemory(0,used));
                Array.Clear(buffer,0,used);used=0;requests++;
                await _pipe.WriteAsync(answer,ct);
            }
        }catch(OperationCanceledException) when(ct.IsCancellationRequested){}
        catch(ObjectDisposedException) when(ct.IsCancellationRequested){}
        catch(IOException){}
    }
    private static byte[] Encode(object obj)=>Encoding.UTF8.GetBytes(JsonSerializer.Serialize(obj)+"\n");
    private static byte[] Deny()=>Encode(new{ok=false,code="RESOURCE_DENIED"});
    private static string? String(JsonElement obj,string name)=>obj.TryGetProperty(name,out var v)&&v.ValueKind==JsonValueKind.String?v.GetString():null;
    private static bool Same(string? left,string right)=>left is not null&&left.Length==right.Length&&
        CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(left),Encoding.UTF8.GetBytes(right));
    private byte[] Respond(ReadOnlyMemory<byte> request)
    {
        try{
            using var doc=JsonDocument.Parse(request,new JsonDocumentOptions{MaxDepth=3});var root=doc.RootElement;
            if(root.ValueKind!=JsonValueKind.Object)return Deny();
            var fields=new HashSet<string>(StringComparer.Ordinal);
            foreach(var pair in root.EnumerateObject())if(!fields.Add(pair.Name)||pair.Name is not ("taskId" or "nonce" or "handle" or "op" or "value"))return Deny();
            if(!Same(String(root,"taskId"),_task)||!Same(String(root,"nonce"),_nonce))return Deny();
            var op=String(root,"op");var handle=String(root,"handle");
            if(op=="read"&&fields.Count==4&&Same(handle,_read))return Encode(new{ok=true,value=Convert.ToBase64String(_approved)});
            if(op=="write"&&fields.Count==5&&Same(handle,_write)&&String(root,"value") is { } value&&value.Length<=((MaxResource+2)/3)*4){
                var bytes=Convert.FromBase64String(value);
                if(bytes.Length<=MaxResource&&Interlocked.CompareExchange(ref _written,bytes,null) is null)return Encode(new{ok=true});
                CryptographicOperations.ZeroMemory(bytes);
            }
        }catch(JsonException){}catch(FormatException){}
        return Deny();
    }

    public async ValueTask DisposeAsync()
    {
        if(Interlocked.Exchange(ref _disposed,1)!=0)return;
        _stop.Cancel();_client.Dispose();_pipe.Dispose();await _work;_stop.Dispose();
        CryptographicOperations.ZeroMemory(_approved);if(_written is not null)CryptographicOperations.ZeroMemory(_written);
    }
}
