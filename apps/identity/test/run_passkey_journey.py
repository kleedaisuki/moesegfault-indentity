"""Exercise Passkey enrollment and sign-in across legacy and TypeScript Workers."""
from __future__ import annotations

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
from typing import IO

sys.dont_write_bytecode = True

from run_parity import ROOT, WRANGLER, config, port, run, wait_ready


def main() -> None:
    run(["node", "scripts/prepare-migrations.mjs", "staging"])
    state = Path(tempfile.mkdtemp(prefix="identity-passkey-", dir=ROOT / ".temp"))
    print(f"Passkey evidence: {state}", flush=True)
    env = {**os.environ, "WRANGLER_SEND_METRICS": "false", "IDENTITY_PASSKEY_STATE": str(state)}
    processes: list[subprocess.Popen[bytes]] = []
    streams: list[IO[bytes]] = []
    reference = ROOT / "legacy/crates/identity-worker/build/worker/shim.mjs"
    candidate = ROOT / "apps/identity/src/index.ts"
    entries = [("reference", reference)] if "--reference-only" in sys.argv else [("reference", reference), ("candidate", candidate)]
    try:
        for label, entry in entries:
            location = state / label
            location.mkdir()
            settings = config(entry, location, label)
            data = json.loads(settings.read_text())
            data["vars"]["LOGIN_ORIGIN"] = "http://localhost:5173"
            settings.write_text(json.dumps(data), encoding="utf-8")
            if label == "reference":
                env["IDENTITY_PASSKEY_CONFIG"] = str(settings)
                run(["node", str(WRANGLER), "d1", "migrations", "apply", "identity-parity", "--local", f"--persist-to={state}", f"--config={settings}"], env)
                run(["node", str(WRANGLER), "d1", "execute", "identity-parity", "--local", f"--persist-to={state}", f"--config={settings}", "--command=UPDATE registration_policy SET mode='open'"], env)
            address = port()
            base = f"http://127.0.0.1:{address}"
            log = location / "runtime.log"
            stream = log.open("wb")
            streams.append(stream)
            process = subprocess.Popen(["node", str(WRANGLER), "dev", "--local", f"--persist-to={state}", f"--config={settings}", "--ip=127.0.0.1", f"--port={address}"], cwd=ROOT, env=env, stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
            processes.append(process)
            wait_ready(base, process, log)
            env[f"IDENTITY_{label.upper()}_URL"] = base
        env.setdefault("IDENTITY_CANDIDATE_URL", env["IDENTITY_REFERENCE_URL"])
        run(["node", "--test", "apps/identity/test/passkey-journey.test.ts"], env)
    finally:
        for process in processes:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
        for stream in streams:
            stream.close()


if __name__ == "__main__":
    main()
