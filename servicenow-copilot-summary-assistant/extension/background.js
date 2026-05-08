const HELPER_URL = "http://127.0.0.1:8765/summarize-incident";
const HEALTH_URL = "http://127.0.0.1:8765/health";
const REQUEST_TIMEOUT_MS = 120000;

function makeError(code, userMessage, technicalDetails = "") {
  return {
    ok: false,
    errorCode: code,
    userMessage,
    technicalDetails
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

async function callLocalHelper(payload) {
  let response;

  try {
    response = await fetchWithTimeout(HELPER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      return makeError(
        "HELPER_TIMEOUT",
        "Local helper did not respond in time.",
        `Expected helper endpoint: ${HELPER_URL}`
      );
    }

    return makeError(
      "HELPER_NOT_REACHABLE",
      "Cannot reach the local Python helper. Start helper/copilot-summary-helper.py and try again.",
      `${String(error?.message || error)}\nExpected helper endpoint: ${HELPER_URL}`
    );
  }

  const rawText = await response.text();
  let body = {};

  try {
    body = rawText ? JSON.parse(rawText) : {};
  } catch (error) {
    return makeError(
      "HELPER_BAD_JSON",
      "Local helper responded, but the response was not valid JSON.",
      rawText.slice(0, 4000)
    );
  }

  if (!response.ok || body.ok === false) {
    return makeError(
      body.errorCode || `HELPER_HTTP_${response.status}`,
      body.userMessage || body.error || `Local helper returned HTTP ${response.status}.`,
      body.technicalDetails || JSON.stringify(body, null, 2)
    );
  }

  return {
    ok: true,
    summary: body.summary || "No summary returned by helper.",
    helperUrl: HELPER_URL,
    raw: body
  };
}

async function checkHealth() {
  try {
    const response = await fetchWithTimeout(HEALTH_URL, { method: "GET" }, 5000);
    const body = await response.json();
    return {
      ok: response.ok && body.ok !== false,
      health: body,
      helperUrl: HEALTH_URL
    };
  } catch (error) {
    return makeError(
      "HEALTH_CHECK_FAILED",
      "Local helper health check failed.",
      `${String(error?.message || error)}\nExpected health endpoint: ${HEALTH_URL}`
    );
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return undefined;

  if (message.type === "SN_COPILOT_SUMMARIZE_INCIDENT") {
    const payload = {
      source: "servicenow-copilot-summary-extension",
      tabUrl: sender?.tab?.url || null,
      frameId: sender?.frameId ?? null,
      requestedAt: new Date().toISOString(),
      incident: message.incident || {}
    };

    callLocalHelper(payload).then(sendResponse).catch(error => {
      sendResponse(makeError(
        "EXTENSION_BACKGROUND_ERROR",
        "Extension background worker failed while calling the local helper.",
        String(error?.stack || error?.message || error)
      ));
    });

    return true;
  }

  if (message.type === "SN_COPILOT_HEALTH_CHECK") {
    checkHealth().then(sendResponse).catch(error => {
      sendResponse(makeError(
        "EXTENSION_HEALTH_ERROR",
        "Extension background worker failed during health check.",
        String(error?.stack || error?.message || error)
      ));
    });

    return true;
  }

  return undefined;
});
