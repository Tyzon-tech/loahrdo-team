using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("LOA Excel Connector Setup")]
[assembly: AssemblyDescription("Lyceum of Alabang HRDO Excel Attendance Connector Installer")]
[assembly: AssemblyCompany("Lyceum of Alabang")]
[assembly: AssemblyProduct("LOA Excel Connector")]
[assembly: AssemblyVersion("2.1.2.0")]
[assembly: AssemblyFileVersion("2.1.2.0")]

namespace LoaExcelConnectorSetup
{
    static class Program
    {
        const string AppVersion = "2.1.2";
        const string PayloadResource = "LOA-Excel-Connector.zip";
        const string UninstallRegPath = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\LOAExcelConnector";

        [STAThread]
        static int Main(string[] args)
        {
            bool silent = false;
            bool uninstall = false;
            foreach (string arg in args)
            {
                string a = arg.Trim().ToLowerInvariant();
                if (a == "/silent" || a == "/s" || a == "--silent" || a == "/quiet" || a == "/q") silent = true;
                if (a == "/uninstall" || a == "--uninstall" || a == "/u") uninstall = true;
            }

            if (silent)
            {
                try
                {
                    if (uninstall)
                    {
                        RunUninstall(null);
                    }
                    else
                    {
                        string excelPath = DetectExcelDesktop();
                        if (excelPath == null)
                        {
                            Console.Error.WriteLine("Microsoft Excel Desktop was not found on this computer.");
                            return 2;
                        }
                        RunInstall(null);
                    }
                    return 0;
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine(ex.Message);
                    return 1;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm(uninstall));
            return 0;
        }

        internal static string InstallRoot
        {
            get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LOA", "excel-connector"); }
        }

        internal static string InstalledVersion()
        {
            string verFile = Path.Combine(InstallRoot, "app", "scripts", "connector-version.txt");
            if (!File.Exists(verFile))
            {
                string startup = Path.Combine(InstallRoot, "app", "scripts", "attendance-workbook-desktop-startup.ps1");
                return File.Exists(startup) ? "installed" : null;
            }
            try { return File.ReadAllText(verFile).Trim(); }
            catch { return "installed"; }
        }

        internal static string DetectExcelDesktop()
        {
            string[] appPathKeys = new[]
            {
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\excel.exe",
                @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\excel.exe"
            };
            foreach (RegistryKey root in new[] { Registry.LocalMachine, Registry.CurrentUser })
            {
                foreach (string sub in appPathKeys)
                {
                    try
                    {
                        using (RegistryKey key = root.OpenSubKey(sub))
                        {
                            if (key == null) continue;
                            string val = key.GetValue(null) as string;
                            if (!string.IsNullOrWhiteSpace(val))
                            {
                                string cleaned = val.Trim().Trim('"');
                                if (File.Exists(cleaned)) return cleaned;
                            }
                        }
                    }
                    catch { }
                }
            }
            string[] officeCandidates = new[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft Office\root\Office16\EXCEL.EXE"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft Office\root\Office16\EXCEL.EXE"),
            };
            foreach (string candidate in officeCandidates)
            {
                if (!string.IsNullOrWhiteSpace(candidate) && File.Exists(candidate)) return candidate;
            }
            return null;
        }

