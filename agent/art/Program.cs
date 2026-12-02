// island-art: reads the Windows SMTC thumbnail for the current media session and
// writes it as a data URL into .bridge/art.json. The release executable targets
// .NET Framework 4.8 so Windows 10 1809+ needs no separate .NET runtime install.
using System;
using System.IO;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Threading;
using System.Threading.Tasks;
using Windows.Foundation;
using Windows.Media.Control;
using Windows.Storage.Streams;

[DataContract]
internal sealed class ArtPayload
{
    [DataMember(Name = "key")] public string Key { get; set; }
    [DataMember(Name = "title")] public string Title { get; set; }
    [DataMember(Name = "artist")] public string Artist { get; set; }
    [DataMember(Name = "album")] public string Album { get; set; }
    [DataMember(Name = "data")] public string Data { get; set; }
}

internal static class Program
{
    private static string _bridge;

    private static int Main(string[] args)
    {
        return Run(args);
    }

    private static T Await<T>(IAsyncOperation<T> operation)
    {
        return WindowsRuntimeSystemExtensions.AsTask<T>(operation).GetAwaiter().GetResult();
    }

    private static int Run(string[] args)
    {
        _bridge = args.Length > 0
            ? args[0]
            : Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", ".bridge"));
        Directory.CreateDirectory(_bridge);

        string stopFlag = Path.Combine(_bridge, "stop.flag");
        string outFile = Path.Combine(_bridge, "art.json");
        string lastKey = "";
        long lastWrite = 0;
        GlobalSystemMediaTransportControlsSessionManager mgr = null;

        while (true)
        {
            if (File.Exists(stopFlag)) return 0;
            try
            {
                if (mgr == null) mgr = Await(GlobalSystemMediaTransportControlsSessionManager.RequestAsync());
                var session = PickSession(mgr);
                if (session != null)
                {
                    var props = Await(session.TryGetMediaPropertiesAsync());
                    if (props != null && !string.IsNullOrWhiteSpace(props.Title))
                    {
                        string key = props.Title + "|" + props.Artist + "|" + props.AlbumTitle;
                        if (key != lastKey && props.Thumbnail != null)
                        {
                            string dataUrl = ReadThumbnail(props.Thumbnail);
                            if (!string.IsNullOrEmpty(dataUrl))
                            {
                                WriteAtomic(outFile, new ArtPayload
                                {
                                    Key = key,
                                    Title = props.Title,
                                    Artist = props.Artist,
                                    Album = props.AlbumTitle,
                                    Data = dataUrl
                                });
                                lastKey = key;
                                lastWrite = DateTime.UtcNow.Ticks;
                            }
                        }
                        else if (key == lastKey && DateTime.UtcNow.Ticks - lastWrite > TimeSpan.TicksPerMinute * 5)
                        {
                            // Re-assert every 5 minutes as a fallback for a renderer/main restart.
                            lastWrite = DateTime.UtcNow.Ticks;
                            var fi = new FileInfo(outFile);
                            if (fi.Exists) fi.LastWriteTimeUtc = DateTime.UtcNow;
                        }
                    }
                }
            }
            catch
            {
                // A player or SMTC session may disappear between calls. Recreate the
                // manager on the next pass instead of accumulating dead sessions.
                mgr = null;
            }
            Thread.Sleep(1500);
        }
    }

    private static GlobalSystemMediaTransportControlsSession PickSession(
        GlobalSystemMediaTransportControlsSessionManager mgr)
    {
        var sessions = mgr.GetSessions();
        string[] prefer = { "applemusic", "spotify", "cloudmusic", "qqmusic", "musicbee", "foobar", "vlc", "potplayer", "zune" };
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

    private static string ReadThumbnail(IRandomAccessStreamReference reference)
    {
        try
        {
            using (var stream = Await(reference.OpenReadAsync()))
            {
                if (stream == null || stream.Size == 0 || stream.Size > 8 * 1024 * 1024) return null;
                uint size = (uint)stream.Size;
                using (var reader = new DataReader(stream))
                {
                    Await(reader.LoadAsync(size));
                    var bytes = new byte[size];
                    reader.ReadBytes(bytes);

                    string mime = "image/jpeg";
                    if (bytes.Length > 4 && bytes[0] == 0x89 && bytes[1] == 0x50) mime = "image/png";
                    else if (bytes.Length > 12 && bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[8] == 0x57 && bytes[9] == 0x45) mime = "image/webp";
                    else if (bytes.Length > 6 && bytes[0] == 0x47 && bytes[1] == 0x49 && bytes[2] == 0x46) mime = "image/gif";
                    return "data:" + mime + ";base64," + Convert.ToBase64String(bytes);
                }
            }
        }
        catch
        {
            return null;
        }
    }

    private static void WriteAtomic(string file, ArtPayload payload)
    {
        string tmp = file + ".tmp";
        using (var ms = new MemoryStream())
        {
            var serializer = new DataContractJsonSerializer(typeof(ArtPayload));
            serializer.WriteObject(ms, payload);
            File.WriteAllBytes(tmp, ms.ToArray());
        }
        try
        {
            if (File.Exists(file)) File.Replace(tmp, file, null);
            else File.Move(tmp, file);
        }
        catch
        {
            // File.Replace is unavailable on a few unusual filesystems; the bridge
            // reader ignores partial JSON and retries on the next change.
            File.Copy(tmp, file, true);
            File.Delete(tmp);
        }
    }
}
