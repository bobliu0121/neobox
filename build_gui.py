"""NeoBox Windows build dashboard. Opening this file never starts a build."""
import ctypes as ct
import math
import os
import queue
import re
import subprocess
import sys
import threading
import time
import tkinter as tk
from collections import deque
from datetime import datetime, timedelta
from pathlib import Path
from tkinter import filedialog, messagebox, ttk

from scripts.build_runner import Build, Directories, Estimate, Options, ROOT, SETTINGS, STAGES, clean_line


TITLE = "NeoBox  ·  构建工作台"
BG, PANEL, BORDER = "#080F1B", "#101D2F", "#243750"
INK, MUTED, DIM = "#EDF5FF", "#A0B4CC", "#758BA7"
CYAN, VIOLET, GREEN, RED = "#47D9FF", "#B19BFF", "#4DE1AF", "#FF808D"
NIGHT, TOOLBAR, CONTROL = "#080F1C", "#142239", "#1D334C"
FONT, MONO = "Microsoft YaHei UI", "Consolas"
MAX_LINES = 6000


def duration(seconds):
    hours, rest = divmod(max(0, int(seconds)), 3600)
    minutes, seconds = divmod(rest, 60)
    return f"{hours:02}:{minutes:02}:{seconds:02}"


def memory_size(mib):
    return f"{mib / 1024:.2f} GB" if mib >= 1024 else f"{mib:.0f} MB"


def label(parent, text, size=10, color=INK, bold=False, family=FONT, **kw):
    return tk.Label(parent, text=text, fg=color, bg=parent["bg"], anchor="w", bd=0,
                    font=(family, size, "bold" if bold else "normal"), **kw)


def card(parent, color=PANEL):
    return tk.Frame(parent, bg=color, highlightthickness=1, highlightbackground=BORDER)


def button(parent, text, action, bg=CONTROL, fg=INK, padx=13, pady=6):
    b = tk.Button(parent, text=text, command=action, bg=bg, fg=fg,
                  activebackground="#92E8FF", activeforeground=BG, disabledforeground=DIM,
                  bd=0, relief="flat", cursor="hand2", padx=padx, pady=pady,
                  font=(FONT, 10, "bold"), highlightthickness=0)
    return b


def check(parent, title, var, callback):
    # Tk on Windows otherwise draws a bright system checkbox on a dark background.
    images = []
    for checked in (False, True):
        icon = tk.PhotoImage(width=23, height=16)
        icon.put(CYAN if checked else DIM, to=(0, 0, 16, 16))
        if checked:
            for x, y in enumerate((7, 8, 9, 10, 9, 8, 7, 6, 5, 4), 3):
                icon.put(BG, to=(x, y, x + 2, y + 2))
        else:
            icon.put(NIGHT, to=(1, 1, 15, 15))
        images.append(icon)
    cb = tk.Checkbutton(parent, text=title, variable=var, command=callback,
                        image=images[0], selectimage=images[1], indicatoron=False,
                        compound="left", anchor="w", selectcolor=parent["bg"],
                        bg=parent["bg"], activebackground=CONTROL, activeforeground=CYAN,
                        fg=INK, disabledforeground=DIM, relief="flat", offrelief="flat",
                        overrelief="flat", highlightthickness=0, bd=0, padx=2, pady=4,
                        cursor="hand2", font=(FONT, 10))
    cb.images = images
    return cb


