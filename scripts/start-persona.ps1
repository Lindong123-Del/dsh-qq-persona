param(
    [string]$WorkspaceRoot = '',
    [string]$DshDirectory = (Join-Path $env:USERPROFILE '.dsh'),
    [string]$NapCatRoot = (Join-Path $env:USERPROFILE 'Downloads\NapCat.Framework'),
    [switch]$CheckOnly,
    [switch]$Json
)

$ErrorActionPreference = 'Stop'
if (-not $WorkspaceRoot) {
    $pluginDirectory = Split-Path -Parent $PSScriptRoot
    $WorkspaceRoot = Split-Path -Parent (Split-Path -Parent $pluginDirectory)
}
$dshShortcutPath = Join-Path ([Environment]::GetFolderPath('Desktop')) 'DeepSeek Harness.lnk'
$napLoaderPath = Join-Path $NapCatRoot 'napiLoader.bat'
$launcherLogs = Join-Path $DshDirectory 'qq-bridge\launcher'

function Test-LocalPort([int]$Port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $connection = $client.ConnectAsync('127.0.0.1', $Port)
        return ($connection.Wait(350) -and $client.Connected)
    } catch { return $false } finally { $client.Dispose() }
}

function Read-PersonaHealth {
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:3188/health' -TimeoutSec 2
        if ($health.ok -and $health.plugin -eq 'dsh-qq-persona') { return $health }
    } catch { }
    return $null
}

function Read-OnlineState([string]$ApiUrl = 'http://127.0.0.1:5700') {
    try {
        $baseUrl = if ($ApiUrl) { $ApiUrl.TrimEnd('/') } else { 'http://127.0.0.1:5700' }
        $secretFile = Join-Path $DshDirectory 'qq-bridge\secrets.json'
        $privateConfig = Get-Content -LiteralPath $secretFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $headers = @{}
        if ($privateConfig.napcat_http_token) { $headers.Authorization = 'Bearer ' + $privateConfig.napcat_http_token }
        $reply = Invoke-RestMethod -Uri ($baseUrl + '/get_status') -Method Post -Headers $headers -Body '{}' -ContentType 'application/json' -TimeoutSec 2
        if ($reply.status -eq 'ok' -and $reply.data.online -eq $true) { return 'QQ 已在线' }
        return 'QQ 尚未在线，请检查登录'
    } catch { return '登录状态未确认，请打开 NapCat 检查' }
}

function Get-BridgeState {
    $health = Read-PersonaHealth
    $onebotPort = if ($health -and $health.onebot.wsPort) { [int]$health.onebot.wsPort } else { 6199 }
    $onebotListening = Test-LocalPort $onebotPort
    $onebotConnected = [bool]($health -and $health.onebot.connected)
    $nap = Test-LocalPort 6099
    $personaText = '未就绪'
    $compactText = '等待插件就绪'
    if ($health) {
        $personaText = if ($health.panic) { '已急停 (PANIC)' } else { '已就绪' }
        if ($health.version) { $personaText += ' (' + $health.version + ')' }
        if ($health.capabilities -notcontains 'onebot-direct-ws') { $compactText = '更新待加载，请从应用菜单重启 DSH' }
        elseif (-not $health.contextMaintenance.enabled) { $compactText = '自动压缩已关闭' }
        elseif (-not $health.contextMaintenance.nativeServiceAvailable) { $compactText = '原生压缩服务尚未就绪' }
        elseif ($health.contextMaintenance.status -in @('native-command-unavailable', 'native-compact-failed', 'maintenance-failed', 'recovery-not-saved', 'memory-db-unavailable')) { $compactText = '上次整理未成功，已保留当前历史' }
        elseif ($health.contextMaintenance.status -eq 'ok') { $compactText = '原生压缩已成功执行' }
        else { $compactText = '已启用，达到预算后整理；等待首次运行验证' }
    }
    $onebotText = if ($onebotConnected) { 'NapCat 反向 WS 已连接' }
        elseif ($onebotListening) { '已监听 :' + $onebotPort + '，等待 NapCat 连接' }
        else { '未启动' }
    return [pscustomobject]@{
        checkedAt = (Get-Date).ToString('s')
        persona = $personaText
        onebot = $onebotText
        napcat = $(if ($nap) { '管理端已启动' } else { '未启动' })
        qq = $(if ($nap) {
            $apiUrl = if ($health -and $health.onebot.apiUrl) { [string]$health.onebot.apiUrl } else { 'http://127.0.0.1:5700' }
            Read-OnlineState -ApiUrl $apiUrl
        } else { '等待 NapCat 启动' })
        compaction = $compactText
        ports = [pscustomobject]@{ persona = [bool]$health; onebot = $onebotListening; onebotConnected = $onebotConnected; napcat = $nap }
    }
}

