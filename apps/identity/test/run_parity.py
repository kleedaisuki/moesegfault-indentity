"""Run the legacy Rust and TypeScript Workers against isolated, identical local D1 fixtures."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
from pathlib import Path
import signal
import socket
import sqlite3
import subprocess
import tempfile
import time
from typing import IO, Any
from urllib.error import URLError
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[3]
WRANGLER = ROOT / "node_modules/wrangler/bin/wrangler.js"
PRINCIPAL = "11111111-1111-4111-8111-111111111111"
SESSION = "22222222-2222-4222-8222-222222222222"


def run(args: list[str], env: dict[str, str] | None = None) -> None:
    subprocess.run(args, cwd=ROOT, check=True, env=env, timeout=180)


def port() -> int:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return int(listener.getsockname()[1])


def config(entry: Path, state: Path, label: str) -> Path:
    data: dict[str, Any] = {
        "name": f"identity-parity-{label}", "main": str(entry), "compatibility_date": "2026-09-15",
        "vars": {"ENVIRONMENT": "development", "ISSUER": "https://identity.example.test", "LOGIN_ORIGIN": "http://localhost:5173", "ACCOUNT_ORIGIN": "http://localhost:5174", "AVATAR_PUBLIC_ORIGIN": "https://avatars.example.test", "WEBAUTHN_RP_ID": "localhost", "OAUTH_ENABLED": "false", "OIDC_ACTIVE_KID": "disabled", "PUBLIC_JWKS": '{"keys":[]}', "SESSION_PEPPER": "parity-session-pepper", "CSRF_PEPPER": "parity-csrf-pepper", "TRANSACTION_PEPPER": "parity-transaction-pepper", "REGISTRATION_PEPPER": "parity-registration-pepper", "RECOVERY_CODE_PEPPER": "parity-recovery-pepper", "CONTACT_VERIFICATION_PEPPER": "parity-contact-pepper", "EMAIL_OUTBOX_KEY_V1": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "TRANSACTION_STATE_KEY": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},
        "d1_databases": [{"binding": "DB", "database_name": "identity-parity", "database_id": "00000000-0000-4000-8000-000000000001", "migrations_dir": str(ROOT / ".temp/migration-streams/staging")}],
        "r2_buckets": [{"binding": "AUDIT_ARCHIVE", "bucket_name": "parity-audit"}, {"binding": "AVATARS", "bucket_name": "parity-avatars"}],
    }
    output = state / "wrangler.json"
    output.write_text(json.dumps(data), encoding="utf-8")
    return output


def fixture(now: int) -> str:
    digest = hmac.new(b"parity-session-pepper", b"identity-parity-fixed-session-secret", hashlib.sha256).hexdigest()
    def verification_digest(domain: bytes, values: list[str]) -> str:
        message = domain + b"".join(len(value.encode()).to_bytes(8, "big") + value.encode() for value in values)
        return hmac.new(b"parity-contact-pepper", message, hashlib.sha256).hexdigest()

    verification_rows = ""
    for suffix, email, created, expires in [("100", "verify@example.test", now, now + 600), ("101", "expired@example.test", now - 600, now - 1)]:
        transaction = f"01950000-0000-7000-8000-000000000{suffix}"
        contact = "01950000-0000-7000-8000-000000000004" if suffix == "100" else "01950000-0000-7000-8000-000000000005"
        destination = verification_digest(b"moesegfault.contact-verification.destination.v1\0", [email])
        code = verification_digest(b"moesegfault.contact-verification.code.v1\0", [transaction, email, "31415926"])
        verification_rows += f"INSERT INTO identifier_verification_transactions(transaction_id,identifier_id,destination_digest,code_digest,created_at,expires_at) VALUES('{transaction}','{contact}',X'{destination}',X'{code}',{created},{expires});\n"
    return f"""