class Metric:
    def __init__(self, parent, col, title, color=None):
        box = card(parent)
        box.grid(row=0, column=col, sticky="nsew", padx=(0 if not col else 5, 0 if col == 3 else 5))
        row = tk.Frame(box, bg=PANEL)
        row.pack(fill="x", padx=12, pady=(10, 3))
        label(row, title, 9, MUTED).pack(side="left")
        self.color = color
        if color:
            self.points = deque(maxlen=48)
            self.chart = tk.Canvas(row, bg=PANEL, width=64, height=22, highlightthickness=0)
            self.chart.pack(side="right", fill="x", expand=True, padx=(8, 0))
            self.chart.bind("<Configure>", self.draw)
        else:
            label(row, "◷", 12, DIM).pack(side="right")
        self.value = label(box, "", 16, color or INK, True, MONO)
        self.value.pack(fill="x", padx=12)
        self.note = label(box, "", 9, MUTED)
        self.note.pack(fill="x", padx=12, pady=(3, 10))

    def set(self, value, note, sample=None):
        self.value.config(text=value)
        self.note.config(text=note)
        if self.color:
            if sample is None:
                self.points.clear()
            else:
                self.points.append(sample)
            self.draw()

    def draw(self, event=None):
        c = self.chart
        c.delete("all")
        w, h = c.winfo_width(), c.winfo_height() - 3
        if w < 5 or h < 5:
            return
        for x in range(0, w, 10):
            c.create_line(x, 1, x, h, fill="#20324B")
        values = [0] * (self.points.maxlen - len(self.points)) + list(self.points)
        ceiling = max(max(values), 100 if self.color == CYAN else 1)
        points = [(i * (w - 3) / (len(values) - 1), h - (h - 3) * v / ceiling)
                  for i, v in enumerate(values)]
        c.create_polygon((0, h), *points, (w, h), fill="#124357" if self.color == CYAN else "#322E59")
        c.create_line(*points, fill=self.color, width=2)
        x, y = points[-1]
        c.create_oval(x-2, y-2, x+2, y+2, fill=self.color, outline="")


