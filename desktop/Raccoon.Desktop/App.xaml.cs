using System.Configuration;
using System.Data;
using System.Windows;

namespace Raccoon.Desktop;

/// <summary>
/// Interaction logic for App.xaml
/// </summary>
public partial class App : Application
{
    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        if (!e.Args.Contains("--dev-supervised")) return;
        _ = Task.Run(async () =>
        {
            try { using var input = Console.OpenStandardInput(); input.ReadByte(); }
            catch (System.IO.IOException) { }
            await Dispatcher.InvokeAsync(() =>
            {
                if (MainWindow is MainWindow window) window.CloseFromLauncher();
                else Shutdown();
            });
        });
    }
}

