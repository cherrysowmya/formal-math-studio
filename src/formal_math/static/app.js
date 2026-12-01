"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const preview = document.querySelector('meta[name="formal-math-mode"]')?.content === "preview";
  const source = $("source-code");
  const output = $("output-code");
  const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
  let preferredTheme = null;
  try { preferredTheme = localStorage.getItem("formal-math-theme"); } catch {}
  function applyTheme(theme) {
    const dark = theme === "dark";
    document.documentElement.dataset.theme = theme;
    $("toggle-theme").setAttribute("aria-pressed", String(dark));
    $("toggle-theme").title = dark ? "Switch to light mode" : "Switch to dark mode";
    $("theme-label").textContent = dark ? "Dark mode" : "Light mode";
  }
  applyTheme(preferredTheme === "light" || preferredTheme === "dark" ? preferredTheme : systemTheme.matches ? "dark" : "light");
  $("toggle-theme").addEventListener("click", () => {
    preferredTheme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(preferredTheme);
    try { localStorage.setItem("formal-math-theme", preferredTheme); } catch {}
  });
  systemTheme.addEventListener("change", (event) => {
    if (preferredTheme !== "light" && preferredTheme !== "dark") applyTheme(event.matches ? "dark" : "light");
  });
  const roleLabels = {
    formal_initial: "Formal prover",
    formal_reviser: "Formal reviser",
    informal_generator: "Informal generator",
    informal_reviewer: "Informal reviewer",
    discussion: "Discussion partner",
    fresh_formal: "Fresh formal prover",
    verification: "Lean verification",
    retrieval: "LeanExplore",
    system: "Workspace",
  };
  const roleOrder = ["formal_initial", "formal_reviser", "informal_generator", "informal_reviewer", "discussion", "fresh_formal"];
  const providerLabels = { openrouter: "OpenRouter", deepseek: "DeepSeek", groq: "Groq", openai: "OpenAI", anthropic: "Claude" };
  const hostedChatHosts = new Set(["openrouter.ai", "api.deepseek.com", "api.groq.com"]);
  const addProviderOption = "+add-provider";
  const terminalStatuses = new Set(["verified", "unverified", "failed", "cancelled"]);
  const state = { config: null, overrides: {}, activeId: null, polling: false, pollingFailures: 0, currentRun: null, eventKeys: new Set(), startedAt: null, downloadUrl: null, toastTimer: null, focusBeforeSettings: null };

  function escapeText(value) { return String(value ?? ""); }
  function countLines(value) { return value ? value.split("\n").length : 0; }
  function updateLines(editor, gutter) {
    const lines = Math.max(1, countLines(editor.value));
    gutter.textContent = Array.from({ length: lines }, (_, i) => i + 1).join("\n");
    gutter.scrollTop = editor.scrollTop;
  }
  function requiresApiKey(provider) {
    if (["openai", "anthropic"].includes(provider.kind)) return true;
    try { return hostedChatHosts.has(new URL(provider.base_url).hostname); }
    catch { return true; }
  }

  function hasConfiguredProvider() {
    return Object.values(state.config?.providers ?? {}).some(
      (provider) => provider.key_configured || !requiresApiKey(provider)
    );
  }

  function runDisabledReason() {
    if (preview) return "Open the local app to run proofs.";
    if (!state.config) return "Connect to the local app first.";
    if (state.activeId) return "A run is already in progress.";
    if (!hasConfiguredProvider()) return "Set up an API provider in Model settings.";
    if (!source.value.trim()) return "Enter or upload Lean code first.";
    return "";
  }

  function updateRunButton() {
    const reason = runDisabledReason();
    $("run-agent").disabled = Boolean(reason);
    $("run-agent").title = reason;
  }

  function updateRunReadiness() {
    updateRunButton();
    if (state.config && !state.activeId && !state.currentRun) {
      setStatus(preview ? "preview" : hasConfiguredProvider() ? "ready" : "setup_required");
    }
  }

  function updateSource() {
    updateLines(source, $("source-lines"));
    $("source-meta").textContent = `${countLines(source.value).toLocaleString()} lines · ${source.value.length.toLocaleString()} characters`;
    updateRunButton();
  }
  function updateOutput(code) {
    output.value = typeof code === "string" ? code : "";
    const present = !!output.value;
    $("output-empty").hidden = present;
    $("result-editor").hidden = !present;
    $("copy-output").disabled = !present;
    $("use-output").disabled = !present || !!state.activeId;
    $("output-meta").textContent = present ? `${countLines(output.value).toLocaleString()} lines · ${output.value.length.toLocaleString()} characters` : "No result yet";
    updateLines(output, $("output-lines"));
  }
  function showToast(message) {
    $("toast").textContent = message;
    $("toast").hidden = false;
    window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(() => { $("toast").hidden = true; }, 3500);
  }
  function showRunError(message) { $("run-error").textContent = message; $("run-error").hidden = !message; }
  function getFilename() {
    let name = $("filename").value.trim().replace(/[\\/]/g, "_") || "theorem.lean";
    if (!name.toLowerCase().endsWith(".lean")) name += ".lean";
    return name;
  }
  function outputFilename(name) { return name.replace(/\.lean$/i, "") + ".proved.lean"; }

  async function api(path, options = {}) {
    if (preview && path !== "./preview-config.json") throw new Error("Use the local app for proof runs, provider connections, and API-key storage.");
    const sendsJSON = ["POST", "PUT", "PATCH"].includes(options.method);
    const response = await fetch(path, { cache: "no-store", ...options, ...(sendsJSON && !options.body ? { body: "{}" } : {}), headers: { ...(sendsJSON ? { "Content-Type": "application/json" } : {}), ...options.headers } });
    let data;
    try { data = await response.json(); } catch { throw new Error(`The local server returned an unreadable response (${response.status}).`); }
    if (!response.ok) {
      const detail = data.detail || data.error || data.message;
      const message = typeof detail === "string" ? detail : Array.isArray(detail) ? detail.map((item) => item.msg || String(item)).join("; ") : `Request failed (${response.status}).`;
      throw new Error(message);
    }
    return data;
  }

  function setStatus(status) {
    const labels = {
      loading: "Connecting",
      preview: "Preview",
      ready: "Ready",
      setup_required: "Setup required",
      queued: "Queued",
      running: "Running",
      verified: "Verified",
      unverified: "Unverified",
      failed: "Failed",
      cancelled: "Stopped",
    };
    const label = labels[status] || status;
    const statusLabel = $("status-label");
    if (statusLabel.textContent !== label) statusLabel.textContent = label;
    $("status-badge").dataset.state = status;
    if (!["ready", "loading", "preview", "setup_required"].includes(status)) {
      $("output-badge").className = `result-badge ${status}`;
      $("output-badge").textContent = { queued: "QUEUED", running: "IN PROGRESS", verified: "LEAN VERIFIED", unverified: "UNVERIFIED", failed: "RUN FAILED", cancelled: "STOPPED" }[status] || status.toUpperCase();
    }
  }

  function setBusy(busy) {
    $("run-button-label").textContent = busy ? "Running…" : "Run agent";
    $("cancel-run").hidden = !busy;
    $("cancel-run").disabled = false;
    $("source-code").readOnly = busy;
    $("filename").disabled = busy;
    $("upload-button").disabled = busy;
    $("use-output").disabled = busy || !output.value;
    $("elapsed-time").hidden = !state.startedAt;
    updateSource();
  }

  function formatTime(value) {
    const dateValue = typeof value === "number" && value < 1e12 ? value * 1000 : value;
    const date = dateValue ? new Date(dateValue) : new Date();
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  }
  function renderEvents(events) {
    if (!Array.isArray(events)) return;
    const feed = $("activity-feed");
    const nearBottom = feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 60;
    let added = false;
    events.forEach((event) => {
      const key = event.seq != null ? String(event.seq) : JSON.stringify([event.time, event.role, event.message, event.kind]);
      if (state.eventKeys.has(key)) return;
      state.eventKeys.add(key);
      const row = document.createElement("li");
      const safeKind = ["error", "success", "info", "warning"].includes(event.kind) ? event.kind : "info";
      row.className = `activity-event kind-${safeKind}`;
      const time = document.createElement("time"); time.className = "event-time"; time.textContent = formatTime(event.time); if (event.time) time.dateTime = String(event.time);
      const role = document.createElement("span"); role.className = "event-role"; role.textContent = roleLabels[event.role] || escapeText(event.role || "Workspace").replace(/_/g, " ");
      const message = document.createElement("p"); message.className = "event-message"; message.textContent = escapeText(event.message);
      row.append(time, role, message); feed.append(row); added = true;
    });
    $("event-count").textContent = state.eventKeys.size.toLocaleString();
    $("activity-empty").hidden = state.eventKeys.size > 0;
    if (added && nearBottom) feed.scrollTop = feed.scrollHeight;
  }

  function renderRun(run) {
    state.currentRun = run;
    renderEvents(run.events);
    if (typeof run.code === "string" && run.code !== output.value) updateOutput(run.code);
    const verified = run.status === "verified" && run.verified === true;
    const displayStatus = run.status === "verified" && !verified ? "unverified" : run.status;
    setStatus(displayStatus);
    if (run.filename) $("output-filename").textContent = run.filename;
    state.downloadUrl = typeof run.download_url === "string" && run.download_url.startsWith("/api/runs/") ? run.download_url : null;
    $("download-output").disabled = !state.downloadUrl || !output.value || !terminalStatuses.has(run.status);
    showRunError(run.error || "");
    if (terminalStatuses.has(run.status)) {
      state.activeId = null;
      setBusy(false);
      $("run-button-label").textContent = "Run again";
    }
  }

  async function pollRun() {
    if (!state.activeId || state.polling) return;
    state.polling = true;
    const id = state.activeId;
    try {
      const run = await api(`/api/runs/${encodeURIComponent(id)}`);
      if (state.activeId !== id) return;
      state.pollingFailures = 0;
      renderRun(run);
    } catch (error) {
      state.pollingFailures += 1;
      if (state.pollingFailures >= 3) showRunError(`Connection to the local harness was interrupted. Retrying automatically. ${error.message}`);
    } finally {
      state.polling = false;
      if (state.activeId) window.setTimeout(pollRun, Math.min(1000 * Math.max(1, state.pollingFailures), 5000));
    }
  }

  async function startRun() {
    if (preview) { showRunError("Open the local app to run agents and verify proofs with Lean."); return; }
    if (runDisabledReason()) return;
    const filename = getFilename(); $("filename").value = filename;
    showRunError("");
    state.activeId = "starting";
    state.startedAt = Date.now();
    state.eventKeys.clear(); $("activity-feed").replaceChildren(); $("event-count").textContent = "0"; $("activity-empty").hidden = false;
    state.downloadUrl = null; $("download-output").disabled = true;
    updateOutput(""); $("output-filename").textContent = outputFilename(filename);
    setBusy(true); setStatus("queued");
    try {
      const run = await api("/api/runs", { method: "POST", body: JSON.stringify({ code: source.value, filename, role_overrides: state.overrides }) });
      if (!run.id) throw new Error("The local server did not return a run identifier.");
      state.activeId = run.id;
      renderRun(run);
      if (state.activeId) pollRun();
    } catch (error) {
      state.activeId = null; setBusy(false); setStatus("failed"); showRunError(error.message);
    }
  }

  function readOverrides() {
    try {
      const value = JSON.parse(localStorage.getItem("formal-math-role-overrides") || "{}");
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  }
  function validOverrides(saved) {
    const result = {};
    for (const [name, override] of Object.entries(saved)) {
      if (!state.config.roles[name] || !override || typeof override !== "object") continue;
      const provider = typeof override.provider === "string" ? override.provider : state.config.roles[name].provider;
      const model = typeof override.model === "string" ? override.model.trim() : "";
      if (state.config.providers[provider] && model) result[name] = { provider, model };
    }
    return result;
  }
  function providerName(name) {
    return Object.hasOwn(providerLabels, name) ? providerLabels[name] : name.replace(/_/g, " ");
  }

  function fillSelect(select, options, selected = select.value) {
    select.replaceChildren(...options.map(([value, label]) => new Option(label, value)));
    if (options.some(([value]) => value === selected)) select.value = selected;
  }

  function providerChoices() {
    return Object.keys(state.config.providers).map((name) => [name, providerName(name)]);
  }

  function refreshRoleProviders() {
    // Presets need a key, while a custom connection is saved as soon as it is added.
    const choices = providerChoices().filter(([name]) => {
      const provider = state.config.providers[name];
      return provider.key_configured || !Object.hasOwn(providerLabels, name) || !requiresApiKey(provider);
    });
    const root = $("role-settings");
    root.hidden = choices.length === 0;
    $("no-role-providers").hidden = !root.hidden;

    for (const card of root.children) {
      const name = card.dataset.role;
      const select = card.querySelector('[data-field="provider"]');
      const selected = select.value || state.overrides[name]?.provider || state.config.roles[name].provider;
      const available = choices.some(([provider]) => provider === selected);
      fillSelect(select, available ? choices : [["", "Choose a provider"], ...choices], available ? selected : "");
      if (!available) select.options[0].disabled = true;
      card.querySelector('[data-field="model"]').disabled = !select.value;
    }
  }

  function showSelectedRole() {
    const selected = $("settings-role").value;
    for (const card of $("role-settings").children) {
      card.hidden = card.dataset.role !== selected;
    }
  }

  function renderRoles() {
    const roles = state.config.roles;
    const root = $("role-settings");
    const names = [
      ...roleOrder.filter((role) => roles[role]),
      ...Object.keys(roles).filter((role) => !roleOrder.includes(role)),
    ];
    const options = names.map((name) => [name, roleLabels[name] || name.replace(/_/g, " ")]);
    fillSelect($("settings-role"), options);
    $("settings-role").disabled = !options.length;

    root.replaceChildren(...options.map(([name, title]) => {
      const settings = roles[name];
      const override = state.overrides[name] || {};
      const card = document.createElement("div");
      card.className = "role-card";
      card.dataset.role = name;

      const fields = document.createElement("div");
      fields.className = "role-inputs";
      const providerLabel = document.createElement("label");
      providerLabel.textContent = "Provider";
      const select = document.createElement("select");
      select.dataset.field = "provider";
      select.setAttribute("aria-label", `${title} provider`);
      providerLabel.append(select);

      const modelLabel = document.createElement("label");
      modelLabel.textContent = "Model";
      const input = document.createElement("input");
      input.type = "text";
      input.dataset.field = "model";
      input.value = override.model || settings.model || "";
      input.spellcheck = false;
      input.autocomplete = "off";
      input.maxLength = 200;
      input.setAttribute("aria-label", `${title} model`);
      select.addEventListener("change", () => { input.disabled = !select.value; });
      modelLabel.append(input);
      fields.append(providerLabel, modelLabel);

      const limits = document.createElement("div");
      limits.className = "token-limits";
      for (const [label, number] of [
        ["Input", settings.input_tokens],
        ["Output", settings.output_tokens],
        ["Context", settings.context_tokens],
      ]) {
        const item = document.createElement("span");
        const value = document.createElement("strong");
        item.textContent = label;
        value.textContent = typeof number === "number" ? number.toLocaleString() : "Server default";
        item.append(value);
        limits.append(item);
      }
      card.append(fields, limits);
      return card;
    }));
    refreshRoleProviders();
    showSelectedRole();
  }

  function providerCard(name, provider) {
    const displayName = providerName(name);
    const needsKey = requiresApiKey(provider);
    const card = document.createElement("div");
    card.className = "provider-card";
    card.dataset.provider = name;

    const row = document.createElement("div");
    row.className = "provider-connection";
    const labels = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = displayName;
    const endpoint = document.createElement("code");
    endpoint.textContent = provider.base_url;
    labels.append(title, endpoint);
    const badge = document.createElement("span");
    badge.className = "credential-badge";
    if (provider.key_source === ".env") badge.textContent = "KEY SAVED LOCALLY";
    else if (provider.key_configured) badge.textContent = "KEY IN ENVIRONMENT";
    else if (needsKey) {
      badge.textContent = "NO KEY SAVED";
      badge.classList.add("missing");
    } else {
      badge.textContent = "KEY OPTIONAL";
    }
    row.append(labels, badge);
    card.append(row);
    if (!provider.key_editable) return card;

    const label = document.createElement("label");
    label.className = "api-key-label";
    label.textContent = needsKey ? "API key" : "API key (optional)";
    const input = document.createElement("input");
    input.type = "password";
    input.dataset.field = "api-key";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.autocapitalize = "off";
    input.maxLength = 8192;
    input.placeholder = provider.key_configured ? "Paste a replacement key" : "Paste your API key";
    input.disabled = preview;
    label.append(input);
    card.append(label);
    if (provider.key_source === ".env") {
      const removeLabel = document.createElement("label");
      removeLabel.className = "remove-key-label";
      const remove = document.createElement("input");
      remove.type = "checkbox";
      remove.dataset.field = "remove-key";
      remove.addEventListener("change", () => {
        input.disabled = remove.checked;
        input.value = "";
      });
      removeLabel.append(remove, document.createTextNode("Remove saved key (an environment key can still be used)"));
      card.append(removeLabel);
    }
    return card;
  }

  function showSelectedProvider() {
    const selected = $("settings-provider").value;
    for (const card of $("provider-connections").children) {
      card.hidden = card.dataset.provider !== selected;
    }
    $("custom-provider-form").hidden = selected !== addProviderOption;
  }

  function renderProviderSelect(selected) {
    fillSelect($("settings-provider"), [
      ...providerChoices(),
      [addProviderOption, "Add an API provider…"],
    ], selected);
    $("settings-provider").disabled = false;
    showSelectedProvider();
  }

  function renderSettings() {
    if (!state.config) return;
    renderRoles();
    const cards = Object.entries(state.config.providers).map(([name, provider]) => providerCard(name, provider));
    $("provider-connections").replaceChildren(...cards);
    const selected = $("settings-provider").value
      || state.overrides.formal_initial?.provider
      || state.config.roles.formal_initial?.provider;
    renderProviderSelect(selected);
  }

  function openSettings() {
    state.focusBeforeSettings = document.activeElement;
    $("settings-error").hidden = true;
    $("provider-error").hidden = true;
    renderSettings();
    $("settings-backdrop").hidden = false;
    $("settings-panel").hidden = false;
    document.body.style.overflow = "hidden";
    $("close-settings").focus();
  }

  function setSettingsBusy(busy) {
    $("save-settings").disabled = busy || preview || !state.config;
    $("add-provider").disabled = busy || preview || !state.config;
    $("reset-settings").disabled = busy || !state.config;
  }

  async function addProvider() {
    if ($("add-provider").disabled) return;
    $("provider-error").hidden = true;
    const name = $("new-provider-name").value.trim();
    setSettingsBusy(true);
    try {
      state.config = await api("/api/providers", { method: "POST", body: JSON.stringify({
        name,
        kind: $("new-provider-kind").value,
        base_url: $("new-provider-url").value.trim(),
      }) });

      // Keep existing cards so unsaved keys and role settings survive the addition.
      $("provider-connections").append(providerCard(name, state.config.providers[name]));
      refreshRoleProviders();

      const picker = $("settings-provider");
      const showNewProvider = picker.value === addProviderOption;
      renderProviderSelect(showNewProvider ? name : picker.value);
      if (showNewProvider && !$("settings-panel").hidden) picker.focus();
      $("new-provider-name").value = "";
      $("new-provider-url").value = "";
      updateRunReadiness();
      showToast("Provider added. Assign it and its model under Agent role.");
    } catch (error) {
      if ($("settings-provider").value === addProviderOption) {
        $("provider-error").textContent = error.message;
        $("provider-error").hidden = false;
      }
    } finally {
      setSettingsBusy(false);
    }
  }

  function closeSettings() {
    for (const input of $("provider-connections").querySelectorAll('input[type="password"]')) input.value = "";
    $("settings-backdrop").hidden = true; $("settings-panel").hidden = true;
    document.body.style.overflow = ""; state.focusBeforeSettings?.focus();
  }
  async function saveSettings() {
    if ($("save-settings").disabled) return;
    // Keep saved assignments if a connection is temporarily unavailable.
    const overrides = { ...state.overrides };
    for (const card of $("role-settings").querySelectorAll(".role-card")) {
      const name = card.dataset.role;
      const provider = card.querySelector('[data-field="provider"]').value;
      if (!provider) continue;
      const input = card.querySelector('[data-field="model"]');
      const model = input.value.trim();
      if (!model) {
        $("settings-role").value = name;
        showSelectedRole();
        input.focus();
        showToast("Enter a model name for this role.");
        return;
      }
      const defaults = state.config.roles[name];
      if (provider !== defaults.provider || model !== defaults.model) overrides[name] = { provider, model };
      else delete overrides[name];
    }
    const apiKeys = {};
    for (const card of $("provider-connections").querySelectorAll(".provider-card")) {
      const input = card.querySelector('[data-field="api-key"]');
      if (card.querySelector('[data-field="remove-key"]')?.checked) apiKeys[card.dataset.provider] = null;
      else if (input?.value.trim()) apiKeys[card.dataset.provider] = input.value.trim();
    }
    setSettingsBusy(true);
    $("settings-error").hidden = true;
    try {
      if (Object.keys(apiKeys).length) state.config = await api("/api/credentials", { method: "POST", body: JSON.stringify({ api_keys: apiKeys }) });
      state.overrides = overrides;
      try { localStorage.setItem("formal-math-role-overrides", JSON.stringify(overrides)); } catch { /* Storage can be unavailable in private windows. */ }
      refreshRoleProviders();
      updateRunReadiness();
      closeSettings();
      showToast(state.activeId ? "Settings saved for the next run." : "Model settings applied.");
    } catch (error) {
      $("settings-error").textContent = error.message; $("settings-error").hidden = false;
    } finally {
      for (const input of $("provider-connections").querySelectorAll('input[type="password"]')) input.value = "";
      setSettingsBusy(false);
    }
  }

  async function loadConfig() {
    try {
      const config = await api(preview ? "./preview-config.json" : "/api/config");
      if (!config.roles || !config.providers) throw new Error("The server configuration is missing role or provider settings.");
      state.config = config; state.overrides = validOverrides(readOverrides());
      $("connection-error").hidden = true;
      if (preview) {
        $("credential-help").textContent = "You can enter and save API keys in the local app.";
      }
      renderSettings();
      setSettingsBusy(false);
      updateRunReadiness();
    } catch (error) {
      $("connection-error-message").textContent = `Cannot load the local harness configuration. ${error.message}`;
      $("connection-error").hidden = false;
      if (!state.activeId) setStatus("failed");
    }
  }

  source.addEventListener("input", updateSource);
  source.addEventListener("scroll", () => { $("source-lines").scrollTop = source.scrollTop; });
  output.addEventListener("scroll", () => { $("output-lines").scrollTop = output.scrollTop; });
  source.addEventListener("keydown", (event) => {
    if (event.key === "Tab" && !source.readOnly) { event.preventDefault(); const start = source.selectionStart; const end = source.selectionEnd; source.setRangeText("  ", start, end, "end"); updateSource(); }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); startRun(); }
  });
  $("upload-button").addEventListener("click", () => $("file-upload").click());
  $("file-upload").addEventListener("change", async (event) => {
    const file = event.target.files?.[0]; if (!file) return;
    try {
      if (!file.name.toLowerCase().endsWith(".lean")) throw new Error("Choose a Lean source file with the .lean extension.");
      const maxBytes = state.config?.limits?.max_input_bytes || 262144;
      if (file.size > maxBytes) throw new Error(`Choose a Lean file no larger than ${Math.floor(maxBytes / 1024).toLocaleString()} KB.`);
      const text = await file.text();
      if (text.includes("\u0000")) throw new Error("The selected file contains binary data. Choose a UTF-8 Lean source file.");
      source.value = text; $("filename").value = file.name; updateSource(); showRunError(""); showToast(`Loaded ${file.name}`); source.focus();
    } catch (error) { showRunError(error.message); }
    event.target.value = "";
  });
  $("run-agent").addEventListener("click", startRun);
  $("cancel-run").addEventListener("click", async () => {
    if (!state.activeId || state.activeId === "starting") return;
    $("cancel-run").disabled = true; $("cancel-run").textContent = "Stopping…";
    try { const run = await api(`/api/runs/${encodeURIComponent(state.activeId)}/cancel`, { method: "POST" }); if (run.id && run.status) renderRun(run); }
    catch (error) { showRunError(error.message); $("cancel-run").disabled = false; }
    finally { $("cancel-run").textContent = "Stop run"; }
  });
  $("copy-output").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(output.value); showToast("Lean code copied."); }
    catch { output.focus(); output.select(); showToast("Select the result and copy it with your keyboard."); }
  });
  $("use-output").addEventListener("click", () => { if (state.activeId || !output.value) return; source.value = output.value; updateSource(); source.focus(); showToast("Result moved to the source editor."); });
  $("download-output").addEventListener("click", () => { if (!state.downloadUrl) return; const link = document.createElement("a"); link.href = state.downloadUrl; link.download = $("output-filename").textContent || "result.lean"; document.body.append(link); link.click(); link.remove(); });
  $("open-settings").addEventListener("click", openSettings);
  $("close-settings").addEventListener("click", closeSettings);
  $("settings-backdrop").addEventListener("click", closeSettings);
  $("save-settings").addEventListener("click", saveSettings);
  $("add-provider").addEventListener("click", addProvider);
  $("settings-provider").addEventListener("change", () => {
    $("provider-error").hidden = true;
    showSelectedProvider();
  });
  $("settings-role").addEventListener("change", showSelectedRole);
  $("reset-settings").addEventListener("click", () => {
    state.overrides = {};
    try { localStorage.removeItem("formal-math-role-overrides"); } catch {}
    renderRoles();
    showToast("Server defaults restored.");
  });
  $("retry-config").addEventListener("click", loadConfig);
  document.addEventListener("keydown", (event) => {
    if ($("settings-panel").hidden) return;
    if (event.key === "Escape") { closeSettings(); return; }
    if (event.key === "Tab") {
      const focusable = [...$("settings-panel").querySelectorAll("button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href]")]
        .filter((item) => !item.closest("[hidden]"));
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  });
  window.setInterval(() => {
    if (!state.startedAt || !state.activeId) return;
    const seconds = Math.floor((Date.now() - state.startedAt) / 1000);
    $("elapsed-time").textContent = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  }, 1000);
  $("preview-notice").hidden = !preview;
  updateSource(); updateOutput(""); loadConfig();
})();