# 只读检查是可脚本化的：不创建进程、快捷方式、日志或任何业务消息。
if ($CheckOnly) {
    $currentState = Get-BridgeState
    if ($Json) { $currentState | ConvertTo-Json -Depth 4 } else { $currentState | Format-List }
    exit 0
}

function Write-StartupPhase([string]$Phase) {
    try {
        [void][System.IO.Directory]::CreateDirectory($launcherLogs)
        [System.IO.File]::AppendAllText((Join-Path $launcherLogs 'startup.log'), ((Get-Date).ToString('s') + ' ' + $Phase + [Environment]::NewLine), [System.Text.Encoding]::UTF8)
    } catch { }
}
trap {
    Write-StartupPhase ('failed line=' + $_.InvocationInfo.ScriptLineNumber + ' type=' + $_.Exception.GetType().FullName + ' message=' + $_.Exception.Message)
    exit 1
}
Write-StartupPhase 'initializing-forms'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Write-StartupPhase 'creating-mutex'
$launcherAccountSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$launchMutex = New-Object System.Threading.Mutex($false, ('Local\DshQqPersonaLauncher-' + $launcherAccountSid))
if (-not $launchMutex.WaitOne(0)) {
    Write-StartupPhase 'launcher-already-running'
    [System.Windows.Forms.MessageBox]::Show('启动检查已经在运行，请查看已打开的窗口。', 'QQ 伙伴') | Out-Null
    $launchMutex.Dispose()
    exit 0
}

Write-StartupPhase 'creating-window'
Add-Type -ReferencedAssemblies 'System', 'System.Drawing', 'System.Windows.Forms' -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Windows.Forms;
using System.Runtime.InteropServices;

public class ClaudeLauncherForm : Form
{
    [DllImport("user32.dll")] static extern bool ReleaseCapture();
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

    public ClaudeLauncherForm()
    {
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.CenterScreen;
        DoubleBuffered = true;
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.ResizeRedraw, true);
        KeyPreview = true;
    }

    public void DragWindow()
    {
        ReleaseCapture();
        SendMessage(Handle, 0xA1, (IntPtr)0x2, IntPtr.Zero);
    }
}

public class ClaudeCanvas : Panel
{
    public ClaudeCanvas()
    {
        DoubleBuffered = true;
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.SupportsTransparentBackColor, true);
        BackColor = Color.Transparent;
    }
}

public class ClaudePill : Control
{
    public Color Fill = Color.Transparent;
    public Color FillHover = Color.Transparent;
    public Color FillDown = Color.Transparent;
    public Color Line = Color.Transparent;
    public Color Ink = Color.Black;
    public int Corner = 14;

    private bool hover;
    private bool down;

