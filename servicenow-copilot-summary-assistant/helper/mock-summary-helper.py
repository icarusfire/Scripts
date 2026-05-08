#!/usr/bin/env python3
"""
Mock helper for testing the Chrome extension without GitHub Copilot CLI.
Runs on the same endpoints as copilot-summary-helper.py.
"""

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from datetime import datetime, timezone

HOST = "127.0.0.1"
PORT = 8765


def make_summary(payload):
    incident = payload.get("incident", {}) or {}
    number = incident.get("number") or "unknown incident"
    title = incident.get("title") or incident.get("shortDescription") or "no title found"
    description = incident.get("description") or ""

    return f"""Summary:
This is a mock summary for {number}. The incident title is: {title}. The description contains {len(description)} characters.

Key facts found:
- The extension successfully sent incident data to the local helper.
- Title detected: {title}
- Description length: {len(description)} characters

Missing information:
- This is a mock response, so no real Copilot analysis was performed.
- Run helper/copilot-summary-helper.py to call Copilot CLI.
"""


class Handler(BaseHTTPRequestHandler):
    def _send_json(self, status, body):
        data = json.dumps(body, indent=2).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS, GET")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self._send_json(200, {"ok": True})

    def do_GET(self):
        if self.path == "/health":
            self._send_json(200, {
                "ok": True,
                "service": "mock-servicenow-copilot-summary-helper",
                "copilotOnPath": False,
                "timestampUtc": datetime.now(timezone.utc).isoformat(),
            })
            return
        self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "userMessage": "Unknown helper endpoint."})

    def do_POST(self):
        if self.path != "/summarize-incident":
            self._send_json(404, {"ok": False, "errorCode": "NOT_FOUND", "userMessage": "Unknown helper endpoint."})
            return

        try:
            content_length = int(self.headers.get("Content-Length", "0"))
            raw_body = self.rfile.read(content_length).decode("utf-8")
            payload = json.loads(raw_body or "{}")
            self._send_json(200, {
                "ok": True,
                "summary": make_summary(payload),
                "errorCode": "",
                "userMessage": "",
                "technicalDetails": "",
                "timestampUtc": datetime.now(timezone.utc).isoformat(),
            })
        except Exception as exc:
            self._send_json(500, {
                "ok": False,
                "errorCode": "MOCK_HELPER_ERROR",
                "userMessage": "Mock helper failed.",
                "technicalDetails": str(exc),
            })

    def log_message(self, fmt, *args):
        print(f"[mock-summary-helper] {self.address_string()} - {fmt % args}")


if __name__ == "__main__":
    server = HTTPServer((HOST, PORT), Handler)
    print(f"Mock summary helper running on http://{HOST}:{PORT}")
    print(f"Health check: http://{HOST}:{PORT}/health")
    print("Press Ctrl+C to stop.")
    server.serve_forever()
