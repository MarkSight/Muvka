using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class PortableWindowsLauncher
{
    private const string ReadyPrefix = "MARKARTLAND_READY ";
    private const int ErrorSummaryLimit = 4096;

    [STAThread]
    private static int Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        string root = AppDomain.CurrentDomain.BaseDirectory;
        string nodePath = Path.Combine(root, "runtime", "node.exe");
        string bootPath = Path.Combine(root, "runtime", "boot.cjs");
        if (!File.Exists(nodePath) || !File.Exists(bootPath))
        {
            ShowError(
                "PORTABLE_COMPONENT_MISSING",
                "运行组件不完整，请重新复制完整的 MarkArtLand 文件夹。"
            );
            return 2;
        }

        using (ManualResetEvent ready = new ManualResetEvent(false))
        using (ManualResetEvent exited = new ManualResetEvent(false))
        using (Process process = new Process())
        {
            StringBuilder errors = new StringBuilder();
            object errorLock = new object();
            process.StartInfo = new ProcessStartInfo
            {
                FileName = nodePath,
                Arguments = Quote(bootPath),
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            process.EnableRaisingEvents = true;
            process.OutputDataReceived += delegate(object sender, DataReceivedEventArgs args)
            {
                if (args.Data != null && args.Data.StartsWith(ReadyPrefix, StringComparison.Ordinal))
                {
                    ready.Set();
                }
            };
            process.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs args)
            {
                if (String.IsNullOrWhiteSpace(args.Data)) return;
                lock (errorLock)
                {
                    if (errors.Length >= ErrorSummaryLimit) return;
                    if (errors.Length > 0) errors.AppendLine();
                    int remaining = ErrorSummaryLimit - errors.Length;
                    errors.Append(args.Data.Substring(0, Math.Min(args.Data.Length, remaining)));
                }
            };
            process.Exited += delegate { exited.Set(); };

            try
            {
                if (!process.Start())
                {
                    ShowError("PORTABLE_LAUNCH_FAILED", "无法启动内置运行组件。");
                    return 3;
                }
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();
            }
            catch (Exception error)
            {
                ShowError("PORTABLE_LAUNCH_FAILED", SafeMessage(error.Message));
                return 3;
            }

            int signal = WaitHandle.WaitAny(new WaitHandle[] { ready, exited });
            if (signal == 0 || ready.WaitOne(250)) return 0;

            process.WaitForExit();
            string detail;
            lock (errorLock)
            {
                detail = errors.ToString().Trim();
            }
            if (detail.Length == 0) detail = "内置服务在准备完成前退出。";
            ShowError("PORTABLE_START_FAILED", detail);
            return process.ExitCode == 0 ? 4 : process.ExitCode;
        }
    }

    private static string Quote(string value)
    {
        return "\"" + value.Replace("\"", "\\\"") + "\"";
    }

    private static string SafeMessage(string value)
    {
        if (String.IsNullOrWhiteSpace(value)) return "未知启动错误。";
        return value.Length <= ErrorSummaryLimit ? value : value.Substring(0, ErrorSummaryLimit);
    }

    private static void ShowError(string code, string detail)
    {
        MessageBox.Show(
            "[" + code + "] " + detail,
            "MarkArtLand",
            MessageBoxButtons.OK,
            MessageBoxIcon.Error
        );
    }
}
