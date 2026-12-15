using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace QuranCorrectorAudioBridge
{
    internal static class Program
    {
        private const int TARGET_SAMPLE_RATE = 24000;
        private const int FRAME_SAMPLES = 480; // 20 ms at 24 kHz
        private const byte PKT_AUDIO = 0x01;
        private const byte PKT_STATUS = 0x02;

        private static readonly object StdoutLock = new object();
        private static Stream StdoutStream;
        private static volatile bool Running = true;
        private static volatile bool VoicemeeterActive = false;

        [MTAThread]
        private static int Main(string[] args)
        {
            StdoutStream = Console.OpenStandardOutput();
            AppDomain.CurrentDomain.ProcessExit += delegate { CleanupAll(); };
            Console.CancelKeyPress += delegate(object s, ConsoleCancelEventArgs e)
            {
                e.Cancel = true;
                Running = false;
            };

            VoicemeeterBridge.Initialize();

            Thread stdinThread = new Thread(ReadCommandsLoop);
            stdinThread.IsBackground = true;
            stdinThread.Start();

            EmitStatus("ready", 0, VoicemeeterBridge.IsDllPresent);

            ProcessLoopbackCapturer capturer = null;
            int activeZoomPid = 0;
            long lastScanTicks = 0;
            int lastEmittedPid = -1;

            try
            {
                while (Running)
                {
                    long nowTicks = DateTime.UtcNow.Ticks;
                    if (nowTicks - lastScanTicks >= TimeSpan.TicksPerMillisecond * 1500)
                    {
                        lastScanTicks = nowTicks;
                        int detectedRootPid = FindRootZoomPid();

                        if (detectedRootPid != activeZoomPid)
                        {
                            if (capturer != null)
                            {
                                capturer.Dispose();
                                capturer = null;
                            }
                            activeZoomPid = detectedRootPid;
                            if (activeZoomPid > 0)
                            {
                                try
                                {
                                    capturer = new ProcessLoopbackCapturer(activeZoomPid);
                                    capturer.Start();
                                }
                                catch (Exception ex)
                                {
                                    EmitStatus("capture-error:" + ex.Message, activeZoomPid, VoicemeeterBridge.IsDllPresent);
                                    if (capturer != null)
                                    {
                                        capturer.Dispose();
                                        capturer = null;
                                    }
                                    activeZoomPid = 0;
                                }
                            }
                        }
                        else if (capturer != null && !capturer.IsHealthy)
                        {
                            capturer.Dispose();
                            capturer = null;
                            activeZoomPid = 0;
                        }

                        if (activeZoomPid != lastEmittedPid)
                        {
                            lastEmittedPid = activeZoomPid;
                            EmitStatus(activeZoomPid > 0 ? "capturing" : "waiting-zoom", activeZoomPid, VoicemeeterBridge.IsDllPresent);
                        }
                    }

                    if (capturer != null)
                    {
                        byte[] pcmFrame = capturer.PollNext20MsFrame();
                        if (pcmFrame != null)
                        {
                            WritePacket(PKT_AUDIO, pcmFrame, 0, pcmFrame.Length);
                        }
                    }

                    Thread.Sleep(10);
                }
            }
            finally
            {
                if (capturer != null) capturer.Dispose();
                CleanupAll();
            }

            return 0;
        }

        private static void CleanupAll()
        {
            Running = false;
            try
            {
                if (VoicemeeterActive)
                {
                    VoicemeeterBridge.RestoreReplayRouting();
                    VoicemeeterActive = false;
                }
                VoicemeeterBridge.Shutdown();
            }
            catch { }
        }

        private static void ReadCommandsLoop()
        {
            try
            {
                using (StreamReader reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
                {
                    string line;
                    while (Running && (line = reader.ReadLine()) != null)
                    {
                        string cmd = line.Trim();
                        if (cmd.Length == 0) continue;

                        if (cmd == "QUIT")
                        {
                            Running = false;
                            break;
                        }
                        if (cmd == "VM_REPLAY_ON 1" || cmd == "VM_REPLAY_ON")
                        {
                            bool ok = VoicemeeterBridge.EnableReplayRouting(true);
                            VoicemeeterActive = ok;
                            EmitStatus(ok ? "vm-on" : "vm-unavailable", 0, VoicemeeterBridge.IsDllPresent);
                        }
                        else if (cmd == "VM_REPLAY_ON 0")
                        {
                            bool ok = VoicemeeterBridge.EnableReplayRouting(false);
                            VoicemeeterActive = ok;
                            EmitStatus(ok ? "vm-on-shared" : "vm-unavailable", 0, VoicemeeterBridge.IsDllPresent);
                        }
                        else if (cmd == "VM_REPLAY_OFF")
                        {
                            VoicemeeterBridge.RestoreReplayRouting();
                            VoicemeeterActive = false;
                            EmitStatus("vm-off", 0, VoicemeeterBridge.IsDllPresent);
                        }
                    }
                }
            }
            catch { }
            Running = false;
        }

        private static void EmitStatus(string state, int pid, bool vmAvailable)
        {
            string safeState = (state ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
            string json = string.Format(
                "{{\"type\":\"status\",\"state\":\"{0}\",\"pid\":{1},\"vmAvailable\":{2}}}",
                safeState,
                pid,
                vmAvailable ? "true" : "false"
            );
            byte[] data = Encoding.UTF8.GetBytes(json);
            WritePacket(PKT_STATUS, data, 0, data.Length);
        }

        private static void WritePacket(byte type, byte[] data, int offset, int length)
        {
            byte[] header = new byte[5];
            header[0] = type;
            header[1] = (byte)(length & 0xFF);
            header[2] = (byte)((length >> 8) & 0xFF);
            header[3] = (byte)((length >> 16) & 0xFF);
            header[4] = (byte)((length >> 24) & 0xFF);

            lock (StdoutLock)
            {
                try
                {
                    StdoutStream.Write(header, 0, 5);
                    if (length > 0) StdoutStream.Write(data, offset, length);
                    StdoutStream.Flush();
                }
                catch
                {
                    Running = false;
                }
            }
        }

        private static int FindRootZoomPid()
        {
            IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return 0;

            try
            {
                Dictionary<int, int> allParents = new Dictionary<int, int>();
                Dictionary<int, string> allExeNames = new Dictionary<int, string>();
                Dictionary<int, int> zoomParents = new Dictionary<int, int>();
                PROCESSENTRY32 entry = new PROCESSENTRY32();
                entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));

                if (Process32First(snap, ref entry))
                {
                    do
                    {
                        int pid = (int)entry.th32ProcessID;
                        int ppid = (int)entry.th32ParentProcessID;
                        string exe = entry.szExeFile ?? "";
                        allParents[pid] = ppid;
                        allExeNames[pid] = exe;
                        if (string.Equals(exe, "Zoom.exe", StringComparison.OrdinalIgnoreCase))
                        {
                            zoomParents[pid] = ppid;
                        }
                    } while (Process32Next(snap, ref entry));
                }

                if (zoomParents.Count == 0) return 0;

                List<int> roots = new List<int>();
                foreach (KeyValuePair<int, int> kv in zoomParents)
                {
                    if (!zoomParents.ContainsKey(kv.Value))
                    {
                        roots.Add(kv.Key);
                    }
                }

                if (roots.Count == 0)
                {
                    foreach (int pid in zoomParents.Keys) roots.Add(pid);
                }

                // Map every process back to its top-level Zoom.exe root and score active trees
                Dictionary<int, int> treeScores = new Dictionary<int, int>();
                foreach (int r in roots) treeScores[r] = 1;

                foreach (KeyValuePair<int, int> kv in allParents)
                {
                    int cur = kv.Key;
                    int hops = 0;
                    int ownerRoot = 0;
                    while (hops < 16 && allParents.ContainsKey(cur))
                    {
                        if (treeScores.ContainsKey(cur))
                        {
                            ownerRoot = cur;
                            break;
                        }
                        int next = allParents[cur];
                        if (next == cur || next == 0) break;
                        cur = next;
                        hops++;
                    }
                    if (ownerRoot != 0 && kv.Key != ownerRoot)
                    {
                        string childExe = "";
                        allExeNames.TryGetValue(kv.Key, out childExe);
                        int weight = string.Equals(childExe, "CptHost.exe", StringComparison.OrdinalIgnoreCase) ? 6 : 1;
                        treeScores[ownerRoot] = treeScores[ownerRoot] + weight;
                    }
                }

                int bestPid = roots[0];
                int bestScore = -1;
                foreach (int r in roots)
                {
                    int sc = treeScores.ContainsKey(r) ? treeScores[r] : 0;
                    if (sc > bestScore || (sc == bestScore && r < bestPid))
                    {
                        bestScore = sc;
                        bestPid = r;
                    }
                }
                return bestPid;
            }
            finally
            {
                CloseHandle(snap);
            }
        }

        private const uint TH32CS_SNAPPROCESS = 0x00000002;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        private struct PROCESSENTRY32
        {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
        private static extern bool Process32First(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Auto)]
        private static extern bool Process32Next(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private sealed class ProcessLoopbackCapturer : IDisposable
        {
            private readonly int _targetPid;
            private IAudioClient _audioClient;
            private IAudioCaptureClient _captureClient;
            private int _captureRate = 48000;
            private int _captureChannels = 2;
            private bool _isFloat = false;
            private readonly List<short> _sampleQueue = new List<short>(4096);
            private double _resamplePhase = 0.0;
            private float _prevSample = 0.0f;
            private bool _hasPrevSample = false;
            private long _lastDrainTicks = DateTime.UtcNow.Ticks;
            private long _lastNonEmptyAudioTicks = DateTime.UtcNow.Ticks;
            private bool _disposed = false;

            public bool IsHealthy { get; private set; }

            public ProcessLoopbackCapturer(int targetPid)
            {
                _targetPid = targetPid;
                IsHealthy = true;
            }

            public void Start()
            {
                AUDIOCLIENT_ACTIVATION_PARAMS actParams = new AUDIOCLIENT_ACTIVATION_PARAMS();
                actParams.ActivationType = 1; // AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
                actParams.ProcessLoopbackParams.TargetProcessId = (uint)_targetPid;
                actParams.ProcessLoopbackParams.ProcessLoopbackMode = 0; // INCLUDE_TARGET_PROCESS_TREE

                int actSize = Marshal.SizeOf(typeof(AUDIOCLIENT_ACTIVATION_PARAMS));
                IntPtr pActParams = Marshal.AllocHGlobal(actSize);
                IntPtr pPropVar = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(PROPVARIANT_BLOB)));

                try
                {
                    Marshal.StructureToPtr(actParams, pActParams, false);

                    PROPVARIANT_BLOB pv = new PROPVARIANT_BLOB();
                    pv.vt = 65; // VT_BLOB
                    pv.cbSize = (uint)actSize;
                    pv.pBlobData = pActParams;
                    Marshal.StructureToPtr(pv, pPropVar, false);

                    ActivationCompletionHandler handler = new ActivationCompletionHandler();
                    Guid iidAudioClient = new Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2");
                    IActivateAudioInterfaceAsyncOperation op;
                    ActivateAudioInterfaceAsync("VAD\\Process_Loopback", iidAudioClient, pPropVar, handler, out op);

                    if (!handler.Wait(5000))
                    {
                        throw new TimeoutException("Process loopback activation timed out");
                    }

                    int hr;
                    object activated;
                    op.GetActivateResult(out hr, out activated);
                    if (hr < 0) Marshal.ThrowExceptionForHR(hr);
                    if (activated == null) throw new InvalidOperationException("Null IAudioClient");

                    _audioClient = (IAudioClient)activated;
                    InitializeSupportedFormat(_audioClient);

                    Guid iidCapture = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");
                    object capObj;
                    _audioClient.GetService(iidCapture, out capObj);
                    _captureClient = (IAudioCaptureClient)capObj;
                    _audioClient.Start();
                    _lastDrainTicks = DateTime.UtcNow.Ticks;
                    _lastNonEmptyAudioTicks = _lastDrainTicks;
                }
                finally
                {
                    Marshal.FreeHGlobal(pPropVar);
                    Marshal.FreeHGlobal(pActParams);
                }
            }

            private void InitializeSupportedFormat(IAudioClient client)
            {
                int[][] candidates = new int[][]
                {
                    new int[] { 48000, 2, 16, 1 },
                    new int[] { 48000, 2, 32, 3 },
                    new int[] { 44100, 2, 16, 1 },
                    new int[] { 44100, 2, 32, 3 },
                    new int[] { 48000, 1, 16, 1 },
                };

                Exception lastEx = null;
                foreach (int[] c in candidates)
                {
                    WAVEFORMATEX fmt = new WAVEFORMATEX();
                    fmt.wFormatTag = (ushort)c[3];
                    fmt.nChannels = (ushort)c[1];
                    fmt.nSamplesPerSec = (uint)c[0];
                    fmt.wBitsPerSample = (ushort)c[2];
                    fmt.nBlockAlign = (ushort)(fmt.nChannels * (fmt.wBitsPerSample / 8));
                    fmt.nAvgBytesPerSec = fmt.nSamplesPerSec * fmt.nBlockAlign;
                    fmt.cbSize = 0;

                    IntPtr pFmt = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WAVEFORMATEX)));
                    try
                    {
                        Marshal.StructureToPtr(fmt, pFmt, false);
                        // AUDCLNT_SHAREMODE_SHARED = 0, AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000
                        client.Initialize(0, 0x00020000, 2000000, 0, pFmt, IntPtr.Zero);
                        _captureRate = c[0];
                        _captureChannels = c[1];
                        _isFloat = (c[3] == 3);
                        return;
                    }
                    catch (Exception ex)
                    {
                        lastEx = ex;
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(pFmt);
                    }
                }
                throw lastEx ?? new InvalidOperationException("No supported loopback format");
            }

            public byte[] PollNext20MsFrame()
            {
                if (_disposed || _captureClient == null) return null;

                try
                {
                    uint nextFrames;
                    _captureClient.GetNextPacketSize(out nextFrames);
                    while (nextFrames > 0)
                    {
                        IntPtr pData;
                        uint numFrames;
                        uint flags;
                        ulong devPos;
                        ulong qpcPos;
                        _captureClient.GetBuffer(out pData, out numFrames, out flags, out devPos, out qpcPos);

                        try
                        {
                            if (numFrames > 0)
                            {
                                _lastNonEmptyAudioTicks = DateTime.UtcNow.Ticks;
                                bool isSilent = (flags & 0x2) != 0 || pData == IntPtr.Zero;
                                AppendCapturedFrames(pData, (int)numFrames, isSilent);
                            }
                        }
                        finally
                        {
                            _captureClient.ReleaseBuffer(numFrames);
                        }

                        _captureClient.GetNextPacketSize(out nextFrames);
                    }
                }
                catch
                {
                    IsHealthy = false;
                    return null;
                }

                long nowTicks = DateTime.UtcNow.Ticks;
                if (_sampleQueue.Count >= FRAME_SAMPLES)
                {
                    if (_sampleQueue.Count > FRAME_SAMPLES * 12)
                    {
                        int drop = _sampleQueue.Count - FRAME_SAMPLES * 4;
                        _sampleQueue.RemoveRange(0, drop);
                    }
                    byte[] outBytes = new byte[FRAME_SAMPLES * 2];
                    for (int i = 0; i < FRAME_SAMPLES; i++)
                    {
                        short s = _sampleQueue[i];
                        outBytes[i * 2] = (byte)(s & 0xFF);
                        outBytes[i * 2 + 1] = (byte)((s >> 8) & 0xFF);
                    }
                    _sampleQueue.RemoveRange(0, FRAME_SAMPLES);
                    _lastDrainTicks = nowTicks;
                    return outBytes;
                }

                if (_sampleQueue.Count == 0 && (nowTicks - _lastDrainTicks) >= TimeSpan.TicksPerMillisecond * 20 && (nowTicks - _lastNonEmptyAudioTicks) >= TimeSpan.TicksPerMillisecond * 60)
                {
                    _lastDrainTicks = nowTicks;
                    return new byte[FRAME_SAMPLES * 2];
                }

                return null;
            }

            private void AppendCapturedFrames(IntPtr pData, int numFrames, bool isSilent)
            {
                float[] mono = new float[numFrames];
                if (!isSilent)
                {
                    if (_isFloat)
                    {
                        float[] raw = new float[numFrames * _captureChannels];
                        Marshal.Copy(pData, raw, 0, raw.Length);
                        for (int i = 0; i < numFrames; i++)
                        {
                            float sum = 0.0f;
                            for (int ch = 0; ch < _captureChannels; ch++)
                            {
                                sum += raw[i * _captureChannels + ch];
                            }
                            mono[i] = sum / _captureChannels;
                        }
                    }
                    else
                    {
                        short[] raw = new short[numFrames * _captureChannels];
                        Marshal.Copy(pData, raw, 0, raw.Length);
                        for (int i = 0; i < numFrames; i++)
                        {
                            float sum = 0.0f;
                            for (int ch = 0; ch < _captureChannels; ch++)
                            {
                                sum += raw[i * _captureChannels + ch] / 32768.0f;
                            }
                            mono[i] = sum / _captureChannels;
                        }
                    }
                }

                double step = (double)_captureRate / (double)TARGET_SAMPLE_RATE;
                if (!_hasPrevSample)
                {
                    _prevSample = mono[0];
                    _hasPrevSample = true;
                    _resamplePhase = 0.0;
                }

                while (_resamplePhase < numFrames)
                {
                    int idx = (int)Math.Floor(_resamplePhase);
                    double frac = _resamplePhase - idx;
                    float s0 = idx == 0 ? _prevSample : mono[idx - 1];
                    float s1 = mono[idx];
                    float interp = (float)(s0 + (s1 - s0) * frac);
                    if (interp > 1.0f) interp = 1.0f;
                    if (interp < -1.0f) interp = -1.0f;
                    _sampleQueue.Add((short)Math.Round(interp * 32767.0f));
                    _resamplePhase += step;
                }

                _resamplePhase -= numFrames;
                _prevSample = mono[numFrames - 1];
            }

            public void Dispose()
            {
                if (_disposed) return;
                _disposed = true;
                IsHealthy = false;
                try { if (_audioClient != null) _audioClient.Stop(); } catch { }
                try { if (_captureClient != null) Marshal.ReleaseComObject(_captureClient); } catch { }
                try { if (_audioClient != null) Marshal.ReleaseComObject(_audioClient); } catch { }
                _captureClient = null;
                _audioClient = null;
            }
        }

        private static class VoicemeeterBridge
        {
            private const string DefaultDllPath = @"C:\Program Files (x86)\VB\Voicemeeter\VoicemeeterRemote64.dll";
            private static IntPtr _dllHandle = IntPtr.Zero;
            private static bool _loggedIn = false;

            private static bool _hasSavedState = false;
            private static float _savedB1 = 0f;
            private static float _savedA1 = 1f;
            private static float _savedA2 = 0f;
            private static float _savedA3 = 0f;
            private static float _savedMute = 0f;

            [UnmanagedFunctionPointer(CallingConvention.StdCall)]
            private delegate int VbvmrLoginDelegate();

            [UnmanagedFunctionPointer(CallingConvention.StdCall)]
            private delegate int VbvmrLogoutDelegate();

            [UnmanagedFunctionPointer(CallingConvention.StdCall)]
            private delegate int VbvmrIsDirtyDelegate();

            [UnmanagedFunctionPointer(CallingConvention.StdCall)]
            private delegate int VbvmrGetParamFloatDelegate([MarshalAs(UnmanagedType.LPStr)] string name, out float value);

            [UnmanagedFunctionPointer(CallingConvention.StdCall)]
            private delegate int VbvmrSetParamFloatDelegate([MarshalAs(UnmanagedType.LPStr)] string name, float value);

            private static VbvmrLoginDelegate _login;
            private static VbvmrLogoutDelegate _logout;
            private static VbvmrIsDirtyDelegate _isDirty;
            private static VbvmrGetParamFloatDelegate _getParam;
            private static VbvmrSetParamFloatDelegate _setParam;

            [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
            private static extern IntPtr LoadLibrary(string lpFileName);

            [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)]
            private static extern IntPtr GetProcAddress(IntPtr hModule, string procName);

            [DllImport("kernel32.dll", SetLastError = true)]
            private static extern bool FreeLibrary(IntPtr hModule);

            public static bool IsDllPresent { get { return File.Exists(DefaultDllPath); } }

            public static void Initialize()
            {
                if (_dllHandle != IntPtr.Zero || !File.Exists(DefaultDllPath)) return;
                _dllHandle = LoadLibrary(DefaultDllPath);
                if (_dllHandle == IntPtr.Zero) return;

                _login = GetProc<VbvmrLoginDelegate>("VBVMR_Login");
                _logout = GetProc<VbvmrLogoutDelegate>("VBVMR_Logout");
                _isDirty = GetProc<VbvmrIsDirtyDelegate>("VBVMR_IsParametersDirty");
                _getParam = GetProc<VbvmrGetParamFloatDelegate>("VBVMR_GetParameterFloat");
                _setParam = GetProc<VbvmrSetParamFloatDelegate>("VBVMR_SetParameterFloat");

                if (_login != null)
                {
                    int res = _login();
                    _loggedIn = (res >= 0);
                }
            }

            private static T GetProc<T>(string name) where T : class
            {
                IntPtr p = GetProcAddress(_dllHandle, name);
                if (p == IntPtr.Zero) return null;
                return Marshal.GetDelegateForFunctionPointer(p, typeof(T)) as T;
            }

            private static void SyncParameters()
            {
                if (_isDirty == null) return;
                for (int i = 0; i < 5; i++)
                {
                    if (_isDirty() <= 0) break;
                    Thread.Sleep(5);
                }
            }

            public static bool EnableReplayRouting(bool isolateLocalMonitoring)
            {
                Initialize();
                if (!_loggedIn || _getParam == null || _setParam == null) return false;

                SyncParameters();
                if (!_hasSavedState)
                {
                    float b1;
                    if (_getParam("Strip[3].B1", out b1) != 0) return false;
                    float a1 = 1f, a2 = 0f, a3 = 0f, mute = 0f;
                    _getParam("Strip[3].A1", out a1);
                    _getParam("Strip[3].A2", out a2);
                    _getParam("Strip[3].A3", out a3);
                    _getParam("Strip[3].Mute", out mute);

                    _savedB1 = b1;
                    _savedA1 = a1;
                    _savedA2 = a2;
                    _savedA3 = a3;
                    _savedMute = mute;
                    _hasSavedState = true;
                }

                _setParam("Strip[3].Mute", 0f);
                _setParam("Strip[3].B1", 1f);
                if (isolateLocalMonitoring)
                {
                    _setParam("Strip[3].A1", 0f);
                    _setParam("Strip[3].A2", 0f);
                    _setParam("Strip[3].A3", 0f);
                }
                return true;
            }

            public static void RestoreReplayRouting()
            {
                if (!_hasSavedState || !_loggedIn || _setParam == null) return;
                _setParam("Strip[3].B1", _savedB1);
                _setParam("Strip[3].A1", _savedA1);
                _setParam("Strip[3].A2", _savedA2);
                _setParam("Strip[3].A3", _savedA3);
                _setParam("Strip[3].Mute", _savedMute);
                _hasSavedState = false;
            }

            public static void Shutdown()
            {
                RestoreReplayRouting();
                if (_loggedIn && _logout != null)
                {
                    try { _logout(); } catch { }
                    _loggedIn = false;
                }
                if (_dllHandle != IntPtr.Zero)
                {
                    try { FreeLibrary(_dllHandle); } catch { }
                    _dllHandle = IntPtr.Zero;
                }
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS
        {
            public uint TargetProcessId;
            public uint ProcessLoopbackMode;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct AUDIOCLIENT_ACTIVATION_PARAMS
        {
            public uint ActivationType;
            public AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROPVARIANT_BLOB
        {
            public ushort vt;
            public ushort wReserved1;
            public ushort wReserved2;
            public ushort wReserved3;
            public uint cbSize;
            public IntPtr pBlobData;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct WAVEFORMATEX
        {
            public ushort wFormatTag;
            public ushort nChannels;
            public uint nSamplesPerSec;
            public uint nAvgBytesPerSec;
            public ushort nBlockAlign;
            public ushort wBitsPerSample;
            public ushort cbSize;
        }

        [ComImport]
        [Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAgileObject
        {
        }

        [ComImport]
        [Guid("41D949AB-9862-444A-80F6-C261334DA5EB")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IActivateAudioInterfaceCompletionHandler
        {
            void ActivateCompleted([In] IActivateAudioInterfaceAsyncOperation activateOperation);
        }

        [ComImport]
        [Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IActivateAudioInterfaceAsyncOperation
        {
            void GetActivateResult([Out] out int activateResult, [Out, MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
        }

        [ComImport]
        [Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioClient
        {
            void Initialize(uint ShareMode, uint StreamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr AudioSessionGuid);
            void GetBufferSize(out uint pNumBufferFrames);
            void GetStreamLatency(out long phnsLatency);
            void GetCurrentPadding(out uint pNumPaddingFrames);
            void IsFormatSupported(uint ShareMode, IntPtr pFormat, out IntPtr ppClosestMatch);
            void GetMixFormat(out IntPtr ppDeviceFormat);
            void GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
            void Start();
            void Stop();
            void Reset();
            void SetEventHandle(IntPtr eventHandle);
            void GetService([In, MarshalAs(UnmanagedType.LPStruct)] Guid riid, [Out, MarshalAs(UnmanagedType.IUnknown)] out object ppv);
        }

        [ComImport]
        [Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioCaptureClient
        {
            void GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
            void ReleaseBuffer(uint NumFramesRead);
            void GetNextPacketSize(out uint pNumFramesInNextPacket);
        }

        [ComVisible(true)]
        private sealed class ActivationCompletionHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
        {
            private readonly ManualResetEvent _done = new ManualResetEvent(false);

            public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation)
            {
                _done.Set();
            }

            public bool Wait(int timeoutMs)
            {
                return _done.WaitOne(timeoutMs);
            }
        }

        [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
        private static extern void ActivateAudioInterfaceAsync(
            [In, MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
            [In, MarshalAs(UnmanagedType.LPStruct)] Guid riid,
            [In] IntPtr activationParams,
            [In] IActivateAudioInterfaceCompletionHandler completionHandler,
            [Out] out IActivateAudioInterfaceAsyncOperation activationOperation
        );
    }
}