    public ClaudePill()
    {
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.SupportsTransparentBackColor, true);
        Cursor = Cursors.Hand;
        Font = new Font("Microsoft YaHei UI", 9.75f);
        BackColor = Color.Transparent;
        TabStop = false;
    }

    protected override void OnMouseEnter(EventArgs e) { hover = true; Invalidate(); base.OnMouseEnter(e); }
    protected override void OnMouseLeave(EventArgs e) { hover = false; down = false; Invalidate(); base.OnMouseLeave(e); }
    protected override void OnMouseDown(MouseEventArgs e) { if (e.Button == MouseButtons.Left) { down = true; Invalidate(); } base.OnMouseDown(e); }
    protected override void OnMouseUp(MouseEventArgs e) { down = false; Invalidate(); base.OnMouseUp(e); }
    protected override void OnEnabledChanged(EventArgs e) { hover = false; down = false; Invalidate(); base.OnEnabledChanged(e); }

    private static GraphicsPath Rounded(Rectangle r, int radius)
    {
        GraphicsPath path = new GraphicsPath();
        if (radius <= 0) { path.AddRectangle(r); return path; }
        int d = radius * 2;
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        Rectangle r = new Rectangle(0, 0, Width - 1, Height - 1);
        Color fill;
        if (!Enabled) fill = Color.FromArgb(255, 231, 225, 214);
        else if (down) fill = FillDown;
        else if (hover) fill = FillHover;
        else fill = Fill;
        if (fill.A > 0)
        {
            using (GraphicsPath path = Rounded(r, Corner))
            using (SolidBrush brush = new SolidBrush(fill))
                g.FillPath(brush, path);
        }
        if (Line.A > 0)
        {
            using (GraphicsPath path = Rounded(r, Corner))
            using (Pen pen = new Pen(Line))
                g.DrawPath(pen, path);
        }
        Color ink = Enabled ? Ink : Color.FromArgb(255, 150, 145, 136);
        TextRenderer.DrawText(g, Text, Font, r, ink, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
    }
}

public class ClaudeStarPanel : Panel
{
    public Color Cream = Color.FromArgb(243, 239, 230);
    public Color Coral = Color.FromArgb(217, 119, 87);
    public Color Ink = Color.FromArgb(33, 31, 27);
    public Color InkSoft = Color.FromArgb(124, 117, 104);
    public Color Hair = Color.FromArgb(230, 223, 210);
    public Color Watermark = Color.FromArgb(234, 226, 213);
    public string Title = "";
    public string Subtitle = "";
    public Font TitleFont = new Font("Microsoft YaHei UI", 20f, FontStyle.Bold);
    public Font SubFont = new Font("Microsoft YaHei UI", 9.5f);
    public bool Busy;

    private double angle;
    private double phase;
    private Bitmap backdrop;
    private Timer timer;
    private int lastTick;

    public ClaudeStarPanel()
    {
        DoubleBuffered = true;
        SetStyle(ControlStyles.OptimizedDoubleBuffer | ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
        timer = new Timer();
        timer.Interval = 15;
        timer.Tick += new EventHandler(OnTick);
    }

    public void StartAnimation()
    {
        if (!timer.Enabled)
        {
            lastTick = Environment.TickCount;
            timer.Start();
        }
    }

    public void StopAnimation()
    {
        timer.Stop();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            if (timer != null) { timer.Dispose(); timer = null; }
            if (backdrop != null) { backdrop.Dispose(); backdrop = null; }
            if (TitleFont != null) { TitleFont.Dispose(); TitleFont = null; }
            if (SubFont != null) { SubFont.Dispose(); SubFont = null; }
        }
        base.Dispose(disposing);
    }

    private void OnTick(object sender, EventArgs e)
    {
        int now = Environment.TickCount;
        double dt = (now - lastTick) / 1000.0;
        lastTick = now;
        if (dt <= 0 || dt > 0.2) dt = 0.016;
        angle = (angle + (Busy ? 1.9 : 0.45) * dt) % (Math.PI * 2);
        phase += (Busy ? 3.4 : 1.15) * dt;
        Form form = Parent as Form;
        if (form != null && form.WindowState == FormWindowState.Minimized) return;
        Invalidate(new Rectangle(20, 14, 140, 132));
    }

