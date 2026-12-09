using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
namespace Raccoon.Desktop;

public sealed class AgentProcess : IAsyncDisposable
{
    private Process? _process;
    private CancellationTokenSource? _lifetime;
    private Task? _readTask;
    private Task? _errorTask;
    private Task? _watchTask;
    private readonly SemaphoreSlim _sending = new(1,1);
    private string _connection = "";
    private long _sequence;
    private long _lastActivity;
    private volatile bool _connected;
    public bool IsConnected => _connected;
    public event Action<JsonElement>? Message;
    public event Action? Disconnected;
    private readonly string? _workspace;
    public AgentProcess() {}
    internal AgentProcess(string workspace) { _workspace=workspace; }
    public async Task ConnectAsync(CancellationToken ct = default)
    {
        if (_process is not null) throw new InvalidOperationException("Already started");
        var root = _workspace ?? FindRoot(); var script = Path.Combine(root,"dist","agent","host","main.js");
        if (!File.Exists(script)) throw new FileNotFoundException("Build AgentHost first");
        var bundled = Path.Combine(AppContext.BaseDirectory,"runtime","node.exe");
        var start = new ProcessStartInfo(File.Exists(bundled) ? bundled : "node") {
            WorkingDirectory=root, UseShellExecute=false, CreateNoWindow=true,
            RedirectStandardInput=true, RedirectStandardOutput=true, RedirectStandardError=true,
            StandardOutputEncoding=Encoding.UTF8, StandardErrorEncoding=Encoding.UTF8
        };
        start.ArgumentList.Add(script);
        var safe = new[] {"SystemRoot","WINDIR","PATH","TEMP","TMP"}
            .Select(k => (k,v:Environment.GetEnvironmentVariable(k))).Where(p=>p.v is not null).ToArray();
        start.Environment.Clear(); foreach (var pair in safe) start.Environment[pair.k]=pair.v!;
        ct.ThrowIfCancellationRequested();
        _process=Process.Start(start) ?? throw new InvalidOperationException("Host did not start");
        _lifetime = new CancellationTokenSource();
        var nonce=Convert.ToHexString(RandomNumberGenerator.GetBytes(24)); var connection=Guid.NewGuid().ToString();
        _connection=connection;
        _sequence=1;
        Interlocked.Exchange(ref _lastActivity,Stopwatch.GetTimestamp());
        var ready=new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _readTask=ReadMessages(_process.StandardOutput,nonce,connection,ready,_lifetime.Token);
        _errorTask=DrainErrors(_process.StandardError,_lifetime.Token);
        _watchTask=WatchHeartbeat(_process,_lifetime.Token);
        var hello=JsonSerializer.Serialize(new {protocol_version="1.0",type="hello",request_id=Guid.NewGuid().ToString(),
            session_id="",connection_id=connection,sequence=1,payload=new {nonce}});
        try {
            using var deadline=CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromSeconds(10));
            await _process.StandardInput.WriteLineAsync(hello.AsMemory(),deadline.Token);
            await _process.StandardInput.FlushAsync(deadline.Token);
            await ready.Task.WaitAsync(deadline.Token);
            if(!IsConnected||_readTask.IsCompleted||_process.HasExited)throw new EndOfStreamException();
        } catch { await DisposeAsync(); throw; }
    }
    internal async Task Send(Guid meetingId,string type,object payload,CancellationToken ct)
    {
        await _sending.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var process=_process;
            if(!IsConnected||process is null)throw new EndOfStreamException();
            var line=JsonSerializer.Serialize(new {protocol_version="1.0",type,request_id=Guid.NewGuid().ToString(),
                session_id=meetingId.ToString("D"),connection_id=_connection,sequence=_sequence+1,payload},MeetingApi.Json);
            if(Encoding.UTF8.GetByteCount(line)>1024*1024)throw new InvalidDataException();
            _sequence++;
            using var deadline=CancellationTokenSource.CreateLinkedTokenSource(ct);
            deadline.CancelAfter(TimeSpan.FromSeconds(3));
            try
            {
                await process.StandardInput.WriteLineAsync(line.AsMemory(),deadline.Token).ConfigureAwait(false);
                await process.StandardInput.FlushAsync(deadline.Token).ConfigureAwait(false);
            }
            catch
            {
                try{if(!process.HasExited)process.Kill(entireProcessTree:true);}catch(InvalidOperationException){}
                throw;
            }
        }
        finally{_sending.Release();}
    }
    private async Task ReadMessages(StreamReader reader,string nonce,string connection,TaskCompletionSource ready,CancellationToken ct)
    {
        try {
            var buffer=new char[4096]; var line=new StringBuilder(); int count; long outgoing=0;
            while ((count=await reader.ReadAsync(buffer.AsMemory(),ct))>0) {
                for(var i=0;i<count;i++) {
                    if(buffer[i]!='\n') {line.Append(buffer[i]);if(line.Length>1024*1024)throw new InvalidDataException();continue;}
                    var text=line.ToString().TrimEnd('\r');line.Clear();
                    if(Encoding.UTF8.GetByteCount(text)>1024*1024)throw new InvalidDataException();
                    using var doc=JsonDocument.Parse(text);var message=doc.RootElement;
                    if(message.GetProperty("connection_id").GetString()!=connection||message.GetProperty("sequence").GetInt64()!=++outgoing||
                      message.GetProperty("protocol_version").GetString()!="1.0")throw new InvalidDataException();
                    if(message.GetProperty("type").GetString()=="ready") {
                        if(ready.Task.IsCompleted||
                            message.GetProperty("payload").GetProperty("nonce").GetString()!=nonce)throw new InvalidDataException();
                        _connected=true;
                        ready.TrySetResult();
                    }
                    else if(!ready.Task.IsCompletedSuccessfully)throw new InvalidDataException();
                    else if(message.GetProperty("type").GetString()=="heartbeat")
                        Interlocked.Exchange(ref _lastActivity,Stopwatch.GetTimestamp());
                    else Message?.Invoke(message.Clone());
                }
            }
            ready.TrySetException(new EndOfStreamException());
        } catch(Exception e) {ready.TrySetException(e);}
        finally{
            _connected=false;
            if(!ct.IsCancellationRequested && ready.Task.IsCompletedSuccessfully)Disconnected?.Invoke();
        }
    }
    private static async Task DrainErrors(StreamReader reader,CancellationToken ct)
    {try {var buffer=new char[2048];while(await reader.ReadAsync(buffer.AsMemory(),ct)>0){}}catch(OperationCanceledException){}}
    private async Task WatchHeartbeat(Process process,CancellationToken ct)
    {
        try
        {
            while (true)
            {
                await Task.Delay(TimeSpan.FromSeconds(2),ct).ConfigureAwait(false);
                if (!IsConnected || Stopwatch.GetElapsedTime(Interlocked.Read(ref _lastActivity)) < TimeSpan.FromSeconds(16)) continue;
                try { if(!process.HasExited)process.Kill(entireProcessTree:true); }catch(InvalidOperationException){}
                return;
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) {}
    }
    private static string FindRoot()
    {
        for(var dir=new DirectoryInfo(AppContext.BaseDirectory);dir is not null;dir=dir.Parent)
            if(File.Exists(Path.Combine(dir.FullName,"Raccoon.slnx")))return dir.FullName;
        throw new DirectoryNotFoundException("Development repository not found");
    }
    public async ValueTask DisposeAsync()
    {
        var process=_process;_process=null;_connected=false;if(process is null)return;
        _lifetime?.Cancel();try {if(!process.HasExited)process.Kill(entireProcessTree:true);}catch(InvalidOperationException){}
        try {await Task.WhenAll(_readTask??Task.CompletedTask,_errorTask??Task.CompletedTask,_watchTask??Task.CompletedTask);}catch{}
        process.Dispose();_lifetime?.Dispose();_lifetime=null;
    }
    internal void StopForSmokeTest() => _process?.Kill(entireProcessTree:true);
}
