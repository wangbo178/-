using System.Windows;
namespace Raccoon.Desktop;
public partial class MainWindow : Window
{
    private readonly AgentProcess _agent = new();
    private readonly CancellationTokenSource _hostLifetime = new();
    private readonly SemaphoreSlim _hostGate = new(1, 1);
    private Task<bool>? _recovery;
    private int _hostConnections;
    private int _consecutiveRestarts;
    private long _connectedAt;
    public MainWindow() {
        InitializeComponent();
        _agent.Message+=OnAgentMessage;
        _agent.Disconnected+=OnAgentDisconnected;
        SourceInitialized += (_, _) => InitializePrivacy();
        Activated += (_, _) => RecheckProtection();
    }
    private async void OnLoaded(object sender, RoutedEventArgs e) {
        if (Environment.GetCommandLineArgs().Contains("--smoke-test")) {
            var result = TestPrivacy() && await ConnectAsync();
            if (result)
            {
                _agent.StopForSmokeTest();
                using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(12));
                try
                {
                    while (_hostConnections < 2) await Task.Delay(25, deadline.Token);
                    result = _agent.IsConnected;
                }
                catch (OperationCanceledException) { result = false; }
            }
            _closing = true;
            _hostLifetime.Cancel();
            await DisposeHost();
            Application.Current.Shutdown(result ? 0 : 1);
            return;
        }
        await ConnectAsync();
    }
    private async void ConnectHost(object sender, RoutedEventArgs e)
    {
        if (_recovery is { IsCompleted: false }) return;
        _consecutiveRestarts = 0;
        await ConnectAsync();
    }
    private async Task<bool> ConnectAsync() {
        await _hostGate.WaitAsync();
        try
        {
            if (_closing) return false;
            if (_agent.IsConnected) return true;
            ConnectButton.IsEnabled = false;
            HostStatus.Text = "正在启动并校验握手…";
            await _agent.DisposeAsync();
            await _agent.ConnectAsync(_hostLifetime.Token);
            _hostConnections++;
            _connectedAt = System.Diagnostics.Stopwatch.GetTimestamp();
            HostStatus.Text = "已连接 · 协议 1.0";
            Detail.Text = "Node.js 宿主已连接。实时转写由会议记录页控制。";
            return true;
        }
        catch
        {
            if (!_closing)
            {
                HostStatus.Text = "连接失败";
                Detail.Text = "请确认 Node.js 可用，并执行 npm run build 后重试。";
            }
            return false;
        }
        finally
        {
            ConnectButton.IsEnabled = !_closing && !_agent.IsConnected && _recovery?.IsCompleted != false;
            _hostGate.Release();
        }
    }
    private async Task<bool> RecoverAgent()
    {
        if (_closing) return false;
        ConnectButton.IsEnabled = false;
        HostStatus.Text = "Agent 连接中断，正在恢复";
        try
        {
            await StopInsights("Agent 已断开。请在连接恢复后按需重新开启分析。");
            if (System.Diagnostics.Stopwatch.GetElapsedTime(_connectedAt) >= TimeSpan.FromMinutes(1))
                _consecutiveRestarts = 0;
            while (_consecutiveRestarts < 3)
            {
                await Task.Delay(TimeSpan.FromSeconds(1 << _consecutiveRestarts++), _hostLifetime.Token);
                if (await ConnectAsync()) return true;
            }
            if (!_closing) HostStatus.Text = "Agent 未能恢复，可手动重新连接";
            return false;
        }
        catch (OperationCanceledException) when (_closing) { return false; }
        finally { ConnectButton.IsEnabled = !_closing && !_agent.IsConnected; }
    }
    private async Task DisposeHost()
    {
        await _hostGate.WaitAsync();
        try { await _agent.DisposeAsync(); }
        finally { _hostGate.Release(); }
    }
    private async void OnClosed(object? sender, EventArgs e) {
        _privacy?.Dispose();
        if (_closing) return;
        _closing = true;
        _hostLifetime.Cancel();
        var host = DisposeHost();
        try
        {
            await StopInsights("");
            await CloseTranscription();
            await Task.WhenAll(CloseCloud(), CloseAudio(), host, _recovery ?? Task.CompletedTask);
        }
        finally { Application.Current.Shutdown(); }
    }
}