INSERT INTO principals(principal_id,kind,lifecycle_state,webauthn_user_handle,created_at,updated_at,state_changed_at) VALUES('{PRINCIPAL}','human','active',zeroblob(32),{now},{now},{now});
INSERT INTO human_profiles(principal_id,display_name,locale,created_at,updated_at) VALUES('{PRINCIPAL}','Parity Fixture','en',{now},{now});
INSERT INTO identifiers(identifier_id,principal_id,kind,value,normalized_value,is_primary,verification_state,verified_at,created_at,updated_at) VALUES('33333333-3333-4333-8333-333333333333','{PRINCIPAL}','username','parityfixture','parityfixture',1,'verified',{now},{now},{now});
INSERT INTO identifiers(identifier_id,principal_id,kind,value,normalized_value,is_primary,verification_state,verified_at,created_at,updated_at) VALUES('01950000-0000-7000-8000-000000000001','{PRINCIPAL}','email','parity@example.test','parity@example.test',1,'verified',{now},{now},{now}),('01950000-0000-7000-8000-000000000002','{PRINCIPAL}','email','secondary@example.test','secondary@example.test',0,'unverified',NULL,{now},{now});
INSERT INTO identifiers(identifier_id,principal_id,kind,value,normalized_value,is_primary,verification_state,verified_at,created_at,updated_at) VALUES('01950000-0000-7000-8000-000000000004','{PRINCIPAL}','email','verify@example.test','verify@example.test',0,'pending',NULL,{now},{now}),('01950000-0000-7000-8000-000000000005','{PRINCIPAL}','email','expired@example.test','expired@example.test',0,'pending',NULL,{now},{now});
{verification_rows}
INSERT INTO account_preferences(principal_id,locale,created_at,updated_at) VALUES('{PRINCIPAL}','en',{now},{now});
INSERT INTO password_credentials(principal_id,password_hash,created_at,updated_at) VALUES('{PRINCIPAL}','$argon2id$v=19$m=19456,t=2,p=1$ZGV2aWNlLWpvdXJuZXktc2FsdA$B7CxjNb45ZKyrhbUCz5oKZqXoeuEF888jVxrDuRd+YQ',{now},{now});
INSERT INTO identity_sessions(session_id,session_digest,principal_id,auth_method,amr_json,acr,authenticated_at,last_seen_at,idle_expires_at,absolute_expires_at) VALUES('{SESSION}',X'{digest}','{PRINCIPAL}','password','["pwd"]','urn:moesegfault:acr:password',{now},{now},{now + 43200},{now + 2592000});
"""


def wait_ready(base: str, process: subprocess.Popen[bytes], log: Path) -> None:
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"Worker exited: {log.read_text()}")
        try:
            with urlopen(f"{base}/healthz", timeout=1) as response:
                if response.status == 200:
                    return
        except (URLError, TimeoutError, OSError):
            time.sleep(0.2)
    raise RuntimeError(f"Worker did not become ready: {log.read_text()}")


def authoritative_snapshot(state: Path) -> dict[str, list[tuple[Any, ...]]]:
    databases = [path for path in (state / "v3/d1").rglob("*.sqlite") if path.name != "metadata.sqlite"]
    if len(databases) != 1:
        raise RuntimeError(f"Expected one fixture D1 database, found {databases}")
    with sqlite3.connect(f"file:{databases[0]}?mode=ro", uri=True) as database:
        claims = database.execute("SELECT caller_fingerprint,operation,idempotency_key,hex(request_digest),state,response_status FROM idempotency_records ORDER BY operation,idempotency_key").fetchall()
        expected_claims = {"parity-boundary-valid-boundary", "parity-boundary-same-site", "parity-profile-edit-0001", "parity-contact-same-0001", "parity-contact-promote-0001", "parity-contact-change-0001", "parity-contact-foreign-0001", "parity-contact-delete-0001", "parity-binding-revoke-0001"}
        expected_claims.update({"parity-email-start-0001", "parity-email-cooldown-0001", "parity-email-wrong-0001", "parity-email-complete-0001", "parity-email-consumed-0001", "parity-email-expired-0001"})
        actual_claims = {str(row[2]) for row in claims}
        if actual_claims != expected_claims:
            raise AssertionError(f"Browser-boundary preclaim ordering differs: {actual_claims} != {expected_claims}")
        audit = database.execute("SELECT event_name,outcome,COUNT(*) FROM security_audit_events GROUP BY event_name,outcome ORDER BY event_name,outcome").fetchall()
        verifications = database.execute("SELECT identifier_id,state,attempt_count,length(code_digest),length(destination_digest) FROM identifier_verification_transactions ORDER BY identifier_id").fetchall()
        outbox = database.execute("SELECT t.identifier_id,o.state,o.attempt_count,o.key_revision,o.template_revision,length(o.payload_nonce),length(o.payload_ciphertext),o.last_error_code FROM email_verification_outbox o JOIN identifier_verification_transactions t ON t.transaction_id=o.transaction_id ORDER BY t.identifier_id").fetchall()
        return {"idempotency": claims, "audit": audit, "verifications": verifications, "email_outbox": outbox}


def main() -> None:
    run(["node", "scripts/prepare-migrations.mjs", "staging"])
    directory = ROOT / ".temp"
    directory.mkdir(exist_ok=True)
    state = Path(tempfile.mkdtemp(prefix="identity-typescript-parity-", dir=directory))
    print(f"Parity evidence: {state}", flush=True)
    processes: list[subprocess.Popen[bytes]] = []
    streams: list[IO[bytes]] = []
    env = {**os.environ, "WRANGLER_SEND_METRICS": "false"}
    now = int(time.time())
    try:
        candidate_entry = Path(os.environ.get("IDENTITY_CANDIDATE_ENTRY", str(ROOT / "apps/identity/src/index.ts")))
        for label, entry in [("reference", ROOT / "legacy/crates/identity-worker/build/worker/shim.mjs"), ("candidate", candidate_entry)]:
            if not entry.exists():
                raise FileNotFoundError(f"Missing {label} Worker entrypoint: {entry}")
            current = state / label
            current.mkdir()
            settings = config(entry, current, label)
            common = ["--local", f"--persist-to={current}", f"--config={settings}"]
            run(["node", str(WRANGLER), "d1", "migrations", "apply", "identity-parity", *common], env)
            sql = current / "fixture.sql"
            sql.write_text(fixture(now), encoding="utf-8")
            run(["node", str(WRANGLER), "d1", "execute", "identity-parity", *common, f"--file={sql}"], env)
            address = port()
            base = f"http://127.0.0.1:{address}"
            log = current / "runtime.log"
            stream = log.open("wb")
            streams.append(stream)
            process = subprocess.Popen(["node", str(WRANGLER), "dev", *common, "--ip=127.0.0.1", f"--port={address}"], cwd=ROOT, env=env, stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
            processes.append(process)
            wait_ready(base, process, log)
            env[f"IDENTITY_{label.upper()}_URL"] = base
        run(["node", "--test", "apps/identity/test/http-parity.test.ts"], env)
        expected = authoritative_snapshot(state / "reference")
        actual = authoritative_snapshot(state / "candidate")
        (state / "database-parity.json").write_text(json.dumps({"reference": expected, "candidate": actual}, indent=2), encoding="utf-8")
        if actual != expected:
            raise AssertionError(f"Persisted authority differs; inspect {state / 'database-parity.json'}")
        print("PASS: persisted idempotency fingerprints, request digests, claim ordering, response states and audit counts match", flush=True)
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
