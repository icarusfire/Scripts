(() => {
  if (window.__snCopilotSummaryContentInstalled) return;
  window.__snCopilotSummaryContentInstalled = true;

  const ROOT_ID = "sn-copilot-summary-root";
  const BRIDGE_SCRIPT_ID = "sn-copilot-summary-page-bridge";
  const REPORT_INTERVAL_MS = 1500;
  const REPORT_ATTEMPTS = 20;
  const FIELD_REQUEST_TIMEOUT_MS = 800;
  const IS_TOP_FRAME = window.top === window;
  const ENABLED_STORAGE_KEY = "snCopilotEnabled";

  let extensionEnabled = true;
  let reportingRunId = 0;

  function readEnabledSetting() {
    return new Promise(resolve => {
      chrome.runtime.sendMessage({ type: "SN_COPILOT_GET_ENABLED" }, response => {
        if (chrome.runtime.lastError || !response || response.ok === false) {
          // Fail open: if the background worker is temporarily unavailable, keep the extension usable.
          resolve(true);
          return;
        }
        resolve(Boolean(response.enabled));
      });
    });
  }

  function removePanel() {
    if (!IS_TOP_FRAME) return;
    const existing = document.getElementById(ROOT_ID);
    if (existing) existing.remove();
  }

  function applyEnabledState(nextEnabled) {
    extensionEnabled = Boolean(nextEnabled);
    reportingRunId += 1;

    if (!extensionEnabled) {
      removePanel();
      return;
    }

    injectPageBridge();
    reportFieldsRepeatedly(reportingRunId);

    if (IS_TOP_FRAME) {
      createPanel();
    }
  }

  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName !== "local" || !changes[ENABLED_STORAGE_KEY]) return;
    applyEnabledState(Boolean(changes[ENABLED_STORAGE_KEY].newValue));
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "SN_COPILOT_ENABLED_CHANGED") return undefined;
    applyEnabledState(Boolean(message.enabled));
    return undefined;
  });

  function injectPageBridge() {
    if (document.getElementById(BRIDGE_SCRIPT_ID)) return;

    const script = document.createElement("script");
    script.id = BRIDGE_SCRIPT_ID;
    script.src = chrome.runtime.getURL("pageBridge.js");
    script.onload = () => script.remove();
    (document.documentElement || document.head || document.body).appendChild(script);
  }

  function requestGFormFields(timeoutMs = FIELD_REQUEST_TIMEOUT_MS) {
    return new Promise(resolve => {
      const requestId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;

      const timer = setTimeout(() => {
        window.removeEventListener("message", onMessage);
        resolve({ hasGForm: false, fields: {} });
      }, timeoutMs);

      function onMessage(event) {
        if (event.source !== window) return;
        if (!event.data || event.data.type !== "SN_COPILOT_SUMMARY_GFORM_FIELDS") return;
        if (event.data.requestId !== requestId) return;

        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        resolve({
          hasGForm: Boolean(event.data.hasGForm),
          fields: event.data.fields || {}
        });
      }

      window.addEventListener("message", onMessage);
      window.postMessage({
        type: "SN_COPILOT_SUMMARY_REQUEST_GFORM_FIELDS",
        requestId
      }, "*");
    });
  }

  function cssAttrValue(value) {
    return String(value).replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
  }

  function deepQuerySelector(selector, root = document) {
    try {
      const direct = root.querySelector?.(selector);
      if (direct) return direct;
    } catch (_) {
      return null;
    }

    const base = root instanceof Document ? root.documentElement : root;
    if (!base) return null;

    const stack = [base];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;

      if (node.shadowRoot) {
        try {
          const found = node.shadowRoot.querySelector(selector);
          if (found) return found;
          stack.push(node.shadowRoot);
        } catch (_) {
          // Ignore selector errors.
        }
      }

      const children = node.children || [];
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push(children[i]);
      }
    }

    return null;
  }

  function byId(id) {
    const direct = document.getElementById(id);
    if (direct) return direct;
    return deepQuerySelector(`[id="${cssAttrValue(id)}"]`);
  }

  function findFieldElement(fieldName, tableName = "incident") {
    const idCandidates = [
      `${tableName}.${fieldName}`,
      `sys_display.${tableName}.${fieldName}`,
      `sys_original.${tableName}.${fieldName}`,
      `ni.${tableName}.${fieldName}`,
      fieldName
    ];

    for (const id of idCandidates) {
      const el = byId(id);
      if (el) return el;
    }

    const humanLabel = fieldName.replace(/_/g, " ");
    const selectors = [
      `[name="${tableName}.${fieldName}"]`,
      `[name="sys_display.${tableName}.${fieldName}"]`,
      `[name="${fieldName}"]`,
      `[id$=".${fieldName}"]`,
      `[name$=".${fieldName}"]`,
      `[data-field="${fieldName}"]`,
      `[data-name="${fieldName}"]`,
      `input[aria-label*="${humanLabel}" i]`,
      `textarea[aria-label*="${humanLabel}" i]`,
      `[role="textbox"][aria-label*="${humanLabel}" i]`
    ];

    for (const selector of selectors) {
      const el = deepQuerySelector(selector);
      if (el) return el;
    }

    return null;
  }

  function readValueFromElement(el) {
    if (!el) return "";

    const tagName = (el.tagName || "").toLowerCase();

    if (["input", "textarea", "select"].includes(tagName) && "value" in el) {
      return String(el.value || "").trim();
    }

    if (el.isContentEditable) {
      return String(el.innerText || el.textContent || "").trim();
    }

    const ariaValue = el.getAttribute?.("aria-valuetext") || el.getAttribute?.("title") || "";
    return String(el.innerText || el.textContent || ariaValue || "").trim();
  }

  function getFieldValueFromDom(fieldName) {
    return readValueFromElement(findFieldElement(fieldName));
  }

  function firstNonEmpty(...values) {
    for (const value of values) {
      if (value !== undefined && value !== null && String(value).trim() !== "") {
        return String(value).trim();
      }
    }
    return "";
  }

  function scoreIncident(incident) {
    let score = 0;
    if (incident.number) score += 5;
    if (incident.title) score += 40;
    if (incident.description) score += 60;
    if (incident.extraction?.usedGForm) score += 15;
    score += Math.min(String(incident.description || "").length / 100, 40);
    return score;
  }

  async function extractIncidentFromThisFrame() {
    const gForm = await requestGFormFields();
    const g = gForm.fields || {};

    const dom = {
      number: getFieldValueFromDom("number"),
      short_description: getFieldValueFromDom("short_description"),
      description: getFieldValueFromDom("description")
    };

    const incident = {
      number: firstNonEmpty(g.number, dom.number),
      title: firstNonEmpty(g.short_description, dom.short_description),
      description: firstNonEmpty(g.description, dom.description),
      pageTitle: document.title,
      pageUrl: location.href,
      extraction: {
        usedGForm: Boolean(gForm.hasGForm),
        foundTitleViaDom: Boolean(dom.short_description),
        foundDescriptionViaDom: Boolean(dom.description),
        frameIsTop: IS_TOP_FRAME,
        frameUrl: location.href,
        frameTitle: document.title
      }
    };

    incident.extraction.score = scoreIncident(incident);
    return incident;
  }

  function reportCandidateToBackground(incident) {
    if (!extensionEnabled) return;

    chrome.runtime.sendMessage({
      type: "SN_COPILOT_FIELD_CANDIDATE",
      incident
    }, () => {
      // Ignore response and runtime errors here. This runs in every frame and is best-effort.
      void chrome.runtime.lastError;
    });
  }

  async function reportFieldsRepeatedly(runId) {
    for (let i = 0; i < REPORT_ATTEMPTS; i += 1) {
      if (!extensionEnabled || runId !== reportingRunId) return;
      try {
        const incident = await extractIncidentFromThisFrame();
        if (incident.title || incident.description) {
          reportCandidateToBackground(incident);
        }
      } catch (_) {
        // Best-effort background reporting only.
      }
      await new Promise(resolve => setTimeout(resolve, REPORT_INTERVAL_MS));
    }
  }

  function askBackgroundForBestIncident() {
    return new Promise(resolve => {
      chrome.runtime.sendMessage({ type: "SN_COPILOT_GET_BEST_INCIDENT" }, response => {
        if (chrome.runtime.lastError) {
          resolve({
            ok: false,
            errorCode: "EXTENSION_MESSAGE_ERROR",
            userMessage: "Could not ask the extension background worker for extracted ServiceNow fields.",
            technicalDetails: chrome.runtime.lastError.message
          });
          return;
        }
        resolve(response || { ok: false, errorCode: "NO_RESPONSE", userMessage: "No response from background worker." });
      });
    });
  }

  async function getBestIncident() {
    const localIncident = await extractIncidentFromThisFrame();
    if (localIncident.title || localIncident.description) {
      reportCandidateToBackground(localIncident);
    }

    const fromBackground = await askBackgroundForBestIncident();
    const backgroundIncident = fromBackground?.incident || null;

    if (backgroundIncident && scoreIncident(backgroundIncident) >= scoreIncident(localIncident)) {
      return {
        incident: backgroundIncident,
        source: "background-frame-cache",
        warning: fromBackground.warning || ""
      };
    }

    return {
      incident: localIncident,
      source: "top-frame-local",
      warning: ""
    };
  }

  function createPanel() {
    if (!extensionEnabled) return null;
    if (!IS_TOP_FRAME) return null;
    if (document.getElementById(ROOT_ID)) return document.getElementById(ROOT_ID);

    const host = document.createElement("div");
    host.id = ROOT_ID;
    host.style.position = "fixed";
    host.style.right = "18px";
    host.style.top = "88px";
    host.style.width = "440px";
    host.style.maxWidth = "calc(100vw - 36px)";
    host.style.maxHeight = "calc(100vh - 110px)";
    host.style.zIndex = "2147483647";
    host.dataset.snCopilotPosition = "top-frame-floating-panel";
    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .panel {
          box-sizing: border-box;
          width: 100%;
          max-height: calc(100vh - 110px);
          display: flex;
          flex-direction: column;
          border: 1px solid #b8c2cc;
          border-radius: 12px;
          background: #ffffff;
          box-shadow: 0 8px 28px rgba(0,0,0,0.24);
          font-family: Arial, Helvetica, sans-serif;
          color: #17212b;
          overflow: hidden;
        }
        .header {
          flex: 0 0 auto;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 10px 12px;
          border-bottom: 1px solid #d8dee4;
          background: #f7f9fb;
        }
        .title {
          font-weight: 700;
          font-size: 14px;
        }
        .body {
          flex: 1 1 auto;
          min-height: 0;
          overflow: auto;
          padding: 12px;
        }
        .actions {
          display: flex;
          gap: 6px;
          flex-wrap: wrap;
        }
        button {
          border: 1px solid #8a96a3;
          background: #ffffff;
          border-radius: 7px;
          cursor: pointer;
          padding: 6px 10px;
          font-size: 12px;
          color: #17212b;
        }
        button.primary {
          background: #1f6feb;
          border-color: #1f6feb;
          color: #ffffff;
        }
        button:disabled {
          opacity: 0.55;
          cursor: not-allowed;
        }
        .preview, .status, .error-box {
          box-sizing: border-box;
          font-size: 12px;
          line-height: 1.45;
          margin-top: 8px;
        }
        .preview {
          color: #425466;
          background: #f7f9fb;
          border: 1px solid #d8dee4;
          border-radius: 8px;
          padding: 8px;
        }
        .status {
          color: #5b6773;
        }
        .error-box {
          display: none;
          color: #8a0000;
          background: #fff1f1;
          border: 1px solid #e3aaaa;
          border-radius: 8px;
          padding: 8px;
          white-space: pre-wrap;
        }
        textarea {
          box-sizing: border-box;
          width: 100%;
          min-height: 190px;
          resize: vertical;
          border: 1px solid #c8d0d8;
          border-radius: 8px;
          padding: 10px;
          margin-top: 8px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
          font-size: 12px;
          line-height: 1.45;
          color: #17212b;
          background: #fbfcfd;
        }
        .label { font-weight: 700; }
        .small { color: #6a737d; font-size: 11px; margin-top: 4px; }
      </style>

      <div class="panel">
        <div class="header">
          <div class="title">Copilot Incident Summary</div>
          <div class="actions">
            <button id="close">Close</button>
          </div>
        </div>

        <div class="body">
          <div class="actions">
            <button id="summarize" class="primary">Summarize</button>
            <button id="refresh">Refresh fields</button>
            <button id="health">Check helper</button>
            <button id="copy">Copy summary</button>
          </div>

          <div id="preview" class="preview">Reading ServiceNow title and description...</div>
          <textarea id="summary" placeholder="Summary will appear here." spellcheck="false" readonly></textarea>
          <div id="error" class="error-box"></div>
          <div id="status" class="status">Expected local helper: http://127.0.0.1:8765/summarize-incident</div>
        </div>
      </div>
    `;

    shadow.getElementById("summarize").addEventListener("click", () => summarizeIncident(shadow));
    shadow.getElementById("health").addEventListener("click", () => checkHelper(shadow));
    shadow.getElementById("refresh").addEventListener("click", () => refreshPreview(shadow));
    shadow.getElementById("copy").addEventListener("click", () => copySummary(shadow));
    shadow.getElementById("close").addEventListener("click", () => host.remove());

    refreshPreview(shadow);
    return host;
  }

  function setError(shadow, code, userMessage, technicalDetails = "") {
    const error = shadow.getElementById("error");
    error.style.display = "block";
    error.textContent = [
      `Error: ${code || "UNKNOWN_ERROR"}`,
      userMessage || "Unknown error.",
      technicalDetails ? `\nDetails:\n${technicalDetails}` : ""
    ].join("\n").trim();
  }

  function clearError(shadow) {
    const error = shadow.getElementById("error");
    error.style.display = "none";
    error.textContent = "";
  }

  async function refreshPreview(shadow) {
    const preview = shadow.getElementById("preview");
    const status = shadow.getElementById("status");
    clearError(shadow);

    try {
      const { incident, source, warning } = await getBestIncident();
      const titleFound = Boolean(incident.title);
      const descriptionFound = Boolean(incident.description);
      const extraction = incident.extraction || {};

      preview.innerHTML = `
        <div><span class="label">Number:</span> ${escapeHtml(incident.number || "not found")}</div>
        <div><span class="label">Title:</span> ${escapeHtml(truncate(incident.title || "not found", 180))}</div>
        <div><span class="label">Description:</span> ${descriptionFound ? `${String(incident.description).length} characters found` : "not found"}</div>
        <div><span class="label">Source:</span> ${escapeHtml(source)}${extraction.frameIsTop === false ? " / form iframe" : " / top page"}</div>
        <div class="small">Extraction: ${extraction.usedGForm ? "ServiceNow g_form" : "DOM selectors"}; score: ${Math.round(extraction.score || scoreIncident(incident))}</div>
      `;

      if (warning) {
        preview.innerHTML += `<div class="small">${escapeHtml(warning)}</div>`;
      }

      status.textContent = titleFound || descriptionFound
        ? "Fields detected. Click Summarize."
        : "No title/description detected yet. Open a specific incident form, then click Refresh fields.";
    } catch (error) {
      preview.textContent = "Failed to read fields from the page.";
      status.textContent = "Field extraction failed.";
      setError(shadow, "FIELD_EXTRACTION_EXCEPTION", "The extension failed while trying to read ServiceNow fields.", String(error?.stack || error?.message || error));
    }
  }

  async function summarizeIncident(shadow) {
    const summarizeButton = shadow.getElementById("summarize");
    const summary = shadow.getElementById("summary");
    const status = shadow.getElementById("status");

    clearError(shadow);
    summarizeButton.disabled = true;
    summary.value = "Summarizing incident with local helper...";
    status.textContent = "Reading fields...";

    try {
      const { incident } = await getBestIncident();
      await refreshPreview(shadow);

      if (!incident.title && !incident.description) {
        summary.value = "";
        status.textContent = "Field extraction failed.";
        setError(
          shadow,
          "FIELDS_NOT_FOUND",
          "Could not find ServiceNow short_description/title or description on this page.",
          "Open a specific incident form. If your company uses a heavily customized workspace, selectors may need adjustment in content.js."
        );
        return;
      }

      status.textContent = "Calling local helper...";

      chrome.runtime.sendMessage({
        type: "SN_COPILOT_SUMMARIZE_INCIDENT",
        incident
      }, response => {
        summarizeButton.disabled = false;

        if (chrome.runtime.lastError) {
          summary.value = "";
          status.textContent = "Extension message failed.";
          setError(
            shadow,
            "EXTENSION_MESSAGE_ERROR",
            "The content script could not communicate with the extension background worker.",
            chrome.runtime.lastError.message
          );
          return;
        }

        if (!response || !response.ok) {
          summary.value = "";
          status.textContent = "Summary failed.";
          setError(
            shadow,
            response?.errorCode || "NO_RESPONSE",
            response?.userMessage || "No usable response came back from the local helper.",
            response?.technicalDetails || ""
          );
          return;
        }

        summary.value = response.summary || "No summary returned.";
        status.textContent = `Summary returned from ${response.helperUrl || "local helper"}.`;
        clearError(shadow);
      });
    } catch (error) {
      summarizeButton.disabled = false;
      summary.value = "";
      status.textContent = "Summary failed.";
      setError(shadow, "SUMMARY_EXCEPTION", "Unexpected failure while summarizing the incident.", String(error?.stack || error?.message || error));
    }
  }

  function checkHelper(shadow) {
    const status = shadow.getElementById("status");
    const summary = shadow.getElementById("summary");

    clearError(shadow);
    status.textContent = "Checking local helper health...";

    chrome.runtime.sendMessage({ type: "SN_COPILOT_HEALTH_CHECK" }, response => {
      if (chrome.runtime.lastError) {
        setError(shadow, "EXTENSION_MESSAGE_ERROR", "Could not ask background worker to check helper health.", chrome.runtime.lastError.message);
        status.textContent = "Health check failed.";
        return;
      }

      if (!response || !response.ok) {
        setError(
          shadow,
          response?.errorCode || "HEALTH_CHECK_FAILED",
          response?.userMessage || "Local helper health check failed.",
          response?.technicalDetails || ""
        );
        status.textContent = "Health check failed.";
        return;
      }

      summary.value = JSON.stringify(response.health, null, 2);
      status.textContent = "Local helper is reachable.";
    });
  }

  async function copySummary(shadow) {
    const summary = shadow.getElementById("summary");
    const status = shadow.getElementById("status");

    try {
      await navigator.clipboard.writeText(summary.value || "");
      status.textContent = "Copied summary to clipboard.";
    } catch (_) {
      summary.focus();
      summary.select();
      document.execCommand("copy");
      status.textContent = "Copied summary to clipboard.";
    }
  }

  function truncate(value, max) {
    const text = String(value || "");
    return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
  }

  function escapeHtml(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  async function start() {
    extensionEnabled = await readEnabledSetting();
    applyEnabledState(extensionEnabled);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => start(), { once: true });
  } else {
    start();
  }
})();