        internal static void RunInstall(Action<string, int> report)
        {
            if (report != null) report("Checking Microsoft Excel Desktop...", 15);
            string excelPath = DetectExcelDesktop();
            if (excelPath == null)
            {
                throw new InvalidOperationException(
                    "Microsoft Excel Desktop was not found on this computer. Please ask IT to install Microsoft Excel Desktop (2016 or newer) first.");
            }

            string tempDir = Path.Combine(Path.GetTempPath(), "loa-excel-setup-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempDir);
            try
            {
                if (report != null) report("Extracting LOA Excel Connector files...", 35);
                string zipPath = Path.Combine(tempDir, PayloadResource);
                using (Stream res = Assembly.GetExecutingAssembly().GetManifestResourceStream(PayloadResource))
                {
                    if (res == null) throw new InvalidOperationException("Installer package payload is missing.");
                    using (FileStream fs = File.Create(zipPath))
                    {
                        res.CopyTo(fs);
                    }
                }
                string extractDir = Path.Combine(tempDir, "pkg");
                ZipFile.ExtractToDirectory(zipPath, extractDir);

                string startupScript = Path.Combine(extractDir, "scripts", "attendance-workbook-desktop-startup.ps1");
                if (!File.Exists(startupScript))
                {
                    throw new InvalidOperationException("Installer script payload is incomplete.");
                }

                if (report != null) report("Installing connector, runtime, and Windows startup task...", 60);
                string output;
                int code = RunPowerShell(
                    "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File \"" + startupScript + "\" -InstallWorkstation -Silent",
                    out output);
                if (code != 0)
                {
                    string msg = string.IsNullOrWhiteSpace(output)
                        ? "Installation could not complete (exit code " + code + ")."
                        : output.Trim();
                    throw new InvalidOperationException(msg);
                }

                if (report != null) report("Registering Windows Apps & Features entry...", 90);
                RegisterUninstallEntry();

                if (report != null) report("LOA Excel Connector v" + AppVersion + " is installed and ready.", 100);
            }
            finally
            {
                try { Directory.Delete(tempDir, true); } catch { }
            }
        }

        internal static void RunUninstall(Action<string, int> report)
        {
            if (report != null) report("Removing LOA Excel Connector...", 40);
            string installedScript = Path.Combine(InstallRoot, "app", "scripts", "attendance-workbook-desktop-startup.ps1");
            if (File.Exists(installedScript))
            {
                string output;
                int code = RunPowerShell(
                    "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File \"" + installedScript + "\" -UninstallWorkstation",
                    out output);
                if (code != 0 && !string.IsNullOrWhiteSpace(output))
                {
                    throw new InvalidOperationException(output.Trim());
                }
            }
            try { Registry.CurrentUser.DeleteSubKeyTree(UninstallRegPath, false); } catch { }
            if (report != null) report("LOA Excel Connector was removed. Saved workbooks were preserved.", 100);
        }

        private static void RegisterUninstallEntry()
        {
            string installedScript = Path.Combine(InstallRoot, "app", "scripts", "attendance-workbook-desktop-startup.ps1");
            string psExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), @"WindowsPowerShell\v1.0\powershell.exe");
            using (RegistryKey key = Registry.CurrentUser.CreateSubKey(UninstallRegPath))
            {
                if (key == null) return;
                key.SetValue("DisplayName", "LOA Excel Connector");
                key.SetValue("DisplayVersion", AppVersion);
                key.SetValue("Publisher", "Lyceum of Alabang");
                key.SetValue("InstallLocation", InstallRoot);
                key.SetValue("UninstallString", "\"" + psExe + "\" -NoProfile -ExecutionPolicy RemoteSigned -File \"" + installedScript + "\" -UninstallWorkstation");
                key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
            }
        }

