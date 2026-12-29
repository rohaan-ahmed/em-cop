"""One-command local launcher. Ctrl+C stops all three owned processes."""
from pathlib import Path
import shutil
import subprocess
import sys
import time
import os
import signal

ROOT = Path(__file__).resolve().parents[1]


def main():
    node = shutil.which("node")
    vite = ROOT / "frontend/node_modules/vite/bin/vite.js"
    if not node or not vite.exists():
        raise SystemExit("Install Node.js and run npm ci in frontend first.")
    commands = [
        [sys.executable, "-m", "uvicorn", "backend.ingestion:app", "--host", "127.0.0.1", "--port", "8001", "--no-access-log"],
        [sys.executable, "-m", "uvicorn", "backend.analytics:app", "--host", "127.0.0.1", "--port", "8002", "--no-access-log"],
        [node, str(vite), "--host", "127.0.0.1", "--port", "5173", "--strictPort"],
    ]
    processes = []
    environment = {**os.environ, "INGESTION_URL": "http://127.0.0.1:8001", "PYTHONUNBUFFERED": "1"}
    try:
        for command in commands:
            processes.append(subprocess.Popen(command, cwd=ROOT if command[0] == sys.executable else ROOT / "frontend",
                                              env=environment, stdout=sys.stdout, stderr=sys.stderr,
                                              start_new_session=os.name != "nt",
                                              creationflags=(subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP) if os.name == "nt" else 0))
        print("EM-COP starting at http://127.0.0.1:5173 - Ctrl+C to stop", flush=True)
        while all(p.poll() is None for p in processes):
            time.sleep(.5)
        raise SystemExit("A service exited. See its log above; check ports 8001, 8002 and 5173.")
    except KeyboardInterrupt:
        print("Stopping EM-COP...", flush=True)
    finally:
        for process in processes:
            if process.poll() is None:
                if os.name == "nt":
                    # The Windows venv redirector may own a Python child. Terminate
                    # the exact process tree we launched, not every Python process.
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   creationflags=subprocess.CREATE_NO_WINDOW, check=False)
                else:
                    os.killpg(process.pid, signal.SIGTERM)
        for process in processes:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()


if __name__ == "__main__":
    main()
