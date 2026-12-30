"""Windows build worker for the NeoBox Tk front end. Uses only the standard library."""
import ctypes as ct
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from ctypes import wintypes as wt
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
RUST = Path(r"C:\rust")
HISTORY = Path(os.getenv("LOCALAPPDATA", Path.home())) / "NeoBox" / "BuildGUI" / "times.json"
SETTINGS = HISTORY.with_name("paths.json")
STAGES = {"web": "前端", "monitor": "监视器", "rust": "Rust 主程序",
          "portable": "便携版", "zip": "ZIP 压缩"}
DEFAULT_SECONDS = {"web": 50, "monitor": 10, "rust": 1200, "portable": 5, "zip": 15}
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
CARGO_COUNT = re.compile(r"\bBuilding\s+\[[^]]*]\s*(\d+)\s*/\s*(\d+)")
EVENT = re.compile(r"@@neobox (\w+)(?: (\d+)/(\d+))?")


@dataclass(frozen=True)
class Directories:
    root: Path = ROOT
    area: Path = RUST

    @classmethod
    def load(cls, path):
        try:
            values = json.loads(path.read_text(encoding="utf-8"))
            return cls(Path(values["root"]), Path(values["area"]))
        except (OSError, ValueError, TypeError, KeyError):
            return cls()

    def save(self, path):
        path.parent.mkdir(parents=True, exist_ok=True)
        data = {"root": str(self.root), "area": str(self.area)}
        path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")

    def version(self):
        if not self.root.is_absolute() or not all((self.root / f).is_file() for f in
                ("package.json", "src-tauri/Cargo.toml", "src-tauri/tauri.conf.json")):
            raise ValueError("请选择 NeoBox 项目主目录")
        try:
            config = (self.root / "src-tauri/tauri.conf.json").read_text(encoding="utf-8-sig")
            return json.loads(config)["version"]
        except (OSError, ValueError, KeyError, TypeError) as exc:
            raise ValueError("无法读取项目版本") from exc

    def validate_area(self):
        if not self.area.is_absolute() or (self.area.exists() and not self.area.is_dir()):
            raise ValueError("请填写编译区的完整目录路径")
        # The temporary copy must never be created inside a tree it copies.
        temp = (self.area / "tmp").resolve()
        inputs = ("src-tauri", "dist", "monitor", "power-plans", "aq_registry", "aq_registry_restore")
        if any(temp.is_relative_to((self.root / folder).resolve()) for folder in inputs):
            raise ValueError("编译区不能放在构建输入目录内")


def clean_line(line):
    line = ANSI.sub("", line).rstrip()
    line = re.sub(r"(?i)([a-z]:[\\/]users[\\/])[^\\/:\s]+", "%USERPROFILE%", line)
    line = re.sub(r"(?i)(https?://)[^/@\s]+@", r"\1***@", line)
    line = re.sub(r"(?i)(bearer\s+|(?:[\w-]*(?:token|password|secret|api[_-]?key))\s*[:=]\s*)\S+",
                  r"\1***", line)
    return line


@dataclass(frozen=True)
class Options:
    web: bool = True
    monitor: bool = True
    portable: bool = False
    zip: bool = True

    def stages(self):
        enabled = (self.web, self.monitor, True, self.portable, self.portable and self.zip)
        return [name for name, use in zip(STAGES, enabled) if use]

    def command(self, root, output):
        args = ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy",
                "Bypass", "-File", str(ROOT / "scripts" / "build-portable.ps1"),
                "-Gui", "-ProjectRoot", str(root)]
        if not self.web:
            args.append("-SkipFrontend")
        if not self.monitor:
            args.append("-SkipMonitor")
        if not self.portable:
            args.append("-CompileOnly")
        else:
            args += ["-OutputRoot", str(output)]
            if not self.zip:
                args.append("-SkipZip")
        return args

    def check(self, root):
        for tool, needed in (("powershell.exe", True), ("cargo.exe", True),
                             ("npm.cmd", self.web), ("dotnet.exe", self.monitor)):
            if needed and not shutil.which(tool):
                raise RuntimeError(f"找不到 {tool}，请检查系统 PATH。")
        if self.web and not (root / "node_modules/.bin/vite.cmd").is_file():
            raise RuntimeError("缺少前端依赖，请先在仓库根目录执行 npm ci。")
        if not self.web and not (root / "dist/index.html").is_file():
            raise RuntimeError("没有可复用的前端文件，请勾选「编译前端」。")
        if not self.monitor and not (root / "monitor/bin/Release/net48/NeoBoxMonitor.exe").is_file():
            raise RuntimeError("没有可复用的监视器，请勾选「编译监视器」。")
        if self.portable and not (root / "src-tauri/resources/ffmpeg.exe").is_file():
            raise RuntimeError("便携版需要 src-tauri/resources/ffmpeg.exe。")