        private static int RunPowerShell(string arguments, out string combinedOutput)
        {
            string psExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), @"WindowsPowerShell\v1.0\powershell.exe");
            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = psExe,
                Arguments = arguments,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            using (Process proc = Process.Start(psi))
            {
                string stdout = proc.StandardOutput.ReadToEnd();
                string stderr = proc.StandardError.ReadToEnd();
                proc.WaitForExit();
                combinedOutput = string.IsNullOrWhiteSpace(stderr) ? stdout : (stdout + Environment.NewLine + stderr).Trim();
                return proc.ExitCode;
            }
        }
    }

    sealed class SetupForm : Form
    {
        private readonly bool _uninstallMode;
        private readonly Label _statusLabel;
        private readonly ProgressBar _progress;
        private readonly Button _primaryBtn;
        private readonly Button _closeBtn;

        public SetupForm(bool uninstallMode)
        {
            _uninstallMode = uninstallMode;
            string existing = Program.InstalledVersion();
            string excelPath = Program.DetectExcelDesktop();

            Text = "LOA Excel Connector Setup";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(470, 265);
            BackColor = Color.White;
            Font = new Font("Segoe UI", 9.5f);

            Panel header = new Panel
            {
                Dock = DockStyle.Top,
                Height = 68,
                BackColor = Color.FromArgb(24, 52, 92),
                Padding = new Padding(18, 12, 18, 12)
            };
            Label title = new Label
            {
                Text = "Lyceum of Alabang · HRDO",
                ForeColor = Color.FromArgb(200, 218, 240),
                Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                AutoSize = true,
                Location = new Point(18, 12)
            };
            Label subtitle = new Label
            {
                Text = _uninstallMode
                    ? "Uninstall LOA Excel Connector"
                    : (existing != null ? "Update LOA Excel Connector (v2.1.2)" : "Install LOA Excel Connector (v2.1.2)"),
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 12.5f, FontStyle.Bold),
                AutoSize = true,
                Location = new Point(18, 30)
            };
            header.Controls.Add(title);
            header.Controls.Add(subtitle);

            string bodyText;
            if (_uninstallMode)
            {
                bodyText = "This will remove the LOA Excel Connector background service and protocol handler. Your saved workbooks and recovery copies will be kept.";
            }
            else if (excelPath == null)
            {
                bodyText = "Microsoft Excel Desktop was not detected on this computer. Please install Microsoft Excel Desktop (2016 or newer) before setting up the connector.";
            }
            else if (existing != null)
            {
                bodyText = "LOA Excel Connector (" + existing + ") is already installed. Updating preserves your workstation authorization and any pending workbook changes.";
            }
            else
            {
                bodyText = "Microsoft Excel Desktop detected. Click Install to set up automatic Excel attendance synchronization for this Windows account.";
            }

            Label desc = new Label
            {
                Text = bodyText,
                Location = new Point(20, 84),
                Size = new Size(430, 56),
                ForeColor = Color.FromArgb(45, 55, 72)
            };

            _statusLabel = new Label
            {
                Text = excelPath != null && !_uninstallMode
                    ? "Ready to " + (existing != null ? "update." : "install.")
                    : (_uninstallMode ? "Ready to uninstall." : "Microsoft Excel Desktop required."),
                Location = new Point(20, 148),
                Size = new Size(430, 24),
                ForeColor = Color.FromArgb(74, 85, 104),
                Font = new Font("Segoe UI", 9f)
            };

            _progress = new ProgressBar
            {
                Location = new Point(20, 174),
                Size = new Size(430, 18),
                Minimum = 0,
                Maximum = 100,
                Value = 0
            };

            _primaryBtn = new Button
            {
                Text = _uninstallMode ? "Uninstall" : (existing != null ? "Update" : "Install"),
                Location = new Point(258, 212),
                Size = new Size(96, 32),
                BackColor = Color.FromArgb(24, 52, 92),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Enabled = _uninstallMode || excelPath != null
            };
            _primaryBtn.FlatAppearance.BorderSize = 0;
            _primaryBtn.Click += OnPrimaryClick;

            _closeBtn = new Button
            {
                Text = "Close",
                Location = new Point(362, 212),
                Size = new Size(88, 32),
                FlatStyle = FlatStyle.System
            };
            _closeBtn.Click += (s, e) => Close();

            Controls.Add(header);
            Controls.Add(desc);
            Controls.Add(_statusLabel);
            Controls.Add(_progress);
            Controls.Add(_primaryBtn);
            Controls.Add(_closeBtn);
        }

        private async void OnPrimaryClick(object sender, EventArgs e)
        {
            _primaryBtn.Enabled = false;
            _closeBtn.Enabled = false;
            _progress.Value = 10;

            Action<string, int> report = (msg, pct) =>
            {
                if (InvokeRequired)
                {
                    BeginInvoke((Action)(() =>
                    {
                        _statusLabel.Text = msg;
                        _progress.Value = Math.Max(0, Math.Min(100, pct));
                    }));
                }
                else
                {
                    _statusLabel.Text = msg;
                    _progress.Value = Math.Max(0, Math.Min(100, pct));
                }
            };

            try
            {
                await Task.Run(() =>
                {
                    if (_uninstallMode) Program.RunUninstall(report);
                    else Program.RunInstall(report);
                });
                _primaryBtn.Visible = false;
                _closeBtn.Text = "Finish";
                _closeBtn.Enabled = true;
                if (!_uninstallMode)
                {
                    MessageBox.Show(
                        "Setup complete! Return to Attendance Tracker in your browser and click \"Authorize this workstation\" if prompted.",
                        "LOA Excel Connector Setup",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information);
                }
            }
            catch (Exception ex)
            {
                _progress.Value = 0;
                _statusLabel.Text = "Setup failed.";
                _primaryBtn.Enabled = true;
                _closeBtn.Enabled = true;
                MessageBox.Show(ex.Message, "LOA Excel Connector Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
    }
}
