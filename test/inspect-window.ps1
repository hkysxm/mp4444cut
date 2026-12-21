# Independently inspect Electron -> bridge -> mpv after the async resize.
param([long] $ElectronHandle)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class VideoWindow {
    [StructLayout(LayoutKind.Sequential)]
    public struct Rect { public int left, top, right, bottom; }
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpi);
    public static Rect Inspect(IntPtr electron) {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        IntPtr host=IntPtr.Zero;
        while ((host=FindWindowEx(electron,host,null,null))!=IntPtr.Zero) {
            IntPtr video=FindWindowEx(host,IntPtr.Zero,"mpv",null);
            if (video==IntPtr.Zero) continue;
            if (!IsWindowVisible(video)) throw new Exception("mpv output window hidden");
            const int childDisabled=0x48000000, noActivate=0x08000000;
            if ((GetWindowLong(host,-16)&childDisabled)!=childDisabled ||
                (GetWindowLong(host,-20)&noActivate)==0)
                throw new Exception("Video host can take keyboard focus");
            Rect a,b;
            if (!GetWindowRect(host,out a) || !GetWindowRect(video,out b) || !a.Equals(b))
                throw new Exception("mpv and bridge rectangles differ");
            return b;
        }
        throw new Exception("No mpv output under Electron child window");
    }
}
'@
$rect = [VideoWindow]::Inspect([IntPtr]::new($ElectronHandle))
@{width=$rect.right-$rect.left; height=$rect.bottom-$rect.top} | ConvertTo-Json -Compress