class Estimate:
    """Time-weighted phases. Only a successful process exit can report 100%."""

    def __init__(self, options, cold, history=HISTORY):
        self.path = history
        self.stages = options.stages()
        self.keys = {s: s for s in self.stages}
        self.keys["rust"] = "rust_cold" if cold else "rust_warm"
        try:
            values = json.loads(history.read_text(encoding="utf-8"))
            self.history = {k: float(v) for k, v in values.items()
                            if isinstance(v, (int, float)) and 0 < v < 86400}
        except (OSError, ValueError, AttributeError):
            self.history = {}
        self.learned = self.keys["rust"] in self.history
        self.weights = {s: self.history.get(k, DEFAULT_SECONDS[s]) for s, k in self.keys.items()}
        self.current = None
        self.times = {}
        self.started = self.since = time.monotonic()
        self.count = None
        self.fraction = self.progress = 0.0
        self.finished = None
        self.success = False

    def stage(self, name, count=None):
        if name not in self.stages:
            return
        if name != self.current:
            now = time.monotonic()
            if self.current:
                self.times[self.current] = now - self.since
            self.since, self.current, self.count, self.fraction = now, name, None, 0
        if count and 0 <= count[0] <= count[1] and count[1]:
            self.count = count

    def observe(self, text):
        if self.current == "web":
            for marker, fraction in (("transforming...", .60), ("modules transformed", .78),
                                     ("rendering chunks", .86), ("built in", .99)):
                if marker in text:
                    self.fraction = max(self.fraction, fraction)

    def snapshot(self):
        now = self.finished or time.monotonic()
        elapsed = now - self.started
        if self.success:
            return 100, elapsed, 0
        if not self.current:
            return 0, elapsed, None
        weight = self.weights[self.current]
        age = now - self.since
        # Link-time optimisation can take much longer than the last few Cargo units.
        if self.count and self.current != "rust":
            fraction = self.count[0] / self.count[1]
        else:
            fraction = max(self.fraction, min(.95, age / weight))
            if self.count:
                cargo = self.count[0] / self.count[1]
                fraction = .7 * fraction + .3 * cargo
        total = sum(self.weights.values())
        prior = sum(self.weights[s] for s in self.times)
        completed = prior + weight * min(.99, fraction)
        self.progress = max(self.progress, min(99, completed / total * 100))
        remaining = total - completed if age < weight or self.count and self.current != "rust" else None
        return self.progress, elapsed, remaining

    def finish(self, success):
        self.finished = time.monotonic()
        self.success = success
        if not success or not self.current:
            return
        self.times[self.current] = self.finished - self.since
        for name, seconds in self.times.items():
            key = self.keys[name]
            previous = self.history.get(key, seconds)
            self.history[key] = round(max(1, .35 * previous + .65 * seconds), 2)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(self.history), encoding="utf-8")


