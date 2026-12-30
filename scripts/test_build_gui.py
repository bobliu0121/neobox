"""Run with python -B -m unittest scripts.test_build_gui. No project compilation."""
import os
import queue
import shutil
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from scripts.build_runner import Build, Directories, Estimate, Options, ROOT, clean_line


class BuildTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.area = Path(temp.name)
        self.root = self.area / "模拟 项目 [test]"
        self.root.mkdir()
        self.events = queue.Queue()

    def test_stages(self):
        self.assertEqual(Options().stages(), ["web", "monitor", "rust"])
        self.assertEqual(Options(False, False, True, False).stages(), ["rust", "portable"])
        self.assertIn("-CompileOnly", Options().command(self.root, self.area))
        self.assertIn("-SkipZip", Options(portable=True, zip=False).command(self.root, self.area))

    def test_estimates(self):
        hist = self.area / "times.json"
        with patch("scripts.build_runner.time.monotonic", return_value=0) as clock:
            estimate = Estimate(Options(False, False), True, hist)
            estimate.stage("rust", (20, 200))
            clock.return_value = 130
            percent, elapsed, remaining = estimate.snapshot()
            self.assertEqual(elapsed, 130)
            self.assertGreater(remaining, 0)
            self.assertTrue(0 < percent < 100)
            clock.return_value = 1400
            self.assertIsNone(estimate.snapshot()[2])
            estimate.finish(False)
            self.assertFalse(hist.exists())
            self.assertLess(estimate.snapshot()[0], 100)
            estimate.finish(True)
            self.assertEqual(estimate.snapshot()[0], 100)
            self.assertEqual(Estimate(Options(), True, hist).weights["rust"], 1400)
            self.assertFalse(Estimate(Options(), False, hist).learned)

    def test_progress_and_privacy(self):
        build = Build(Options(), self.events, self.root, self.area)
        build.emit("\x1b[32m    Building [====>    ] 27/119: sample\x1b[0m\r")
        self.assertEqual(self.events.get_nowait(), ("stage", ("rust", (27, 119))))
        self.assertNotIn("example-user", clean_line(r"C:\Users\example-user\test"))
        self.assertNotIn("placeholder", clean_line("token=placeholder"))

    def test_missing_cached_outputs(self):
        with patch("scripts.build_runner.shutil.which", return_value=True):
            with self.assertRaisesRegex(RuntimeError, "前端"):
                Options(web=False).check(self.root)
            self.write("dist/index.html")
            with self.assertRaisesRegex(RuntimeError, "监视器"):
                Options(web=False, monitor=False).check(self.root)

    def test_custom_build_area(self):
        area = self.area / "custom area"
        with patch.dict(os.environ, CARGO_HOME="old-home", CARGO_TARGET_DIR="old-target"):
            build = Build(Options(), self.events, self.root, area)
            self.assertEqual(build.output, area / "target/release")
            with patch.object(Options, "check"), patch.object(build, "execute", return_value=1) as run:
                build.run()
            args, env = run.call_args.args
            self.assertEqual(args[args.index("-ProjectRoot") + 1], str(self.root))
            self.assertEqual(env["CARGO_TARGET_DIR"], str(area / "target"))
            self.assertEqual(env["CARGO_HOME"], str(area / "CARGO_HOME"))
            self.assertEqual(Path(env["TEMP"]).parent, area / "tmp")
            self.assertFalse(Path(env["TEMP"]).exists())
            self.assertEqual(os.environ["CARGO_HOME"], "old-home")
        with self.assertRaises(ValueError):
            Directories(self.root, self.root / "src-tauri/temp").validate_area()
        self.assertEqual(Build(Options(portable=True), self.events, self.root, area).output.parent,
                         self.root / "artifacts")

    @unittest.skipUnless(os.name == "nt", "Windows Tk")
    def test_directory_controls(self):
        import tkinter as tk
        from build_gui import Dashboard

        self.write("src-tauri/tauri.conf.json", '{"version":"3.2.1"}')
        self.write("package.json", "{}")
        self.write("src-tauri/Cargo.toml")
        root = tk.Tk()
        root.withdraw()
        self.addCleanup(root.destroy)
        settings = self.area / "paths.json"
        gui = Dashboard(root, settings)
        gui.project.set(str(self.area / "missing"))
        with patch("build_gui.Build.run") as run:
            gui.start()
            run.assert_not_called()
        self.assertEqual(str(gui.action["state"]), "disabled")
        with patch("build_gui.filedialog.askdirectory", return_value=str(self.root)):
            gui.path_controls[2].invoke()
        area = self.area / "work"
        gui.area.set(str(area))
        self.assertTrue(gui.apply_paths())
        self.assertEqual(Directories.load(settings), Directories(self.root, area))
        self.assertIn("3.2.1", gui.version["text"])
        self.assertEqual(gui.output, area / "target/release")
        gui.checks[2].invoke()
        self.assertEqual(gui.output, self.root / "artifacts")
        gui.reset_paths()
        self.assertEqual(Directories.load(settings), Directories())
        self.assertEqual(gui.output, ROOT / "artifacts")

    @unittest.skipUnless(os.name == "nt", "Windows Tk")
    def test_dashboard(self):
        import tkinter as tk
        from build_gui import Dashboard

        root = tk.Tk()
        root.withdraw()
        self.addCleanup(root.destroy)
        root.attributes("-alpha", 0.0)
        gui = Dashboard(root, self.area / "prefs.json")
        root.geometry("880x620")
        root.deiconify()
        root.update()
        self.assertFalse(gui.running)
        self.assertEqual(str(gui.checks[-1]["state"]), "disabled")
        gui.checks[2].invoke()
        self.assertTrue(gui.options().portable)
        self.assertEqual(str(gui.checks[-1]["state"]), "normal")
        self.assertGreater(gui.log.winfo_height(), 85)
        self.assertLessEqual(gui.action.winfo_x() + gui.action.winfo_width(), gui.body.winfo_width())
        history = self.area / "test-history.json"
        with patch("build_gui.Build.run", lambda self: None), \
             patch("build_gui.Estimate", lambda options, cold: Estimate(options, cold, history)):
            gui.action.invoke()
            self.assertTrue(gui.running)
            gui.build.emit("@@neobox web")
            gui.build.emit("warning: sample")
            gui.build.emit("@@neobox monitor")
            gui.build.emit("@@neobox rust")
            gui.build.emit("Building [== ] 34/100: test")
            gui.poll()
            self.assertIn("34 / 100", gui.detail["text"])
            self.assertNotEqual(gui.eta.value["text"], "--:--:--")
            self.assertTrue(gui.estimate.snapshot()[0] < 100)
            gui.problems.set(True)
            gui.refresh_log()
            filtered = gui.log.get("1.0", "end")
            self.assertIn("sample", filtered)
            self.assertNotIn("开始构建", filtered)
            output = self.area / "log.txt"
            with patch("build_gui.filedialog.asksaveasfilename", return_value=str(output)):
                gui.save_log()
            self.assertIn("开始构建", output.read_text(encoding="utf-8-sig"))
            gui.build.emit("@@neobox portable 5/5")
            gui.build.emit("@@neobox zip 15/15")
            gui.events.put(("done", "success"))
            gui.poll()
            self.assertEqual(gui.percent["text"], "100%")
            self.assertTrue(history.is_file())
            gui.action.invoke()
            gui.action.invoke()
            self.assertTrue(gui.build.cancelled)
            gui.events.put(("done", "cancelled"))
            gui.poll()
            self.assertFalse(gui.running)
            self.assertNotEqual(gui.percent["text"], "100%")
            gui.clear_log()
            self.assertEqual(len(gui.logs), 0)

    @unittest.skipUnless(os.name == "nt", "Windows job")
    def test_stop_process_tree(self):
        build = Build(Options(), self.events, self.root, self.area)
        child = "import time; x=bytearray(20*1024**2);print('ready',flush=True);time.sleep(10)"
        worker = "import subprocess,sys;input();subprocess.run([sys.executable,'-B','-c',sys.argv[1]])"
        thread = threading.Thread(target=build.execute,
                                  args=([sys.executable, "-B", "-c", worker, child], os.environ.copy()))
        thread.start()
        try:
            self.assertEqual(self.events.get(timeout=6), ("log", "ready"))
            cpu, memory = build.sample()
            self.assertTrue(0 <= cpu <= 100)
            self.assertGreater(memory, 20)
        finally:
            build.cancel()
            thread.join(timeout=4)
        self.assertFalse(thread.is_alive())
        self.assertTrue(build.cancelled)

    def write(self, name, text="fixture"):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    @unittest.skipUnless(os.name == "nt", "Windows PowerShell")
    def test_fixture(self):
        # Only fixture commands are on PATH. The project has no scripts directory.
        self.write("src-tauri/tauri.conf.json", '{"version":"0.0.0"}')
        self.write("package.json", "{}")
        for name in ("src-tauri/resources/ffmpeg.exe", "monitor/bin/Release/net48/NeoBoxMonitor.exe",
                     "aq_registry/test", "aq_registry_restore/test", "power-plans/test",
                     "dist/index.html", "WebView2Loader.dll"):
            self.write(name)
        self.write("tools/npm.cmd", "@echo transforming...\n@exit /b 0\n")
        self.write("tools/dotnet.cmd", "@echo monitor-stub\n@exit /b 0\n")
        self.write("tools/cargo.cmd", '@echo Building [===] 1/2: stub\n'
                   '@echo fixture>"%CARGO_TARGET_DIR%\\release\\neobox.exe"\n@exit /b 0\n')
        (self.area / "target/release").mkdir(parents=True)
        (self.area / "tmp").mkdir()
        temp = str(self.area / "tmp")
        env = dict(os.environ, PATH=str(self.root / "tools"), TEMP=temp, TMP=temp,
                   CARGO_HOME=temp, CARGO_TARGET_DIR=str(self.area / "target"))
        cases = [Options(), Options(False, False, True, False), Options(portable=True), Options()]
        for index, options in enumerate(cases):
            if index == 3:
                self.write("tools/npm.cmd", "@exit /b 8\n")
            events = queue.Queue()
            build = Build(options, events, self.root, self.area)
            command = options.command(self.root, build.output)
            command[0] = shutil.which("powershell.exe")
            code = build.execute(command, env)
            items = list(events.queue)
            stages = list(dict.fromkeys(data[0] for event, data in items if event == "stage"))
            if index == 3:
                self.assertNotEqual(code, 0)
                self.assertEqual(stages, ["web"])
                continue
            self.assertEqual(code, 0, items[-7:])
            self.assertEqual(stages, options.stages())
            self.assertFalse(list((self.area / "tmp").glob("neobox-*")))
            if not options.portable:
                self.assertFalse((self.root / "artifacts").exists())
                continue
            package = build.output / "NeoBox-0.0.0-portable"
            self.assertTrue((package / "neobox.exe").exists())
            archive = build.output / "NeoBox-0.0.0-portable.zip"
            self.assertEqual(archive.exists(), options.zip)
            if options.zip:
                with zipfile.ZipFile(archive) as content:
                    self.assertIn("neobox.exe", content.namelist())


if __name__ == "__main__":
    unittest.main()
