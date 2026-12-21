using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// Create a hidden WS_CHILD from the outset. Showing a top-level Form after
// SetParent can recreate its handle, activate it or restore popup styles.
sealed class Player : NativeWindow, IDisposable {
    const int WS_CHILD = 0x40000000, WS_DISABLED = 0x08000000;
    const int WS_CLIPCHILDREN = 0x02000000, WS_CLIPSIBLINGS = 0x04000000;
    const int WS_EX_NOACTIVATE = 0x08000000;
    const int SWP_NOACTIVATE = 16, SWP_SHOWWINDOW = 64, SWP_HIDEWINDOW = 128;
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)] struct Point { public int x, y; }
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, int flags);
    [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect r);
    [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr hwnd, ref Point pt);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int driverType,
        IntPtr software, int flags, IntPtr levels, int levelCount, int sdkVersion, IntPtr device,
        out int featureLevel, IntPtr immediateContext);

    const string Dll = "libmpv-2.dll";
    const int EndFile = 7, FileLoaded = 8, Seek = 20, PlaybackRestart = 21;
    [StructLayout(LayoutKind.Sequential)] struct MpvEvent { public int id, error; public ulong user; public IntPtr data; }
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] static extern IntPtr mpv_create();
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] static extern int mpv_initialize(IntPtr ctx);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] static extern int mpv_set_option_string(IntPtr ctx, byte[] name, byte[] value);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] static extern int mpv_command(IntPtr ctx, IntPtr args);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] static extern IntPtr mpv_get_property_string(IntPtr ctx, byte[] name);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] static extern int mpv_get_property(IntPtr ctx, byte[] name, int format, out double value);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] static extern void mpv_free(IntPtr value);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] static extern void mpv_terminate_destroy(IntPtr ctx);
    [DllImport(Dll, CallingConvention=CallingConvention.Cdecl)] static extern IntPtr mpv_wait_event(IntPtr ctx, double timeout);

    IntPtr mpv, parent;
    Form testParent;
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly ConcurrentQueue<string> queue = new ConcurrentQueue<string>();
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    int serial, expectedEvent, ticks;
    int? outputDrops, decoderDrops;
    string renderer, context;
    bool fastRender;
    DateTime nextStats;
    double origin;
    bool restarted, loaded, report, wasPaused;

    static byte[] Utf(string s) { return Encoding.UTF8.GetBytes(s+"\0"); }
    void Send(object value) { Console.WriteLine(json.Serialize(value)); Console.Out.Flush(); }
    void Option(string name, string value) {
        if (mpv_set_option_string(mpv, Utf(name), Utf(value)) < 0) throw new Exception("mpv option: "+name);
    }
    string Property(string name) {
        IntPtr p = mpv_get_property_string(mpv, Utf(name));
        if (p == IntPtr.Zero) return null;
        try { return Marshal.PtrToStringAnsi(p); } finally { mpv_free(p); }
    }
    int? Counter(string name) {
        int value;
        return Int32.TryParse(Property(name),out value) && value>=0 ? (int?)value : null;
    }
    void Command(params string[] args) {
        IntPtr[] strings = new IntPtr[args.Length];
        IntPtr array = Marshal.AllocHGlobal((args.Length+1)*IntPtr.Size);
        try {
            for (int i=0; i<args.Length; i++) {
                byte[] b = Utf(args[i]);
                strings[i] = Marshal.AllocHGlobal(b.Length);
                Marshal.Copy(b,0,strings[i],b.Length);
                Marshal.WriteIntPtr(array,i*IntPtr.Size,strings[i]);
            }
            Marshal.WriteIntPtr(array,args.Length*IntPtr.Size,IntPtr.Zero);
            if (mpv_command(mpv,array)<0) throw new Exception("mpv command failed: "+args[0]);
        } finally {
            foreach (IntPtr p in strings) if (p!=IntPtr.Zero) Marshal.FreeHGlobal(p);
            Marshal.FreeHGlobal(array);
        }
    }

    static bool HasHardwareRenderer() {
        // D3D_DRIVER_TYPE_HARDWARE, D3D11_SDK_VERSION. Null output pointers
        // probe feature support without retaining a device or context.
        int level;
        return D3D11CreateDevice(IntPtr.Zero,1,IntPtr.Zero,0,IntPtr.Zero,0,7,
            IntPtr.Zero,out level,IntPtr.Zero)>=0;
    }

    void Start(IntPtr owner) {
        parent = owner;
        if (parent == IntPtr.Zero) {
            testParent = new Form();
            testParent.Show();
            parent = testParent.Handle;
            // STARTF_USESHOWWINDOW from windowsHide can suppress the first Show.
            if (!SetWindowPos(parent,IntPtr.Zero,0,0,640,360,SWP_NOACTIVATE|SWP_SHOWWINDOW))
                throw new Exception("Test host could not be shown");
        }
        if (!IsWindow(parent)) throw new Exception("无效的预览窗口");
        CreateHandle(new CreateParams {
            Parent=parent, Width=320, Height=180, ExStyle=WS_EX_NOACTIVATE,
            Style=WS_CHILD | WS_DISABLED | WS_CLIPCHILDREN | WS_CLIPSIBLINGS
        });
        if (GetParent(Handle)!=parent) throw new Exception("播放器嵌入失败");
        mpv = mpv_create();
        if (mpv==IntPtr.Zero) throw new Exception("Cannot create mpv");
        Option("wid",unchecked((uint)Handle.ToInt64()).ToString(CultureInfo.InvariantCulture));
        Option("config","no");
        Option("load-scripts","no");
        Option("terminal","no");
        // On a software-only adapter, avoid full-resolution intermediate
        // shader passes. Keep hardware decode selection independent of the VO.
        fastRender=!HasHardwareRenderer();
        if (fastRender) {
            Option("vo","gpu,gpu-next,");
            Option("profile","fast");
        }
        Option("hwdec","auto-safe");
        Option("hwdec-software-fallback","yes");
        Option("demuxer-max-bytes","96MiB");
        Option("demuxer-max-back-bytes","24MiB");
        // Use one explicit timeline for ffprobe and mpv, even when the
        // demuxers disagree on whether the MOV edit list is rebased.
        Option("rebase-start-time","no");
        Option("keep-open","yes");
        Option("idle","yes");
        Option("pause","yes");
        Option("input-default-bindings","no");
        Option("input-vo-keyboard","no");
        Option("input-cursor","no");
        Option("osc","no");
        if (mpv_initialize(mpv)<0) throw new Exception("Cannot initialize mpv");
        timer.Interval=16;
        timer.Tick+=(s,e)=>{
            try { Tick(); }
            catch (Exception ex) {
                try { Send(new {type="error",message=ex.Message}); }
                finally { Application.ExitThread(); }
            }
        };
        timer.Start();
        new Thread(()=>{
            try {
                string line;
                while ((line=Console.ReadLine())!=null) queue.Enqueue(line);
            } finally { queue.Enqueue("{\"op\":\"quit\"}"); }
        }){IsBackground=true}.Start();
        Send(new {type="ready"});
    }

    void Bounds(Dictionary<string,object> m, int id) {
        int flags = SWP_NOACTIVATE | ((bool)m["visible"] ? SWP_SHOWWINDOW : SWP_HIDEWINDOW);
        if (!SetWindowPos(Handle,IntPtr.Zero,Convert.ToInt32(m["x"]),Convert.ToInt32(m["y"]),
                Math.Max(1,Convert.ToInt32(m["width"])),Math.Max(1,Convert.ToInt32(m["height"])),flags))
            throw new Exception("无法调整视频窗口");
        Rect r;
        if (!GetWindowRect(Handle,out r) || GetParent(Handle)!=parent) throw new Exception("视频窗口已脱离");
        Point pt = new Point { x=r.left, y=r.top };
        if (!ScreenToClient(parent,ref pt)) throw new Exception("无法读取视频位置");
        Send(new {type="bounds",id,x=pt.x,y=pt.y,width=r.right-r.left,height=r.bottom-r.top,
            visible=IsWindowVisible(Handle),parent=parent.ToInt64().ToString()});
    }

    void Tick() {
        if (!IsWindow(parent) || Handle==IntPtr.Zero) { Application.ExitThread(); return; }
        // Drain earlier events first. There is only one outstanding transport
        // command. An old RESTART cannot complete a new seek without SEEK.
        for (;;) {
            var evt=(MpvEvent)Marshal.PtrToStructure(mpv_wait_event(mpv,0),typeof(MpvEvent));
            if (evt.id==0) break;
            if (evt.id==EndFile && evt.data!=IntPtr.Zero && Marshal.ReadInt32(evt.data)==4)
                throw new Exception("原片解码失败，请尝试兼容预览");
            if (evt.id==expectedEvent && evt.id!=PlaybackRestart) expectedEvent=PlaybackRestart;
            else if (evt.id==PlaybackRestart && expectedEvent==0) report=true;
            if (evt.id==PlaybackRestart && expectedEvent==PlaybackRestart) {
                expectedEvent=0;
                restarted=loaded=report=true;
            }
        }
        string line;
        while (queue.TryDequeue(out line)) {
            var m=json.Deserialize<Dictionary<string,object>>(line);
            string op=(string)m["op"];
            int id=m.ContainsKey("id") ? Convert.ToInt32(m["id"]) : 0;
            if (op=="quit") { Application.ExitThread(); return; }
            if (op=="bounds") { Bounds(m,id); continue; }
            if (expectedEvent!=0 || restarted) throw new Exception("上一次定位尚未完成");
            serial=id;
            if (op=="position") {
                // Sample the playback clock on demand without toggling pause.
                report=true;
            } else if (op=="capture" && testParent!=null) {
                // Only the standalone Windows test host can sample the VO.
                Command("screenshot-to-file",(string)m["file"],"window");
                report=true;
            } else if (op=="pause") {
                Command("set","pause",(bool)m["value"]?"yes":"no");
                report=true;
            } else {
                Command("set","pause","yes");
                if (op=="load") {
                    origin=m.ContainsKey("origin") ? Convert.ToDouble(m["origin"]) : 0;
                    expectedEvent=FileLoaded;
                    Command("loadfile",(string)m["file"],"replace");
                } else if (op=="seek") {
                    expectedEvent=Seek;
                    double target=Convert.ToDouble(m["time"])+origin;
                    string timestamp=target.ToString("R",CultureInfo.InvariantCulture);
                    // Negative values for the seek command are relative to EOF.
                    if (target<0) Command("set","time-pos",timestamp);
                    else Command("seek",timestamp,"absolute+exact");
                } else throw new Exception("无效的播放器指令");
            }
        }
        if (!loaded || expectedEvent!=0 || (!report && ++ticks<3)) return;
        ticks=0;
        double t;
        // MPV_FORMAT_DOUBLE avoids time-pos string rounding for fractional FPS.
        bool paused=Property("pause")=="yes";
        if (!report && paused && wasPaused) return;
        if (Property("seeking")=="yes" || mpv_get_property(mpv,Utf("time-pos"),5,out t)<0) return;
        wasPaused=paused;
        if (restarted && Property("vo-configured")!="yes") throw new Exception("视频输出初始化失败");
        if (restarted) {
            renderer=Property("current-vo");
            context=Property("current-gpu-context");
        }
        if (report || paused || DateTime.UtcNow>=nextStats) {
            outputDrops=Counter("frame-drop-count");
            decoderDrops=Counter("decoder-frame-drop-count");
            nextStats=DateTime.UtcNow.AddMilliseconds(500);
        }
        Send(new {type="state",id=serial,time=t-origin,paused,restarted,hwdec=Property("hwdec-current"),
            renderer,context,fastRender,outputDrops,decoderDrops,eof=paused && Property("eof-reached")=="yes"});
        restarted=report=false;
    }

    public void Dispose() {
        timer.Dispose();
        if (mpv!=IntPtr.Zero) mpv_terminate_destroy(mpv);
        if (Handle!=IntPtr.Zero) DestroyHandle();
        if (testParent!=null) testParent.Dispose();
    }
    [STAThread] static void Main(string[] args) {
        try {
            Console.InputEncoding=Encoding.UTF8;
            Console.OutputEncoding=new UTF8Encoding(false);
            try {
                if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
            } catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
            using (var player=new Player()) {
                player.Start(new IntPtr(long.Parse(args[0])));
                Application.Run();
            }
        } catch (Exception e) {
            Console.WriteLine(new JavaScriptSerializer().Serialize(new {type="error",message=e.Message}));
            Environment.ExitCode=1;
        }
    }
}