class Dashboard:
    def __init__(self, root, settings=SETTINGS):
        self.root = root
        self.settings = settings
        self.dirs = Directories.load(settings)
        self.path_pending = None
        self.saved_dirs = self.dirs
        self.project = tk.StringVar(value=str(self.dirs.root))
        self.area = tk.StringVar(value=str(self.dirs.area))
        self.path_controls = []
        self.valid = False
        root.title(TITLE)
        root.configure(bg=BG)
        sw, sh = root.winfo_screenwidth(), root.winfo_screenheight()
        width, height = min(1180, sw - 60), min(765, sh - 102)
        root.geometry(f"{width}x{height}+{max(0, (sw-width)//2)}+{max(0, (sh-height-55)//2)}")
        root.minsize(880, 620)
        root.protocol("WM_DELETE_WINDOW", self.close)
        root.bind("<F5>", lambda _: self.start())
        root.bind("<Control-s>", lambda _: self.save_log())
        root.bind("<Control-S>", lambda _: self.save_log())
        self.events = queue.Queue()
        self.build = self.estimate = None
        self.running = self.closing = False
        self.result = None
        self.last_sample = self.cpu_peak = self.mem_peak = 0
        self.logs = deque(maxlen=MAX_LINES)
        self.web = tk.BooleanVar(value=True)
        self.monitor = tk.BooleanVar(value=True)
        self.portable = tk.BooleanVar()
        self.zip = tk.BooleanVar()
        self.follow = tk.BooleanVar(value=True)
        self.problems = tk.BooleanVar()
        self.body = tk.Frame(root, bg=BG)
        self.body.pack(fill="both", expand=True, padx=20, pady=(14, 12))
        self.header()
        self.path = label(self.body, "", 9, MUTED)
        self.path.pack(side="bottom", fill="x", pady=(8, 0))
        self.sidebar()
        self.main = tk.Frame(self.body, bg=BG)
        self.main.pack(side="left", fill="both", expand=True)
        self.progress_panel()
        stats = tk.Frame(self.main, bg=BG)
        stats.pack(fill="x", pady=12)
        for i in range(4):
            stats.columnconfigure(i, weight=1, uniform="stats")
        self.cpu = Metric(stats, 0, "构建 CPU", CYAN)
        self.memory = Metric(stats, 1, "构建内存", VIOLET)
        self.elapsed = Metric(stats, 2, "已用时间")
        self.eta = Metric(stats, 3, "预计剩余")
        self.console()
        self.apply_paths()
        self.append("点击「开始编译」或按 F5 启动 Release 构建。", "info")
        self.append("默认只编译。勾选「打包便携版」可生成独立目录，并可选择 ZIP。")
        self.root.after(100, self.poll)

    def header(self):
        row = tk.Frame(self.body, bg=BG)
        row.pack(fill="x", pady=(0, 14))
        try:
            self.icon = tk.PhotoImage(file=str(ROOT / "src-tauri/icons/32x32.png"))
            self.root.iconphoto(True, self.icon)
            tk.Label(row, image=self.icon, bg=BG).pack(side="left", padx=(0, 10))
        except tk.TclError:
            pass
        label(row, "NeoBox", 18, INK, True, "Segoe UI").pack(side="left")
        label(row, "构建工作台", 12, MUTED, True).pack(side="left", padx=(9, 16))
        self.version = label(row, "", 10, CYAN, True, MONO, padx=9, pady=4)
        self.version.config(bg="#103145")
        self.version.pack(side="left")
        self.action = button(row, "▶   开始编译", self.start, CYAN, BG, padx=22, pady=9)
        self.action.pack(side="right")
        self.open_button = button(row, "打开输出目录", self.open_output, padx=16, pady=9)
        self.open_button.pack(side="right", padx=12)

    def sidebar(self):
        side = tk.Frame(self.body, bg=BG, width=274)
        side.pack(side="left", fill="y", padx=(0, 14))
        side.pack_propagate(False)
        box = card(side)
        box.pack(fill="x")
        head = tk.Frame(box, bg=PANEL)
        head.pack(fill="x", padx=15, pady=(12, 6))
        label(head, "工作目录", 11, bold=True).pack(side="left")
        reset = button(head, "恢复默认", self.reset_paths, PANEL, CYAN, 0, 1)
        reset.pack(side="right")
        self.path_controls.append(reset)
        for title, var in (("项目主目录", self.project), ("编译区", self.area)):
            label(box, title, 9, MUTED).pack(fill="x", padx=16, pady=(5, 4))
            line = tk.Frame(box, bg=NIGHT, highlightthickness=1, highlightbackground=BORDER)
            line.pack(fill="x", padx=15, pady=(0, 4))
            browse = button(line, "浏览", lambda v=var, t=title: self.browse(v, t), CONTROL, CYAN, 8, 4)
            browse.pack(side="right")
            entry = tk.Entry(line, textvariable=var, bg=NIGHT, fg=INK, width=1, bd=0,
                             disabledbackground=NIGHT, disabledforeground=DIM, insertbackground=CYAN,
                             font=(MONO, 10), selectbackground="#24578B", highlightthickness=0)
            entry.pack(side="left", fill="x", expand=True, padx=8)
            entry.bind("<FocusIn>", lambda event, f=line: f.config(highlightbackground=CYAN))
            entry.bind("<FocusOut>", lambda event, f=line: f.config(highlightbackground=BORDER))
            entry.bind("<Return>", lambda _: self.apply_paths())
            entry.after_idle(entry.xview_moveto, 1)
            var.trace_add("write", self.edit_paths)
            self.path_controls.extend((entry, browse))
        self.path_state = label(box, "", 9, MUTED, wraplength=240, justify="left")
        self.path_state.pack(fill="x", padx=16, pady=(5, 12))

        modes = card(side)
        modes.pack(fill="both", expand=True, pady=(12, 0))
        label(modes, "构建选项", 11, bold=True).pack(fill="x", padx=16, pady=(12, 6))
        self.checks = []
        for name, var, hint in (("编译前端", self.web, "Vite"), ("编译监视器", self.monitor, ".NET"),
                                ("打包便携版", self.portable, "Portable"), ("生成 ZIP", self.zip, "ZIP")):
            if var is self.portable:
                tk.Frame(modes, bg=BORDER, height=1).pack(fill="x", padx=16, pady=6)
            row = tk.Frame(modes, bg=PANEL)
            row.pack(fill="x", padx=15, expand=True)
            label(row, hint, 10, DIM, family=MONO).pack(side="right")
            cb = check(row, name, var, self.packaging_changed if var is self.portable else self.options_changed)
            cb.pack(side="left", fill="x", expand=True)
            self.checks.append(cb)
        self.mode_note = label(modes, "", 9, MUTED, wraplength=240, justify="left")
        self.mode_note.pack(fill="x", padx=16, pady=(7, 13))

    def browse(self, var, title):
        folder = Path(var.get().strip().strip('"'))
        path = filedialog.askdirectory(parent=self.root, title="选择" + title,
                                       initialdir=folder if folder.is_dir() else ROOT)
        if path:
            var.set(str(Path(path)))
            self.apply_paths()

    def reset_paths(self):
        defaults = Directories()
        self.project.set(str(defaults.root))
        self.area.set(str(defaults.area))
        self.apply_paths()

    def edit_paths(self, *_):
        if self.path_pending:
            self.root.after_cancel(self.path_pending)
        self.path_state.config(text="正在编辑…", fg=MUTED)
        self.path_pending = self.root.after(500, self.apply_paths)

    def apply_paths(self):
        if self.path_pending:
            self.root.after_cancel(self.path_pending)
            self.path_pending = None
        if self.running:
            return False
        try:
            chosen = Directories(*(Path(os.path.expandvars(v.get().strip().strip('"'))).expanduser()
                                   for v in (self.project, self.area)))
            version = chosen.version()
            chosen.validate_area()
        except (OSError, ValueError, RuntimeError) as exc:
            self.valid = False
            self.path_state.config(text=str(exc) if isinstance(exc, ValueError) else "目录不可用，请检查路径", fg=RED)
            self.version.config(text="RELEASE")
            self.action.config(state="disabled")
            self.open_button.config(state="disabled")
            self.path.config(text="请检查左侧的工作目录")
            self.options_changed()
            self.status.config(text="●  等待配置", fg=RED)
            return False
        self.version.config(text=f"v{version}  /  RELEASE")
        self.valid = True
        self.action.config(state="normal")
        self.open_button.config(state="normal")
        try:
            if chosen != self.saved_dirs:
                chosen.save(self.settings)
                self.saved_dirs = chosen
            self.path_state.config(text="✓  目录已确认" if chosen == Directories() else "✓  已保存到本机", fg=GREEN)
        except OSError:
            self.path_state.config(text="本次有效，无法保存目录设置", fg=RED)
        self.dirs = chosen
        self.options_changed()
        return True

    def progress_panel(self):
        box = card(self.main)
        box.pack(fill="x")
        self.dial = tk.Canvas(box, width=126, height=126, bg=PANEL, highlightthickness=0)
        self.dial.pack(side="left", padx=(12, 18), pady=11)
        self.percent = label(self.dial, "0%", 17, CYAN, True, MONO)
        self.percent.place(relx=.5, rely=.45, anchor="center")
        label(self.dial, "总进度", 9, MUTED).place(relx=.5, rely=.63, anchor="center")
        area = tk.Frame(box, bg=PANEL)
        area.pack(side="left", fill="both", expand=True, padx=(0, 18), pady=(15, 12))
        self.status = label(area, "●  就绪", 13, CYAN, True)
        self.status.pack(fill="x")
        self.detail = label(area, "", 10, MUTED)
        self.detail.pack(fill="x", pady=(4, 9))
        self.timeline = tk.Canvas(area, height=49, bg=PANEL, highlightthickness=0)
        self.timeline.pack(fill="x", expand=True)
        self.timeline.bind("<Configure>", lambda _: self.draw_progress())

    def console(self):
        box = card(self.main, NIGHT)
        box.pack(fill="both", expand=True)
        row = tk.Frame(box, bg=TOOLBAR)
        row.pack(fill="x")
        label(row, ">_", 12, CYAN, True, MONO).pack(side="left", padx=(13, 7), pady=8)
        label(row, "实时日志", 10, INK, True).pack(side="left")
        self.log_count = label(row, "", 9, MUTED)
        self.log_count.pack(side="left", padx=7)
        for text, callback in (("导出日志", self.save_log), ("清空", self.clear_log)):
            button(row, text, callback, TOOLBAR, CYAN, padx=6, pady=3).pack(side="right", padx=4)
        for title, var, cmd in (("自动滚动", self.follow, self.scroll),
                                ("仅警告和错误", self.problems, self.refresh_log)):
            check(row, title, var, cmd).pack(side="right", padx=5)
        style = ttk.Style(self.root)
        style.theme_use("clam")
        style.configure("Vertical.TScrollbar", troughcolor=NIGHT, background=BORDER, bordercolor=NIGHT,
                        lightcolor=BORDER, darkcolor=BORDER, arrowcolor=MUTED, arrowsize=11)
        style.map("Vertical.TScrollbar", background=[("active", DIM)])
        scroll = ttk.Scrollbar(box)
        scroll.pack(side="right", fill="y")
        self.log = tk.Text(box, bg=NIGHT, fg="#C5D2E6", font=(MONO, 11), wrap="word", height=5,
                           bd=0, highlightthickness=0, padx=14, pady=12, spacing3=4,
                           state="disabled", selectbackground="#195682", yscrollcommand=scroll.set)
        scroll.config(command=self.log.yview)
        self.log.pack(fill="both", expand=True)
        for name, color in (("stamp", DIM), ("info", CYAN), ("ok", GREEN),
                            ("warn", "#FEC677"), ("error", RED)):
            self.log.tag_configure(name, foreground=color)

    def options(self):
        return Options(self.web.get(), self.monitor.get(), self.portable.get(), self.zip.get())

    def packaging_changed(self):
        self.zip.set(self.portable.get())
        self.options_changed()

    def options_changed(self):
        self.checks[-1].config(state="normal" if self.portable.get() else "disabled")
        self.estimate = self.result = self.build = None
        self.reset_metrics()
        self.action.config(text="▶   开始编译")
        if self.valid:
            self.status.config(text="●  准备就绪", fg=GREEN)
        options = self.options()
        self.output = (self.dirs.root / "artifacts" if options.portable else
                       self.dirs.area / "target" / "release")
        mode = "仅编译" if not options.portable else "生成便携目录" + ("和 ZIP" if options.zip else "")
        cached = [STAGES[s] for s in ("web", "monitor") if s not in options.stages()]
        self.detail.config(text=f"Release    /    {mode}    /    {len(options.stages())} 个阶段")
        self.mode_note.config(text=("将复用已有" + "、".join(cached) if cached else
                                    "便携版保存在项目的 artifacts 目录" if options.portable else
                                    "仅编译，保留现有便携包。"))
        if self.valid:
            self.output_label()
        self.draw_progress()

    def output_label(self):
        self.path.config(text=f"输出目录    {self.output}")

    def reset_metrics(self):
        self.cpu.set("0.0%", "本次构建及子进程")
        self.memory.set("0 MB", "已提交内存")
        self.elapsed.set("00:00:00", "等待启动")
        self.eta.set("--:--:--", "按阶段耗时估算")

    def draw_progress(self):
        est = self.estimate
        stages = est.stages if est else self.options().stages()
        progress = est.snapshot()[0] if est else 0
        color = {"success": GREEN, "failed": RED, "cancelled": MUTED}.get(self.result, CYAN)
        self.percent.config(text=f"{progress:.0f}%" if progress in (0, 100) else f"{progress:.1f}%", fg=color)
        c = self.dial
        c.delete("all")
        for i in range(60):
            angle = math.radians(i * 6 - 90)
            dx, dy = math.cos(angle), math.sin(angle)
            radius = 55 if i % 5 == 0 else 58
            c.create_line(63+radius*dx, 63+radius*dy, 63+61*dx, 63+61*dy,
                          fill=color if i % 5 == 0 else "#38546E", width=1)
        c.create_oval(14, 14, 112, 112, outline="#223C55", width=6)
        if progress:
            c.create_arc(14, 14, 112, 112, start=90, extent=-min(progress * 3.6, 359.99),
                         outline=color, width=6, style="arc")
        angle = math.radians(progress * 3.6 - 90)
        x, y = 63 + 49 * math.cos(angle), 63 + 49 * math.sin(angle)
        c.create_oval(x-4, y-4, x+4, y+4, fill=color, outline="")
        c = self.timeline
        c.delete("all")
        gap = (c.winfo_width() - 72) / (len(STAGES) - 1)
        if gap <= 1:
            return
        for i, (stage, title) in enumerate(STAGES.items()):
            x = 36 + i * gap
            done = est and (est.success and stage in stages or stage in est.times)
            current = est and stage == est.current
            accent = GREEN if done else color if current else MUTED if stage in stages else DIM
            if i:
                c.create_line(x-gap+12, 12, x-12, 12, fill=accent if done or current else BORDER, width=2)
            c.create_oval(x-10, 2, x+10, 22, outline=accent if stage in stages else BORDER,
                          fill=accent if current or done else NIGHT)
            step = str(stages.index(stage)+1) if stage in stages else "–"
            c.create_text(x, 12, text="✓" if done else step, fill=BG if current or done else accent,
                          font=(FONT, 9, "bold"))
            c.create_text(x, 38, text=title, fill=accent, font=(FONT, 9))

    def start(self):
        if self.running or not self.apply_paths():
            return
        options = self.options()
        self.build = Build(options, self.events, self.dirs.root, self.dirs.area)
        self.estimate = Estimate(options, not (self.build.target / "release/deps").is_dir())
        self.running, self.result = True, None
        self.output = self.build.output
        self.output_label()
        self.clear_log()
        self.problems.set(False)
        self.reset_metrics()
        self.cpu_peak = self.mem_peak = self.last_sample = 0
        self.start_clock = datetime.now().strftime("%H:%M:%S")
        self.action.config(text="■   停止编译", bg=RED, command=self.stop)
        self.status.config(text="●  构建中", fg=CYAN)
        self.detail.config(text="检查构建环境…")
        for cb in self.checks + self.path_controls:
            cb.config(state="disabled")
        self.append("开始构建    " + "  →  ".join(STAGES[s] for s in options.stages()), "info")
        if not options.web or not options.monitor:
            self.append("未勾选的编译步骤将复用上次产物，相关源码修改不会生效。", "warn")
        self.draw_progress()
        threading.Thread(target=self.build.run, name="build-worker", daemon=True).start()

    def stop(self):
        if self.running and not self.build.cancelled:
            try:
                self.build.cancel()
            except OSError as exc:
                self.append(clean_line(f"无法停止构建：{exc}"), "error")
                self.closing = False
                return
            self.action.config(text="正在停止…", state="disabled")
            self.detail.config(text="等待构建进程退出和临时目录清理…")

    def close(self):
        if not self.running:
            if self.path_pending:
                self.apply_paths()
            self.root.destroy()
        elif messagebox.askyesno("退出工作台", "构建正在进行，是否停止本次构建并退出？", parent=self.root):
            self.closing = True
            self.stop()

    def finish(self, result):
        self.running, self.result = False, result
        try:
            self.estimate.finish(result == "success")
        except OSError as exc:
            self.append(clean_line(f"无法保存耗时记录：{exc}"), "warn")
        text, color, kind = {"success": ("构建成功", GREEN, "ok"),
                             "failed": ("构建失败", RED, "error"),
                             "cancelled": ("已停止", MUTED, "warn")}[result]
        self.status.config(text="●  " + text, fg=color)
        elapsed = duration(self.estimate.snapshot()[1])
        self.detail.config(text=f"用时 {elapsed}    ·    " + {
            "success": "可打开输出目录查看产物", "failed": "请查看日志中的错误信息",
            "cancelled": "本次构建未完成"}[result])
        self.append(f"{text}    用时 {elapsed}", kind)
        self.elapsed.set(elapsed, f"结束于 {datetime.now():%H:%M:%S}")
        self.eta.set("00:00:00" if result == "success" else "--:--:--", text)
        self.cpu.set("0.0%", f"峰值  {self.cpu_peak:.1f}%", 0)
        self.memory.set("0 MB", f"峰值  {memory_size(self.mem_peak)}", 0)
        self.action.config(text="▶   重新编译", bg=CYAN, state="normal", command=self.start)
        for cb in self.checks + self.path_controls:
            cb.config(state="normal")
        if not self.portable.get():
            self.checks[-1].config(state="disabled")
        self.draw_progress()

    def update_metrics(self):
        est = self.estimate
        _, elapsed, remaining = est.snapshot()
        self.elapsed.set(duration(elapsed), "开始于 " + self.start_clock)
        if remaining is None:
            self.eta.set("--:--:--", "耗时超出估算" if est.current else "等待开始")
        else:
            end = datetime.now() + timedelta(seconds=remaining)
            source = "历史估算" if est.learned else "首次粗估"
            self.eta.set(duration(max(1, remaining)), f"{source}  {end:%H:%M}")
        if est.current and not self.build.cancelled:
            info = STAGES[est.current]
            if est.count:
                info += f"    {est.count[0]} / {est.count[1]}"
            info += "    ·    阶段用时 " + duration(time.monotonic() - est.since)
            self.detail.config(text=info)
        try:
            cpu, mem = self.build.sample()
        except OSError:
            cpu, mem = None, None
        if cpu is not None:
            self.cpu_peak = max(cpu, self.cpu_peak)
            self.cpu.set(f"{cpu:.1f}%", f"峰值  {self.cpu_peak:.1f}%", cpu)
        else:
            self.cpu.set("—", "暂时无法采样")
        if mem is not None:
            self.mem_peak = max(mem, self.mem_peak)
            self.memory.set(memory_size(mem), f"峰值  {memory_size(self.mem_peak)}", mem)
        else:
            self.memory.set("—", "暂时无法采样")
        self.draw_progress()

    def poll(self):
        try:
            for _ in range(120):
                try:
                    event, value = self.events.get_nowait()
                except queue.Empty:
                    break
                if event == "log":
                    self.estimate.observe(value)
                    self.append(value)
                elif event == "stage":
                    self.estimate.stage(*value)
                elif event == "done":
                    self.finish(value)
                    if self.closing:
                        self.root.destroy()
                        return
            now = time.monotonic()
            if self.running and now - self.last_sample >= 0.8:
                self.last_sample = now
                self.update_metrics()
        finally:
            if not self.closing or self.running:
                self.root.after(100, self.poll)

    def append(self, line, kind=None):
        if not kind:
            if re.search(r"\berror\b|失败|错误|异常|panic", line, re.I) and "0 个错误" not in line:
                kind = "error"
            elif re.search(r"\bwarn(ing)?\b|警告", line, re.I):
                kind = "warn"
            elif line.startswith("==="):
                kind = "info"
            else:
                kind = "normal"
        entry = (datetime.now().strftime("%H:%M:%S"), line, kind)
        expired = self.logs[0] if len(self.logs) == MAX_LINES else None
        self.logs.append(entry)
        self.log_count.config(text=f"{len(self.logs):,} 行")
        self.log.config(state="normal")
        if expired and self.visible(expired[2]):
            self.log.delete("1.0", "2.0")
        self.insert(entry)
        self.log.config(state="disabled")
        self.scroll()

    def visible(self, kind):
        return not self.problems.get() or kind in ("error", "warn")

    def insert(self, entry):
        stamp, text, kind = entry
        if self.visible(kind):
            self.log.insert("end", stamp + "  ", "stamp", text + "\n", kind)

    def scroll(self):
        if self.follow.get():
            self.log.see("end")

    def refresh_log(self):
        self.log.config(state="normal")
        self.log.delete("1.0", "end")
        for entry in self.logs:
            self.insert(entry)
        self.log.config(state="disabled")
        self.scroll()

    def clear_log(self):
        self.logs.clear()
        self.log_count.config(text="0 行")
        self.refresh_log()

    def save_log(self):
        name = filedialog.asksaveasfilename(parent=self.root, title="导出全部保留日志",
                                           initialfile=f"NeoBox-{datetime.now():%Y%m%d-%H%M%S}.log",
                                           defaultextension=".log", filetypes=[("日志", "*.log")])
        if name:
            try:
                Path(name).write_text("".join(f"{stamp}  {line}\n" for stamp, line, _ in self.logs),
                                      encoding="utf-8-sig")
            except OSError as exc:
                messagebox.showerror("日志导出失败", str(exc), parent=self.root)

    def open_output(self):
        folder = self.output
        if not folder.is_dir() and self.portable.get():
            folder = self.dirs.root / "artifacts"
        if not folder.is_dir():
            messagebox.showinfo("输出目录", "目录尚未生成，请在构建完成后打开。", parent=self.root)
            return
        try:
            os.startfile(folder)
        except OSError as exc:
            messagebox.showerror("无法打开目录", str(exc), parent=self.root)