    private static void DrawPetals(Graphics g, float cx, float cy, float radius, int arms, float startAngle, Color color, float thickness, float wave, float phaseValue)
    {
        using (SolidBrush brush = new SolidBrush(color))
        {
            for (int i = 0; i < arms; i++)
            {
                float a = startAngle + (float)(Math.PI * 2 * i / arms);
                float len = radius * (1f + wave * (float)Math.Sin(phaseValue - i * 0.85));
                float inner = len * 0.30f;
                float x0 = cx + inner * (float)Math.Cos(a);
                float y0 = cy + inner * (float)Math.Sin(a);
                float x1 = cx + len * (float)Math.Cos(a);
                float y1 = cy + len * (float)Math.Sin(a);
                float mx = (x0 + x1) * 0.5f;
                float my = (y0 + y1) * 0.5f;
                float nx = -(float)Math.Sin(a) * thickness;
                float ny = (float)Math.Cos(a) * thickness;
                using (GraphicsPath path = new GraphicsPath())
                {
                    path.AddBezier(x0, y0, mx + nx, my + ny, mx + nx, my + ny, x1, y1);
                    path.AddBezier(x1, y1, mx - nx, my - ny, mx - nx, my - ny, x0, y0);
                    path.CloseFigure();
                    g.FillPath(brush, path);
                }
            }
        }
    }

    private void DrawStar(Graphics g)
    {
        float cx = 86f;
        float cy = 80f;
        float amp = Busy ? 0.07f : 0.04f;
        float radius = 27f * (1f + amp * (float)Math.Sin(phase * 0.9));
        int glowBase = Busy ? 58 : 34;
        int glowAlpha = glowBase + (int)(16 * Math.Sin(phase * 1.4));
        if (glowAlpha < 10) glowAlpha = 10;
        float gr = radius * 1.9f;
        using (GraphicsPath glowPath = new GraphicsPath())
        {
            glowPath.AddEllipse(cx - gr, cy - gr, gr * 2f, gr * 2f);
            using (PathGradientBrush glow = new PathGradientBrush(glowPath))
            {
                glow.CenterColor = Color.FromArgb(glowAlpha, Coral.R, Coral.G, Coral.B);
                glow.SurroundColors = new Color[] { Color.FromArgb(0, Coral.R, Coral.G, Coral.B) };
                g.FillPath(glow, glowPath);
            }
        }
        float thickness = Math.Max(3.4f, radius * 0.16f);
        float wave = Busy ? 0.16f : 0.09f;
        if (Busy)
        {
            DrawPetals(g, cx, cy, radius, 8, (float)(angle - 0.16), Color.FromArgb(34, Coral.R, Coral.G, Coral.B), thickness, wave, (float)phase);
            DrawPetals(g, cx, cy, radius, 8, (float)(angle - 0.08), Color.FromArgb(62, Coral.R, Coral.G, Coral.B), thickness, wave, (float)phase);
        }
        DrawPetals(g, cx, cy, radius, 8, (float)angle, Coral, thickness, wave, (float)phase);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
        if (backdrop == null || backdrop.Width != Width || backdrop.Height != Height)
        {
            if (backdrop != null) backdrop.Dispose();
            backdrop = new Bitmap(Width, Height, PixelFormat.Format24bppRgb);
            using (Graphics bg = Graphics.FromImage(backdrop))
            {
                bg.SmoothingMode = SmoothingMode.AntiAlias;
                bg.Clear(Cream);
                DrawPetals(bg, Width - 40f, 168f, 130f, 14, 0.18f, Watermark, 11f, 0f, 0f);
                using (Pen hair = new Pen(Hair)) bg.DrawLine(hair, 0, 151, Width, 151);
            }
        }
        g.DrawImageUnscaled(backdrop, 0, 0);
        TextRenderer.DrawText(g, Title, TitleFont, new Rectangle(148, 42, 430, 40), Ink, TextFormatFlags.Left);
        TextRenderer.DrawText(g, Subtitle, SubFont, new Rectangle(151, 84, 430, 24), InkSoft, TextFormatFlags.Left);
        DrawStar(g);
    }
}
'@

