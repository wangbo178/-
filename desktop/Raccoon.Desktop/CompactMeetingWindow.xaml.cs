using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Interop;

namespace Raccoon.Desktop;

internal partial class CompactMeetingWindow : Window
{
    private readonly Action _hideAll;
    internal CompactMeetingWindow(MainWindow owner, TextBlock local, TextBlock remote, TextBox suggestion, Action hideAll,
        Action protectionLost)
    {
        InitializeComponent();
        Owner = owner;
        _hideAll = hideAll;
        Link(LocalLine, local);
        Link(RemoteLine, remote);
        Link(SuggestionLine, suggestion);
        SourceInitialized += (_, _) =>
        {
            if (HwndSource.FromHwnd(new WindowInteropHelper(this).Handle) is { } source)
                source.AddHook(CheckDisplayMessage);
        };
        nint CheckDisplayMessage(nint handle, int msg, nint wParam, nint lParam, ref bool handled)
        {
            if (msg is WindowPrivacy.DisplayChange or WindowPrivacy.DpiChange && IsVisible &&
                !WindowPrivacy.CheckProtection(handle)) protectionLost();
            return 0;
        }
    }

    private static void Link(TextBlock target, FrameworkElement source) =>
        target.SetBinding(TextBlock.TextProperty, new System.Windows.Data.Binding("Text") { Source = source });

    internal bool ShowProtected()
    {
        var handle = new WindowInteropHelper(this).EnsureHandle();
        if (!WindowPrivacy.CheckProtection(handle)) return false;
        ProtectedContent.Visibility = Visibility.Visible;
        Show();
        return IsVisible;
    }

    internal void HideProtected()
    {
        ProtectedContent.Visibility = Visibility.Collapsed;
        if (IsVisible) Hide();
    }

    internal bool Recheck() => !IsVisible || WindowPrivacy.CheckProtection(new WindowInteropHelper(this).Handle);
    private void HidePrivate(object sender, RoutedEventArgs e) => _hideAll();
    private void TogglePin(object sender, RoutedEventArgs e) => Topmost = ((CheckBox)sender).IsChecked == true;
    private void Smaller(object sender, RoutedEventArgs e) => ChangeFont(-2);
    private void Larger(object sender, RoutedEventArgs e) => ChangeFont(2);
    private void ChangeFont(int step) => TextElement.SetFontSize(Reading, Math.Clamp(TextElement.GetFontSize(Reading) + step, 12, 28));
}