def main():
    kernel = ct.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.restype = ct.c_void_p
    mutex = kernel.CreateMutexW(None, False, r"Local\NeoBox.BuildDashboard")
    if mutex and ct.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
        user = ct.windll.user32
        handle = user.FindWindowW(None, TITLE)
        if handle:
            if user.IsIconic(handle):
                user.ShowWindow(handle, 9)  # SW_RESTORE
            user.SetForegroundWindow(handle)
        kernel.CloseHandle(ct.c_void_p(mutex))
        return
    try:
        window = tk.Tk()
        window.withdraw()
        try:
            Dashboard(window)
        except Exception as error:
            messagebox.showerror("无法启动 NeoBox 构建工作台", str(error), parent=window)
            window.destroy()
            return
        window.update_idletasks()
        hwnd = ct.windll.user32.GetParent(window.winfo_id())
        dark = ct.c_int(1)
        ct.windll.dwmapi.DwmSetWindowAttribute(hwnd, 20, ct.byref(dark), ct.sizeof(dark))
        window.deiconify()
        window.mainloop()
    finally:
        if mutex:
            kernel.CloseHandle(ct.c_void_p(mutex))


if __name__ == "__main__":
    # Direct .py file association uses the console version of Python.
    pythonw = Path(sys.executable).with_name("pythonw.exe")
    if os.name == "nt" and ct.windll.kernel32.GetConsoleWindow() and pythonw.is_file():
        subprocess.Popen([str(pythonw), "-B", str(ROOT / "build-gui.pyw")],
                         creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        main()