$script:ink       = [System.Drawing.Color]::FromArgb(255, 33, 31, 27)
$script:inkSoft   = [System.Drawing.Color]::FromArgb(255, 124, 117, 104)
$script:cream     = [System.Drawing.Color]::FromArgb(255, 243, 239, 230)
$script:card      = [System.Drawing.Color]::FromArgb(255, 251, 249, 243)
$script:cardHover = [System.Drawing.Color]::FromArgb(255, 244, 238, 227)
$script:cardDown  = [System.Drawing.Color]::FromArgb(255, 236, 228, 214)
$script:lineCol   = [System.Drawing.Color]::FromArgb(255, 230, 223, 210)
$script:coral     = [System.Drawing.Color]::FromArgb(255, 217, 119, 87)
$script:coralDeep = [System.Drawing.Color]::FromArgb(255, 196, 101, 72)
$script:coralDown = [System.Drawing.Color]::FromArgb(255, 171, 85, 59)
$script:white     = [System.Drawing.Color]::White
$script:toneOk    = [System.Drawing.Color]::FromArgb(255, 76, 139, 99)
$script:toneWarn  = [System.Drawing.Color]::FromArgb(255, 198, 148, 58)
$script:toneBad   = [System.Drawing.Color]::FromArgb(255, 190, 84, 62)
$script:toneWait  = [System.Drawing.Color]::FromArgb(255, 168, 161, 149)

$script:fontTitle = [System.Drawing.Font]::new('Microsoft YaHei UI', 20, [System.Drawing.FontStyle]::Bold)
$script:fontSub   = [System.Drawing.Font]::new('Microsoft YaHei UI', 9.5)
$script:fontLabel = [System.Drawing.Font]::new('Microsoft YaHei UI', 9.75, [System.Drawing.FontStyle]::Bold)
$script:fontValue = [System.Drawing.Font]::new('Microsoft YaHei UI', 9.5)
$script:fontLog   = [System.Drawing.Font]::new('Microsoft YaHei UI', 8.75)

$script:rows = @(
    [pscustomobject]@{ Label = 'DSH 人格'; Value = '检测中'; Tone = 'wait' }
    [pscustomobject]@{ Label = 'OneBot 直连'; Value = '检测中'; Tone = 'wait' }
    [pscustomobject]@{ Label = 'QQ 登录'; Value = '检测中'; Tone = 'wait' }
    [pscustomobject]@{ Label = '上下文整理'; Value = '检测中'; Tone = 'wait' }
)
$script:messages = New-Object System.Collections.ArrayList
$script:busy = $false

