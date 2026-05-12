#!/usr/bin/env python3
"""
Local helper for the ServiceNow Copilot Summary Assistant Chrome extension.

Runs on:
  http://127.0.0.1:8765/health
  http://127.0.0.1:8765/summarize-incident

It receives ServiceNow incident title/description from the browser extension,
then calls GitHub Copilot CLI to create a short summary.
"""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any
import json
import shutil
import subprocess
import sys
import traceback
from datetime import datetime, timezone

HOST = "127.0.0.1"
PORT = 8765
COPILOT_TIMEOUT_SECONDS = 120
MAX_TITLE_CHARS = 1200
MAX_DESCRIPTION_CHARS = 8000


def safe_text(value: Any, max_chars: int | None = None) -> str:
    text = "" if value is None else str(value)
    text = text.replace("\x00", "").strip()
    if max_chars is not None and len(text) > max_chars:
        return text[:max_chars] + "\n...[truncated]"
    return text


def json_response(
    *,
    ok: bool,
    summary: str = "",
    error_code: str = "",
    user_message: str = "",
    technical_details: str = "",
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "ok": ok,
        "summary": summary,
        "errorCode": error_code,
        "userMessage": user_message,
        "technicalDetails": technical_details,
        "timestampUtc": datetime.now(timezone.utc).isoformat(),
    }
    if extra:
        body.update(extra)
    return body


def build_prompt(payload: dict[str, Any]) -> str:
    incident = payload.get("incident", {}) or {}

    title = safe_text(incident.get("title") or incident.get("shortDescription"), MAX_TITLE_CHARS)
    description = safe_text(incident.get("description"), MAX_DESCRIPTION_CHARS)
    number = safe_text(incident.get("number"), 200)
    page_url = safe_text(incident.get("pageUrl"), 1000)

    return f"""
You are summarizing a ServiceNow incident for a platform engineer.

Use only the incident title and description below.
Do not invent root cause, impact, affected services, or actions.
If the text is unclear or incomplete, explicitly say that.

Return exactly this structure:

Summary:
<2-4 sentence summary>

Key facts found:
- <fact 1>
- <fact 2>
- <fact 3>

Missing information:
- <missing item 1>
- <missing item 2>

Incident number: {number or "unknown"}
Page URL: {page_url or "unknown"}

Title:
{title or "[not found]"}

Description:
{description or "[not found]"}
""".strip()


def classify_copilot_failure(return_code: int, stdout: str, stderr: str) -> tuple[str, str, str]:
    combined = f"{stdout}\n{stderr}".strip()
    lower = combined.lower()

    if any(word in lower for word in ["not authenticated", "authentication", "login", "sign in", "signin", "unauthorized"]):
        return (
            "COPILOT_AUTH_FAILED",
            "Cannot access Copilot CLI. It looks like Copilot is not authenticated or not authorized.",
            combined,
        )

    if any(word in lower for word in ["subscription", "license", "not enabled", "disabled by", "policy"]):
        return (
            "COPILOT_LICENSE_OR_POLICY_FAILED",
            "Cannot access Copilot CLI. Your Copilot license or organization policy may not allow CLI usage.",
            combined,
        )

    return (
        "COPILOT_COMMAND_FAILED",
        f"Copilot CLI returned a non-zero exit code: {return_code}.",
        combined,
    )