class Job:
    """One Windows job per build. CPU includes children that already exited."""

    def __init__(self):
        self.kernel = ct.WinDLL("kernel32", use_last_error=True)
        self.kernel.CreateJobObjectW.restype = wt.HANDLE
        self.handle = self.kernel.CreateJobObjectW(None, None)
        if not self.handle:
            raise ct.WinError(ct.get_last_error())
        self.handle = wt.HANDLE(self.handle)
        self.last = time.monotonic(), 0

    def attach(self, process):
        # The child is still waiting for our handshake on stdin.
        if not self.kernel.AssignProcessToJobObject(self.handle, wt.HANDLE(int(process._handle))):
            raise ct.WinError(ct.get_last_error())

    def sample(self):
        # JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, then JOBOBJECT_MEMORY_USAGE_INFORMATION.
        counters = (ct.c_uint64 * 6)()
        memory = (ct.c_uint64 * 2)()
        query = self.kernel.QueryInformationJobObject
        if not query(self.handle, 1, counters, ct.sizeof(counters), None):
            raise ct.WinError(ct.get_last_error())
        now, ticks = time.monotonic(), counters[0] + counters[1]
        before, previous = self.last
        cpu = (ticks - previous) / 1e5 / max(.001, now - before) / (os.cpu_count() or 1)
        self.last = now, ticks
        if not query(self.handle, 28, memory, ct.sizeof(memory), None):
            return min(100, cpu), None
        return min(100, cpu), memory[0] / 1048576

    def terminate(self):
        if not self.kernel.TerminateJobObject(self.handle, 1):
            raise ct.WinError(ct.get_last_error())

    def close(self):
        self.kernel.CloseHandle(self.handle)


class Build:
    def __init__(self, options, events, root=ROOT, area=RUST):
        self.options, self.events, self.root, self.area = options, events, root, area
        self.target = area / "target"
        self.output = self.target / "release"
        if options.portable:
            # Keep previous releases intact on failure or cancellation.
            self.output = root / "artifacts" / datetime.now().strftime("gui-%Y%m%d-%H%M%S-%f")
        self.lock = threading.Lock()
        self.job = None
        self.cancelled = False
        self.complete = False

    def cancel(self):
        with self.lock:
            if self.complete or self.cancelled:
                return
            if self.job:
                self.job.terminate()
            self.cancelled = True

    def sample(self):
        with self.lock:
            return self.job.sample() if self.job and not self.cancelled else (0, 0)

    def emit(self, line):
        text = clean_line(line)
        if not text:
            return
        event = EVENT.fullmatch(text)
        if event:
            name, done, total = event.groups()
            self.events.put(("stage", (name, (int(done), int(total)) if done else None)))
        elif match := CARGO_COUNT.search(text):
            self.events.put(("stage", ("rust", tuple(map(int, match.groups())))))
        else:
            self.events.put(("log", text))

    def execute(self, command, env):
        with subprocess.Popen(command, cwd=self.root, env=env, text=True,
                              encoding="utf-8", errors="replace", stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              creationflags=subprocess.CREATE_NO_WINDOW) as proc:
            job = None
            try:
                job = Job()
                job.attach(proc)
                with self.lock:
                    if self.cancelled:
                        return 1
                    self.job = job
                    proc.stdin.write("start\n")
                    proc.stdin.close()
                for line in proc.stdout:
                    self.emit(line)
                return proc.wait()
            finally:
                with self.lock:
                    self.job = None
                    self.complete = True
                    if job:
                        try:
                            job.terminate()  # Also release any build servers holding temporary files.
                        finally:
                            job.close()
                    if proc.poll() is None:
                        proc.kill()

    def run(self):
        result = "failed"
        try:
            self.options.check(self.root)
            base = self.area / "tmp"
            base.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=base, prefix="neobox-gui-") as temp:
                env = os.environ.copy()
                env.update(CARGO_HOME=str(self.area / "CARGO_HOME"),
                           CARGO_TARGET_DIR=str(self.target), TEMP=temp, TMP=temp,
                           CARGO_TERM_PROGRESS_WHEN="always", CARGO_TERM_PROGRESS_WIDTH="100",
                           CARGO_TERM_COLOR="never", NO_COLOR="1", MSBUILDDISABLENODEREUSE="1")
                code = self.execute(self.options.command(self.root, self.output), env)
                if code and not self.cancelled:
                    self.emit(f"构建失败，退出码 {code}。")
                elif not self.cancelled:
                    result = "success"
                    self.emit(f"输出目录：{self.output}")
        except Exception as exc:
            self.emit(f"错误：{exc}")
        finally:
            self.events.put(("done", "cancelled" if self.cancelled else result))
