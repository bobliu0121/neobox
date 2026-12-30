"""Double-click entry point for Windows. No console or project build on startup."""
import sys

sys.dont_write_bytecode = True

from build_gui import main

main()