function New-RoundPath {
    param([System.Drawing.RectangleF]$Rect, [float]$Radius)
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    if ($Radius -le 0) { $path.AddRectangle($Rect); return $path }
    $d = $Radius * 2
    $path.AddArc($Rect.X, $Rect.Y, $d, $d, 180, 90)
    $path.AddArc($Rect.Right - $d, $Rect.Y, $d, $d, 270, 90)
    $path.AddArc($Rect.Right - $d, $Rect.Bottom - $d, $d, $d, 0, 90)
    $path.AddArc($Rect.X, $Rect.Bottom - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Get-ToneColor([string]$Tone) {
    switch ($Tone) {
        'ok' { return $script:toneOk }
        'warn' { return $script:toneWarn }
        'bad' { return $script:toneBad }
        default { return $script:toneWait }
    }
}

$script:window = New-Object ClaudeLauncherForm
$script:window.Text = 'QQ 伙伴 · 启动与状态'
$script:window.Size = [System.Drawing.Size]::new(700, 520)
$script:window.BackColor = $script:cream
$script:window.Font = [System.Drawing.Font]::new('Microsoft YaHei UI', 10)

$script:hero = New-Object ClaudeStarPanel
$script:hero.BackColor = $script:cream
$script:hero.Bounds = [System.Drawing.Rectangle]::new(0, 0, 700, 152)
$script:hero.Cream = $script:cream
$script:hero.Coral = $script:coral
$script:hero.Ink = $script:ink
$script:hero.InkSoft = $script:inkSoft
$script:hero.Hair = $script:lineCol
$script:hero.Title = 'QQ 伙伴'
$script:hero.Subtitle = 'OneBot 直连 · 连接与登录状态'
$script:hero.TitleFont = $script:fontTitle
$script:hero.SubFont = $script:fontSub
$script:window.Controls.Add($script:hero)

$script:cards = New-Object ClaudeCanvas
$script:cards.BackColor = $script:cream
$script:cards.Bounds = [System.Drawing.Rectangle]::new(34, 154, 632, 224)
$script:window.Controls.Add($script:cards)

$script:logPanel = New-Object ClaudeCanvas
$script:logPanel.BackColor = $script:cream
$script:logPanel.Bounds = [System.Drawing.Rectangle]::new(34, 386, 632, 44)
$script:window.Controls.Add($script:logPanel)

$script:retryButton = New-Object ClaudePill
$script:retryButton.Text = '检查并启动'
$script:retryButton.Bounds = [System.Drawing.Rectangle]::new(34, 442, 176, 42)
$script:retryButton.Fill = $script:coral
$script:retryButton.FillHover = $script:coralDeep
$script:retryButton.FillDown = $script:coralDown
$script:retryButton.Ink = $script:white
$script:window.Controls.Add($script:retryButton)

$script:loginButton = New-Object ClaudePill
$script:loginButton.Text = '打开 QQ 登录'
$script:loginButton.Bounds = [System.Drawing.Rectangle]::new(224, 442, 176, 42)
$script:loginButton.Fill = $script:card
$script:loginButton.FillHover = $script:cardHover
$script:loginButton.FillDown = $script:cardDown
$script:loginButton.Line = $script:lineCol
$script:loginButton.Ink = $script:ink
$script:loginButton.Add_Click({ Start-Process -FilePath 'http://127.0.0.1:6099/webui' })
$script:window.Controls.Add($script:loginButton)

$script:logsButton = New-Object ClaudePill
$script:logsButton.Text = '打开启动日志'
$script:logsButton.Bounds = [System.Drawing.Rectangle]::new(414, 442, 148, 42)
$script:logsButton.Fill = $script:cream
$script:logsButton.FillHover = $script:cardHover
$script:logsButton.FillDown = $script:cardDown
$script:logsButton.Ink = $script:inkSoft
$script:logsButton.Add_Click({ if (Test-Path -LiteralPath $launcherLogs) { Start-Process -FilePath 'explorer.exe' -ArgumentList @($launcherLogs) } })
$script:window.Controls.Add($script:logsButton)

$script:closeButton = New-Object ClaudePill
$script:closeButton.Text = '×'
$script:closeButton.Bounds = [System.Drawing.Rectangle]::new(646, 16, 30, 30)
$script:closeButton.Corner = 8
$script:closeButton.Fill = $script:cream
$script:closeButton.FillHover = $script:cardHover
$script:closeButton.FillDown = $script:cardDown
$script:closeButton.Ink = $script:inkSoft
$script:closeButton.Font = [System.Drawing.Font]::new('Microsoft YaHei UI', 12)
$script:closeButton.Add_Click({ $script:window.Close() })
$script:hero.Controls.Add($script:closeButton)

$script:minButton = New-Object ClaudePill
$script:minButton.Text = '–'
$script:minButton.Bounds = [System.Drawing.Rectangle]::new(608, 16, 30, 30)
$script:minButton.Corner = 8
$script:minButton.Fill = $script:cream
$script:minButton.FillHover = $script:cardHover
$script:minButton.FillDown = $script:cardDown
$script:minButton.Ink = $script:inkSoft
$script:minButton.Font = [System.Drawing.Font]::new('Microsoft YaHei UI', 12)
$script:minButton.Add_Click({ $script:window.WindowState = 'Minimized' })
$script:hero.Controls.Add($script:minButton)

$script:hero.Add_MouseDown({ $script:window.DragWindow() })
$script:window.Add_MouseDown({ $script:window.DragWindow() })
$script:window.Add_KeyDown({
    param($sender, $e)
    if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Escape -and -not $script:busy) { $script:window.Close() }
})

$script:cards.Add_Paint({
    param($sender, $e)
    $g = $e.Graphics
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
    $g.Clear($script:cream)
    $index = 0
    foreach ($row in $script:rows) {
        $top = [float]($index * 56)
        $rect = [System.Drawing.RectangleF]::new(0, $top, [float]($sender.Width - 1), 48)
        $path = New-RoundPath $rect 12
        $fill = [System.Drawing.SolidBrush]::new($script:card)
        $g.FillPath($fill, $path)
        $fill.Dispose()
        $border = [System.Drawing.Pen]::new($script:lineCol)
        $g.DrawPath($border, $path)
        $border.Dispose()
        $path.Dispose()

        $tone = Get-ToneColor $row.Tone
        $mid = $top + 24
        $halo = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(40, $tone.R, $tone.G, $tone.B))
        $g.FillEllipse($halo, [float]16, [float]($mid - 12), [float]24, [float]24)
        $halo.Dispose()
        $dot = [System.Drawing.SolidBrush]::new($tone)
        $g.FillEllipse($dot, [float]22, [float]($mid - 6), [float]12, [float]12)
        $dot.Dispose()

        [System.Windows.Forms.TextRenderer]::DrawText($g, $row.Label, $script:fontLabel, [System.Drawing.Rectangle]::new(48, [int]$top + 8, 150, 32), $script:ink, [System.Windows.Forms.TextFormatFlags]::VerticalCenter)
        $valueColor = if ($row.Tone -eq 'bad') { $script:toneBad } elseif ($row.Tone -eq 'ok') { $script:ink } else { $script:inkSoft }
        $flags = [System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::EndEllipsis -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix
        [System.Windows.Forms.TextRenderer]::DrawText($g, $row.Value, $script:fontValue, [System.Drawing.Rectangle]::new(196, [int]$top + 8, $sender.Width - 216, 32), $valueColor, $flags)
        $index++
    }
})

$script:logPanel.Add_Paint({
    param($sender, $e)
    $g = $e.Graphics
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
    $g.Clear($script:cream)
    $lines = @($script:messages)
    if ($lines.Count -eq 0) { $lines = @('准备就绪 · 点击「检查并启动」开始体检') }
    $y = 0
    foreach ($line in $lines) {
        [System.Windows.Forms.TextRenderer]::DrawText($g, '›', $script:fontLog, [System.Drawing.Rectangle]::new(0, $y, 14, 20), $script:coral, [System.Windows.Forms.TextFormatFlags]::VerticalCenter)
        [System.Windows.Forms.TextRenderer]::DrawText($g, $line, $script:fontLog, [System.Drawing.Rectangle]::new(14, $y, $sender.Width - 20, 20), $script:inkSoft, ([System.Windows.Forms.TextFormatFlags]::VerticalCenter -bor [System.Windows.Forms.TextFormatFlags]::EndEllipsis -bor [System.Windows.Forms.TextFormatFlags]::NoPrefix))
        $y += 20
    }
})


function Show-Progress([string]$Text) {
    Write-StartupPhase $Text
    if ([string]::IsNullOrWhiteSpace($Text)) { return }
    [void]$script:messages.Add($Text)
    while ($script:messages.Count -gt 2) { $script:messages.RemoveAt(0) }
    $script:logPanel.Invalidate()
    [System.Windows.Forms.Application]::DoEvents()
}

function Set-StatusRows($State) {
    if ($State.persona -like '已就绪*') { $personaTone = 'ok' }
    elseif ($State.persona -like '已急停*') { $personaTone = 'warn' }
    else { $personaTone = 'bad' }
    if ($State.onebot -like '*已连接*') { $onebotTone = 'ok' }
    elseif ($State.onebot -eq '未启动') { $onebotTone = 'bad' }
    else { $onebotTone = 'warn' }
    if ($State.qq -like '*已在线*') { $qqTone = 'ok' }
    elseif ($State.qq -like 'QQ 尚未在线*') { $qqTone = 'bad' }
    else { $qqTone = 'warn' }
    if ($State.compaction -like '*成功执行*') { $compactionTone = 'ok' }
    elseif ($State.compaction -like '*关闭*' -or $State.compaction -like '*未成功*' -or $State.compaction -like '*尚未就绪*') { $compactionTone = 'warn' }
    else { $compactionTone = 'wait' }

    $script:rows[0].Value = [string]$State.persona; $script:rows[0].Tone = $personaTone
    $script:rows[1].Value = [string]$State.onebot; $script:rows[1].Tone = $onebotTone
    $script:rows[2].Value = [string]$State.qq; $script:rows[2].Tone = $qqTone
    $script:rows[3].Value = [string]$State.compaction; $script:rows[3].Tone = $compactionTone
    $script:cards.Invalidate()
}

function Wait-ForPort([int]$Port, [int]$Seconds) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (Test-LocalPort $Port) { return $true }
        [System.Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Start-MissingServices {
    $script:busy = $true
    $script:hero.Busy = $true
    foreach ($row in $script:rows) { $row.Value = '检测中…'; $row.Tone = 'wait' }
    $script:cards.Invalidate()
    $script:logPanel.Invalidate()
    $script:retryButton.Enabled = $false
    $script:closeButton.Enabled = $false
    $script:minButton.Enabled = $false
    try {
        Show-Progress '正在检查已有服务，已运行的服务会直接复用。'
        if (-not (Read-PersonaHealth)) {
            if ((Test-LocalPort 3188) -or (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)) {
                Show-Progress 'DSH 已在运行，但插件未就绪。请从 DSH 应用菜单重启或检查插件配置。'
            } elseif (Test-Path -LiteralPath $dshShortcutPath) {
                Show-Progress '正在启动 DSH…'
                Start-Process -FilePath $dshShortcutPath -WindowStyle Hidden | Out-Null
                [void](Wait-ForPort 3188 45)
            } else { Show-Progress '找不到 DeepSeek Harness 桌面快捷方式，请先打开 DSH。' }
        }
        if (-not (Test-LocalPort 6099)) {
            if (Get-Process -Name 'napimain' -ErrorAction SilentlyContinue) { Show-Progress 'NapCat 启动进程已存在，请检查 QQ 登录窗口。' }
            elseif (Test-Path -LiteralPath $napLoaderPath) {
                Show-Progress '正在启动 NapCat。若 QQ 要求扫码，请完成登录。'
                Start-Process -FilePath $napLoaderPath -WorkingDirectory $NapCatRoot -WindowStyle Hidden | Out-Null
                [void](Wait-ForPort 6099 30)
            } else { Show-Progress '找不到 NapCat 启动文件，请检查安装目录。' }
        }
        $currentState = Get-BridgeState
        Set-StatusRows $currentState
        Show-Progress ('检查完成 · ' + (Get-Date).ToString('HH:mm:ss'))
        Show-Progress '关闭此窗口后，已启动的服务继续运行。'
    } catch {
        Write-StartupPhase ('services-failed line=' + $_.InvocationInfo.ScriptLineNumber + ' type=' + $_.Exception.GetType().FullName + ' message=' + $_.Exception.Message)
        Show-Progress '启动未完成。请检查安装目录或使用下方按钮打开启动日志。'
    } finally {
        $script:busy = $false
        $script:hero.Busy = $false
        $script:retryButton.Enabled = $true
        $script:closeButton.Enabled = $true
        $script:minButton.Enabled = $true
    }
}

$script:retryButton.Add_Click({ Start-MissingServices })
$script:window.Add_Shown({ $script:hero.StartAnimation(); Start-MissingServices })
Write-StartupPhase 'showing-window'
try { [void]$script:window.ShowDialog() } finally {
    Write-StartupPhase 'window-closed'
    $script:hero.StopAnimation()
    $script:window.Dispose()
    $launchMutex.ReleaseMutex()
    $launchMutex.Dispose()
}
