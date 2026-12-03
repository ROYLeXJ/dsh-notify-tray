// Windows launches this program for this plugin's notification protocol.
// The argument can only name a one-time ticket already issued by the plugin.
using System;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;

internal static class ToastActivator {
    private static readonly Regex Ticket = new Regex(
        @"\Adsh-notify-tray://click/([0-9a-f]{32})/([0-9a-f]{32})\z",
        RegexOptions.CultureInvariant);

    [STAThread]
    public static void Main(string[] args) {
        if (args.Length != 1) return;
        Match match = Ticket.Match(args[0]);
        if (!match.Success) return;
        string ticket = Path.Combine(AppDomain.CurrentDomain.BaseDirectory,
            match.Groups[1].Value, match.Groups[2].Value);
        try {
            string[] record = File.ReadAllLines(ticket + ".pending");
            if (record.Length != 2) return;
            Uri target;
            if (record[0] != "dsh://open" && (!Uri.TryCreate(record[0], UriKind.Absolute, out target) ||
                (target.Scheme != "https" && target.Scheme != "http"))) return;
            // Move first: duplicate activations lose the race, and a cold-started
            // UI can read the click as soon as its first poll arrives.
            File.Move(ticket + ".pending", ticket + ".clicked");
            Process.Start(new ProcessStartInfo(record[0]) { UseShellExecute = true });
        } catch (IOException) { /* expired or already consumed */ }
          catch (System.ComponentModel.Win32Exception) { /* DSH can consume the click on its next poll */ }
    }
}
