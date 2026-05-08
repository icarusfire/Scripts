(() => {
  if (window.__snCopilotSummaryPageBridgeInstalled) return;
  window.__snCopilotSummaryPageBridgeInstalled = true;

  const FIELD_NAMES = [
    "number",
    "short_description",
    "description"
  ];

  function readViaGForm(fieldName) {
    const gForm = window.g_form;
    if (!gForm || typeof gForm.getValue !== "function") return "";

    try {
      const rawValue = gForm.getValue(fieldName);
      if (rawValue !== undefined && rawValue !== null && String(rawValue).trim() !== "") {
        return String(rawValue).trim();
      }
    } catch (_) {
      // Fall through to display value.
    }

    try {
      if (typeof gForm.getDisplayValue === "function") {
        const displayValue = gForm.getDisplayValue(fieldName);
        if (displayValue !== undefined && displayValue !== null) {
          return String(displayValue).trim();
        }
      }
    } catch (_) {
      // Ignore and return empty string.
    }

    return "";
  }

  window.addEventListener("message", event => {
    if (event.source !== window) return;
    if (!event.data || event.data.type !== "SN_COPILOT_SUMMARY_REQUEST_GFORM_FIELDS") return;

    const fields = {};
    for (const fieldName of FIELD_NAMES) {
      fields[fieldName] = readViaGForm(fieldName);
    }

    window.postMessage({
      type: "SN_COPILOT_SUMMARY_GFORM_FIELDS",
      requestId: event.data.requestId,
      hasGForm: Boolean(window.g_form),
      fields
    }, "*");
  });
})();
