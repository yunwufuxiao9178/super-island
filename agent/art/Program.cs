// island-art: reads the Windows SMTC thumbnail for the current media session and
// writes it as a data URL into .bridge/art.json (so the PowerShell sidecar can stay
// on 5.1 without WinRT stream interop).
using System;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading;
using Windows.Media.Control;
using Windows.Storage.Streams;

internal static class Program
{
    private static string _bridge;
    private static readonly StringBuilder Sb = new();

    private static async Task<int> Main(string[] args)
    {
        _bridge = args.Length > 0
            ? args[0]
            : Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", ".bridge"));
        Directory.CreateDirectory(_bridge);

        string stopFlag = Path.Combine(_bridge, "stop.flag");
        string outFile = Path.Combine(_bridge, "art.json");
        string lastKey = "";
        long lastWrite = 0;

        while (true)
        {
            if (File.Exists(stopFlag)) return 0;
            try
            {
                var mgr = await GlobalSystemMediaTransportControlsSessionManager.RequestAsync();
                var session = PickSession(mgr);
                if (session != null)
                {
                    var props = await session.TryGetMediaPropertiesAsync();
                    if (props != null && !string.IsNullOrWhiteSpace(props.Title))
                    {
                        string key = props.Title + "|" + props.Artist;
                        if (key != lastKey && props.Thumbnail != null)
                        {
                            string dataUrl = await ReadThumbnail(props.Thumbnail);
                            if (!string.IsNullOrEmpty(dataUrl))
                            {
                                WriteAtomic(outFile, key, props.Title, props.Artist, dataUrl);
                                lastKey = key;
                                lastWrite = DateTime.UtcNow.Ticks;
                            }
                        }
                        else if (key == lastKey && DateTime.UtcNow.Ticks - lastWrite > TimeSpan.TicksPerMinute * 5)
                        {
                            // re-assert every 5 minutes so the renderer recovers after a reload
                            lastWrite = DateTime.UtcNow.Ticks;
                            var fi = new FileInfo(outFile);
                            if (fi.Exists) fi.LastWriteTimeUtc = DateTime.UtcNow;
                        }
                    }
                }
            }
            catch
            {
                // media session may be transiently unavailable
            }
            Thread.Sleep(1200);
        }
    }

    private static GlobalSystemMediaTransportControlsSession PickSession(
        GlobalSystemMediaTransportControlsSessionManager mgr)
    {
        var sessions = mgr.GetSessions();
        string[] prefer = { "applemusic", "spotify", "cloudmusic", "qqmusic", "musicbee", "foobar", "vlc" };
        foreach (var s in sessions)
        {
            string id = (s.SourceAppUserModelId ?? "").ToLowerInvariant();
            foreach (var p in prefer)
            {
                if (id.Contains(p)) return s;
            }
        }
        var cur = mgr.GetCurrentSession();
        if (cur != null)
        {
            string id = (cur.SourceAppUserModelId ?? "").ToLowerInvariant();
            if (!id.Contains("electron") && !id.Contains("deepseek")) return cur;
        }
        return null;
    }

    private static async Task<string> ReadThumbnail(IRandomAccessStreamReference reference)
    {
        try
        {
            using var stream = await reference.OpenReadAsync();
            if (stream == null || stream.Size == 0) return null;
            uint size = (uint)stream.Size;
            var reader = new DataReader(stream);
            await reader.LoadAsync(size);
            var bytes = new byte[size];
            reader.ReadBytes(bytes);
            reader.Dispose();

            string mime = "image/jpeg";
            if (bytes.Length > 4 && bytes[0] == 0x89 && bytes[1] == 0x50) mime = "image/png";
            return "data:" + mime + ";base64," + Convert.ToBase64String(bytes);
        }
        catch
        {
            return null;
        }
    }

    private static void WriteAtomic(string file, string key, string title, string artist, string dataUrl)
    {
        Sb.Clear();
        using (var ms = new MemoryStream())
        {
            using (var w = new Utf8JsonWriter(ms))
            {
                w.WriteStartObject();
                w.WriteString("key", key);
                w.WriteString("title", title);
                w.WriteString("artist", artist);
                w.WriteString("data", dataUrl);
                w.WriteEndObject();
            }
            File.WriteAllBytes(file + ".tmp", ms.ToArray());
        }
        File.Move(file + ".tmp", file, true);
    }
}
