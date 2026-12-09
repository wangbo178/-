using System.Net;
using System.Text.Json;
using System.Windows;

namespace Raccoon.Desktop;

public partial class MainWindow
{
    private const string CaptionSizeKey = "desktop.captionFontSize";
    private PersonalConfig? _captionConfig;

    private async Task LoadCaptionSize(MeetingApi api, CancellationToken ct)
    {
        try { ApplyCaptionSize(await api.PersonalSettings(ct)); }
        catch (CloudError error) when (error.Status == HttpStatusCode.NotFound) { ApplyCaptionSize(null); }
        catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
        { CaptionSettingsStatus.Text = "暂时无法读取字幕设置，当前字号继续生效。"; }
    }

    private void ApplyCaptionSize(PersonalConfig? settings)
    {
        _captionConfig = settings;
        var size = 18;
        if (settings?.Effective.TryGetValue(CaptionSizeKey, out var value) == true && value.TryGetInt32(out var parsed) && parsed is >= 12 and <= 36)
            size = parsed;
        LocalCaption.FontSize = RemoteCaption.FontSize = size;
        CaptionSettingsPanel.Visibility = settings is null ? Visibility.Collapsed : Visibility.Visible;
        CaptionSizeBox.ItemsSource ??= Enumerable.Range(12, 25).ToArray();
        CaptionSizeBox.SelectedItem = size;
        CaptionSettingsStatus.Text = settings?.Overrides.ContainsKey(CaptionSizeKey) == true ? "已使用个人字号。" : "当前沿用上级字号。";
    }

    private async void SaveCaptionSize(object sender, RoutedEventArgs e)
    {
        if (CaptionSizeBox.SelectedItem is int size) await ChangeCaptionSize(size);
    }

    private async void ResetCaptionSize(object sender, RoutedEventArgs e) => await ChangeCaptionSize(null);
    private async void ReloadCaptionSize(object sender, RoutedEventArgs e) => await CloudAction(LoadCaptionSize);

    private Task ChangeCaptionSize(int? size) => CloudAction(async (api, ct) =>
    {
        if (_captionConfig is not { } previous) return;
        var values = new Dictionary<string, JsonElement>(previous.Overrides);
        if (size is { } selected) values[CaptionSizeKey] = JsonSerializer.SerializeToElement(selected);
        else values.Remove(CaptionSizeKey);
        try { ApplyCaptionSize(await api.PublishPersonalSettings(previous.Versions, values, ct)); }
        catch (CloudError error) when (error.Status == HttpStatusCode.Conflict)
        {
            await LoadCaptionSize(api, ct);
            CaptionSettingsStatus.Text = "上级或个人配置已更新，请核对后重新保存。";
        }
    });
}