def call_copilot(prompt: str) -> dict[str, Any]:
    copilot_path = shutil.which("copilot")
    if not copilot_path:
        return json_response(
            ok=False,
            error_code="COPILOT_NOT_FOUND",
            user_message="Cannot access Copilot CLI. The 'copilot' command was not found on PATH.",
            technical_details=(
                "Install GitHub Copilot CLI and make sure the command 'copilot' works in the same terminal "
                "where you start this helper. Then restart helper/copilot-summary-helper.py."
            ),
        )

    try:
        completed = subprocess.run(
            [copilot_path, "-s", "-p", prompt],
            capture_output=True,
            text=True,
            timeout=COPILOT_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        return json_response(
            ok=False,
            error_code="COPILOT_TIMEOUT",
            user_message="Copilot CLI did not return before the timeout.",
            technical_details=f"Timeout: {COPILOT_TIMEOUT_SECONDS} seconds.",
        )
    except Exception as exc:
        return json_response(
            ok=False,
            error_code="COPILOT_EXECUTION_EXCEPTION",
            user_message="The helper failed while trying to execute Copilot CLI.",
            technical_details=f"{type(exc).__name__}: {exc}\n{traceback.format_exc()}",
        )

    stdout = completed.stdout.strip()
    stderr = completed.stderr.strip()

    if completed.returncode != 0:
        error_code, user_message, technical_details = classify_copilot_failure(
            completed.returncode,
            stdout,
            stderr,
        )
        return json_response(
            ok=False,
            error_code=error_code,
            user_message=user_message,
            technical_details=technical_details,
        )

    if not stdout:
        return json_response(
            ok=False,
            error_code="COPILOT_EMPTY_RESPONSE",
            user_message="Copilot CLI returned successfully but produced no summary.",
            technical_details=stderr,
        )

    return json_response(
        ok=True,
        summary=stdout,
        extra={
            "copilotPath": copilot_path,
            "stderr": stderr,
        },
    )


class Handler(BaseHTTPRequestHandler):
    def _send_json(self, status: int, body: dict[str, Any]) -> None:
        data = json.dumps(body, indent=2, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS, GET")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self) -> None:
        self._send_json(200, {"ok": True})

    def do_GET(self) -> None:
        if self.path == "/health":
            copilot_path = shutil.which("copilot")
            self._send_json(200, {
                "ok": True,
                "service": "servicenow-copilot-summary-helper",
                "host": HOST,
                "port": PORT,
                "copilotOnPath": bool(copilot_path),
                "copilotPath": copilot_path or "",
                "python": sys.version,
                "timestampUtc": datetime.now(timezone.utc).isoformat(),
            })
            return

        self._send_json(404, json_response(
            ok=False,
            error_code="NOT_FOUND",
            user_message="Unknown helper endpoint.",
            technical_details=f"Path: {self.path}",
        ))

    def do_POST(self) -> None:
        if self.path != "/summarize-incident":
            self._send_json(404, json_response(
                ok=False,
                error_code="NOT_FOUND",
                user_message="Unknown helper endpoint.",
                technical_details=f"Path: {self.path}",
            ))
            return

        try:
            content_length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(content_length).decode("utf-8")
            payload = json.loads(raw_body or "{}")
        except Exception as exc:
            self._send_json(400, json_response(
                ok=False,
                error_code="BAD_REQUEST_JSON",
                user_message="The helper received invalid JSON from the extension.",
                technical_details=f"{type(exc).__name__}: {exc}",
            ))
            return

        incident = payload.get("incident", {}) or {}
        title = safe_text(incident.get("title") or incident.get("shortDescription"))
        description = safe_text(incident.get("description"))

        if not title and not description:
            self._send_json(400, json_response(
                ok=False,
                error_code="MISSING_INCIDENT_TEXT",
                user_message="The helper received no incident title or description.",
                technical_details="The browser extension did not extract usable ServiceNow fields.",
            ))
            return

        prompt = build_prompt(payload)
        result = call_copilot(prompt)
        status = 200 if result.get("ok") else 500
        self._send_json(status, result)

    def log_message(self, fmt: str, *args: Any) -> None:
        print(f"[copilot-summary-helper] {self.address_string()} - {fmt % args}")


if __name__ == "__main__":
    server = HTTPServer((HOST, PORT), Handler)
    print(f"ServiceNow Copilot summary helper running on http://{HOST}:{PORT}")
    print(f"Health check: http://{HOST}:{PORT}/health")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping helper.")
