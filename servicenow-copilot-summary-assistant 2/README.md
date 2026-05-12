# ServiceNow Copilot Summary Assistant

A simple Chrome Manifest V3 extension demo.

It does this:

```text
ServiceNow incident page
  -> Chrome content script reads title + description
  -> one floating panel appears on the right side of the ServiceNow page
  -> user clicks Summarize
  -> extension calls local Python helper on 127.0.0.1:8765
  -> helper calls GitHub Copilot CLI
  -> summary is shown on the ServiceNow page
```

The extension does **not** update or save the ServiceNow ticket. It only reads fields and shows a local suggestion panel.

## Folder layout

```text
servicenow-copilot-summary-assistant/
├── extension/
│   ├── manifest.json
│   ├── background.js
│   ├── content.js
│   ├── pageBridge.js
│   └── toolbar icon toggle handled by background.js
└── helper/
    ├── copilot-summary-helper.py
    └── mock-summary-helper.py
```

## Assumptions

The extension calls this local endpoint:

```text
http://127.0.0.1:8765/summarize-incident
```

Health check:

```text
http://127.0.0.1:8765/health
```

## 1. Test the UI without Copilot

Start the mock helper first:

```bash
cd helper
python3 mock-summary-helper.py
```

Check health:

```bash
curl http://127.0.0.1:8765/health
```

Expected result: JSON with `"ok": true`.

## 2. Load the Chrome extension

1. Open Chrome.
2. Go to:

```text
chrome://extensions
```

3. Enable **Developer mode**.
4. Click **Load unpacked**.
5. Select this folder:

```text
servicenow-copilot-summary-assistant/extension
```

6. Open a ServiceNow incident page.
7. A **Copilot Summary** panel should appear on the right side.
8. Click **Check helper**.
9. Click **Summarize**.

### Enable / disable quickly

Click the extension icon in the Chrome toolbar to toggle the assistant ON/OFF.

- Badge `ON` = panel is active.
- Badge `OFF` = panel is hidden and field extraction stops.
- Click the icon again to bring the panel back.

You do not need to open Chrome extension settings for this.

## 3. Use the real Copilot helper

Stop the mock helper, then run:

```bash
cd helper
python3 copilot-summary-helper.py
```

The helper expects this command to work from the same terminal:

```bash
copilot -s -p "Summarize this test"
```

If Copilot is not installed, not authenticated, disabled by organization policy, or not on PATH, the browser panel will show a visible error.

## 4. Pack as a Chrome extension file

For development, **Load unpacked** is easiest.

To create a `.crx`:

1. Open:

```text
chrome://extensions
```

2. Enable **Developer mode**.
3. Click **Pack extension**.
4. Extension root directory:

```text
servicenow-copilot-summary-assistant/extension
```

5. Leave private key empty the first time.
6. Chrome creates a `.crx` and `.pem` file.

## 5. What fields it reads

It tries to read:

```text
number
short_description
description
```

Extraction strategy:

1. Inject `pageBridge.js` into the page context.
2. Try ServiceNow `g_form.getValue("short_description")` and `g_form.getValue("description")`.
3. Fallback to DOM selectors like:
   - `incident.short_description`
   - `incident.description`
   - `[name="incident.short_description"]`
   - `[name="incident.description"]`
4. The visible UI is always a single top-level floating panel. This avoids duplicate panels and clipped layouts when ServiceNow renders the form inside iframes.

## 6. Error handling you should see in the panel

The UI distinguishes these common errors:

```text
FIELDS_NOT_FOUND
  The extension could not find title/description on the ServiceNow page.

HELPER_NOT_REACHABLE
  The Python helper is not running or not reachable on 127.0.0.1:8765.

HELPER_TIMEOUT
  The helper did not respond in time.

COPILOT_NOT_FOUND
  The helper could not find the copilot command on PATH.

COPILOT_AUTH_FAILED
  Copilot CLI appears unauthenticated or unauthorized.

COPILOT_LICENSE_OR_POLICY_FAILED
  Copilot CLI may be blocked by license or organization policy.

COPILOT_COMMAND_FAILED
  Copilot CLI ran but returned a non-zero exit code.
```

## 7. Change the local helper port

Edit this in `extension/background.js`:

```javascript
const HELPER_URL = "http://127.0.0.1:8765/summarize-incident";
const HEALTH_URL = "http://127.0.0.1:8765/health";
```

And edit this in `helper/copilot-summary-helper.py`:

```python
PORT = 8765
```

## 8. Security notes

- This is a local prototype.
- It sends the extracted ServiceNow title and description to the local helper.
- The real helper then sends those fields to GitHub Copilot CLI.
- Do not use real confidential incident data unless your company policy allows it.
- The extension does not automatically write anything back to ServiceNow.
