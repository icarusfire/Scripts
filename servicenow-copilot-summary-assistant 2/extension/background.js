const HELPER_URL = "http://127.0.0.1:8765/summarize-incident";
const HEALTH_URL = "http://127.0.0.1:8765/health";
const REQUEST_TIMEOUT_MS = 120000;
const FIELD_CACHE_TTL_MS = 120000;
const ENABLED_STORAGE_KEY = "snCopilotEnabled";

const fieldCandidatesByTab = new Map();


function getEnabled(callback) {
  chrome.storage.local.get({ [ENABLED_STORAGE_KEY]: true }, items => {
    callback(Boolean(items[ENABLED_STORAGE_KEY]));
  });
}

function setEnabled(enabled, callback = () => {}) {
  chrome.storage.local.set({ [ENABLED_STORAGE_KEY]: Boolean(enabled) }, callback);
}

function updateActionBadge(enabled) {
  chrome.action.setBadgeText({ text: enabled ? "ON" : "OFF" });
  chrome.action.setBadgeBackgroundColor({ color: enabled ? "#1f883d" : "#8c959f" });
  chrome.action.setTitle({
    title: enabled
      ? "ServiceNow Copilot Summary Assistant is ON. Click to disable."
      : "ServiceNow Copilot Summary Assistant is OFF. Click to enable."
  });
}

function notifyTabEnabledChanged(tabId, enabled) {
  if (typeof tabId !== "number") return;

  chrome.tabs.sendMessage(tabId, {
    type: "SN_COPILOT_ENABLED_CHANGED",
    enabled: Boolean(enabled)
  }, () => {
    // The active page may not be a ServiceNow page or may not have a content script yet.
    void chrome.runtime.lastError;
  });
}

chrome.runtime.onInstalled.addListener(() => {
  getEnabled(updateActionBadge);
});

chrome.runtime.onStartup.addListener(() => {
  getEnabled(updateActionBadge);
});

chrome.action.onClicked.addListener(tab => {
  getEnabled(currentValue => {
    const nextValue = !currentValue;
    setEnabled(nextValue, () => {
      updateActionBadge(nextValue);
      notifyTabEnabledChanged(tab?.id, nextValue);
    });
  });
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes[ENABLED_STORAGE_KEY]) return;
  updateActionBadge(Boolean(changes[ENABLED_STORAGE_KEY].newValue));
});

function makeError(code, userMessage, technicalDetails = "") {
  return {
    ok: false,
    errorCode: code,
    userMessage,
    technicalDetails
  };
}

function scoreIncident(incident = {}) {
  let score = 0;
  if (incident.number) score += 5;
  if (incident.title) score += 40;
  if (incident.description) score += 60;
  if (incident.extraction?.usedGForm) score += 15;
  score += Math.min(String(incident.description || "").length / 100, 40);
  return score;
}

function rememberFieldCandidate(sender, incident) {
  const tabId = sender?.tab?.id;
  if (typeof tabId !== "number") return;

  const frameId = sender?.frameId ?? 0;
  const now = Date.now();
  const normalizedIncident = {
    ...(incident || {}),
    extraction: {
      ...(incident?.extraction || {}),
      frameId,
      tabId,
      score: scoreIncident(incident || {})
    }
  };

  if (!fieldCandidatesByTab.has(tabId)) {
    fieldCandidatesByTab.set(tabId, new Map());
  }

  fieldCandidatesByTab.get(tabId).set(frameId, {
    incident: normalizedIncident,
    updatedAt: now
  });
}

function getBestFieldCandidate(sender) {
  const tabId = sender?.tab?.id;
  if (typeof tabId !== "number") {
    return makeError(
      "NO_TAB_ID",
      "The extension could not determine the current browser tab.",
      "This should not happen on a normal ServiceNow tab."
    );
  }

  const candidates = fieldCandidatesByTab.get(tabId);
  if (!candidates || candidates.size === 0) {
    return {
      ok: true,
      incident: null,
      warning: "No incident fields have been reported by any ServiceNow frame yet."
    };
  }

  const now = Date.now();
  let best = null;

  for (const [frameId, entry] of candidates.entries()) {
    if (!entry || now - entry.updatedAt > FIELD_CACHE_TTL_MS) {
      candidates.delete(frameId);
      continue;
    }

    const score = scoreIncident(entry.incident);
    if (!best || score > best.score || (score === best.score && entry.updatedAt > best.updatedAt)) {
      best = {
        score,
        updatedAt: entry.updatedAt,
        incident: entry.incident
      };
    }
  }

  if (!best) {
    return {
      ok: true,
      incident: null,
      warning: "Cached ServiceNow fields expired. Click Refresh fields."
    };
  }

  return {
    ok: true,
    incident: best.incident,
    warning: ""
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

  if (message.type === "SN_COPILOT_GET_ENABLED") {
    getEnabled(enabled => sendResponse({ ok: true, enabled }));
    return true;
  }

  if (message.type === "SN_COPILOT_FIELD_CANDIDATE") {
    rememberFieldCandidate(sender, message.incident || {});
    sendResponse({ ok: true });
    return undefined;
  }

  if (message.type === "SN_COPILOT_GET_BEST_INCIDENT") {
    sendResponse(getBestFieldCandidate(sender));
    return undefined;
  }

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
