import { AiConnect } from '@tensorpass/aiconnect';

const MICRO_USD_PER_USD = 1_000_000;
const numberFmt = new Intl.NumberFormat('en-US');

const sdkStatusEl = document.getElementById('sdk-status');
const activePathEl = document.getElementById('active-path');
const breakerBadgesEl = document.getElementById('breaker-badges');
const siteKeyEl = document.getElementById('site-key-label');
const mcpOutputEl = document.getElementById('mcp-output');
const mcpMetaEl = document.getElementById('mcp-meta');
const pathAAlertEl = document.getElementById('path-a-alert');
const pathBAlertEl = document.getElementById('path-b-alert');
const gatewayOutputEl = document.getElementById('gateway-output');
const gatewayMetaEl = document.getElementById('gateway-meta');
const resultStripEl = document.getElementById('result-strip');
const ledgerSummaryEl = document.getElementById('ledger-summary');
const ledgerEntriesEl = document.getElementById('ledger-entries');
const usageProgressEl = document.getElementById('usage-progress');
const usagePctLabelEl = document.getElementById('usage-pct-label');

const apiKeyInput = document.getElementById('api-key-input');
const toggleKeyBtn = document.getElementById('btn-toggle-key');
const promptInput = document.getElementById('prompt-input');
const modelSelect = document.getElementById('model-select');
const maxTokensInput = document.getElementById('max-tokens-input');
const faultSelect = document.getElementById('fault-select');
const idemInput = document.getElementById('idem-input');
const chatForm = document.getElementById('chat-form');
const submitChatBtn = document.getElementById('btn-submit-chat');
const presetFailoverBtn = document.getElementById('preset-failover');
const presetTimeoutBtn = document.getElementById('preset-timeout');
const faultPresetBtns = new Set([presetFailoverBtn, presetTimeoutBtn]);
const pathBButtons = [submitChatBtn, ...document.querySelectorAll('.chip')];

let rpcSeq = 1;
let scenarioSeq = 1;
let clientConfig = {
  siteKey: 'tp_demo_local_placeholder',
  demoAccountId: 'acct_demo',
  isProduction: false,
  demoApiKey: null,
};
let aiConnect = null;

function formatMinor(minor) {
  return `${numberFmt.format(minor)} µUSD`;
}

function formatUsd(minor) {
  const dollars = minor / MICRO_USD_PER_USD;
  return dollars >= 0.01 ? `$${dollars.toFixed(2)}` : `$${dollars.toFixed(6)}`;
}

function setBadge(el, text, kind) {
  el.textContent = text;
  el.className = `badge badge-${kind}`;
}

function createBadge(text, kind) {
  const span = document.createElement('span');
  span.className = `badge badge-${kind}`;
  span.textContent = text;
  return span;
}

function renderBreakers(providers) {
  breakerBadgesEl.innerHTML = '';
  if (!providers || typeof providers !== 'object') return;
  for (const [providerId, snap] of Object.entries(providers)) {
    const state = snap?.state ?? 'UNKNOWN';
    const failures = snap?.consecutiveFailures ?? 0;
    const kind =
      state === 'CLOSED' ? 'ok' : state === 'HALF_OPEN' ? 'warn' : 'err';
    const suffix =
      state === 'CLOSED' && failures > 0 ? ` (${failures} err)` : '';
    breakerBadgesEl.appendChild(
      createBadge(`${providerId}: ${state}${suffix}`, kind),
    );
  }
}

function renderMetrics(usage) {
  if (!usage) return;
  const acct = usage.account;
  const alertsText =
    !usage.alerts?.length
      ? 'none'
      : usage.alerts.map((a) => `${a.thresholdPct}%`).join(', ');

  const cards = [
    ['Account', acct.id, acct.status],
    ['Balance', formatUsd(acct.balanceMinor), formatMinor(acct.balanceMinor)],
    ['Reserved', formatUsd(acct.reservedMinor), formatMinor(acct.reservedMinor)],
    ['Available', formatUsd(acct.availableMinor), formatMinor(acct.availableMinor)],
    [
      'Cycle Spent',
      formatUsd(usage.effectiveCycleSpentMinor),
      `${usage.effectiveCycleKey}`,
    ],
    ['Usage Alerts', alertsText, `${usage.usagePct}% of plan`],
  ];

  ledgerSummaryEl.innerHTML = '';
  for (const [label, value, sub] of cards) {
    const div = document.createElement('div');
    div.className = 'metric';

    const l = document.createElement('div');
    l.className = 'metric-label';
    l.textContent = label;

    const v = document.createElement('div');
    v.className = 'metric-value';
    v.textContent = value;

    const s = document.createElement('div');
    s.className = 'metric-sub';
    s.textContent = sub;

    div.append(l, v, s);
    ledgerSummaryEl.appendChild(div);
  }

  const clampedPct = Math.min(100, Math.max(0, Number(usage.usagePct) || 0));
  usageProgressEl.value = clampedPct;
  usageProgressEl.className =
    clampedPct >= 100
      ? 'progress-err'
      : clampedPct >= 80
        ? 'progress-warn'
        : '';
  usagePctLabelEl.textContent = `${usage.usagePct}% (${formatUsd(usage.effectiveCycleSpentMinor)} / ${formatUsd(acct.monthlyAllowanceMinor)})`;
}

function renderLedgerEntries(entries) {
  ledgerEntriesEl.innerHTML = '';
  if (!Array.isArray(entries) || entries.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'output-meta';
    empty.textContent = 'No ledger entries recorded yet.';
    ledgerEntriesEl.appendChild(empty);
    return;
  }

  for (const entry of entries.slice(0, 8)) {
    const row = document.createElement('div');
    row.className = 'ledger-row';

    const typeEl = document.createElement('span');
    typeEl.className = `entry-type entry-${entry.entryType}`;
    typeEl.textContent = entry.entryType;

    const detailEl = document.createElement('span');
    detailEl.className = 'ledger-detail';
    const reason = entry.metadata?.reason ? ` (${entry.metadata.reason})` : '';
    const ref = entry.requestId ? entry.requestId.slice(0, 22) : 'system';
    detailEl.textContent = `${ref}${reason} -> bal ${numberFmt.format(entry.balanceAfterMinor)}`;

    const amtEl = document.createElement('span');
    amtEl.className = 'ledger-amount';
    const sign = entry.entryType === 'TOP_UP' ? '+' : entry.entryType === 'SETTLE' ? '-' : '';
    amtEl.textContent = `${sign}${numberFmt.format(entry.amountMinor)} µUSD`;
    row.title = `${entry.entryType} ${entry.requestId ?? 'system'}${reason}`;

    row.append(typeEl, detailEl, amtEl);
    ledgerEntriesEl.appendChild(row);
  }
}

function renderResultStrip(info) {
  resultStripEl.innerHTML = '';
  resultStripEl.classList.remove('hidden');

  const statusKind =
    info.httpStatus >= 200 && info.httpStatus < 300
      ? 'ok'
      : info.httpStatus >= 500
        ? 'err'
        : 'warn';
  resultStripEl.appendChild(createBadge(`HTTP ${info.httpStatus}`, statusKind));

  if (info.body?.provider) {
    resultStripEl.appendChild(
      createBadge(`Provider: ${info.body.provider}`, 'neutral'),
    );
  }
  if (info.body?.failoverUsed) {
    resultStripEl.appendChild(createBadge('Failover Used', 'warn'));
  }
  if (info.idempotentReplay) {
    resultStripEl.appendChild(
      createBadge('Idempotent Replay (0 extra debit)', 'ok'),
    );
  }
  if (info.body?.ledger) {
    const l = info.body.ledger;
    resultStripEl.appendChild(
      createBadge(
        `Settled ${numberFmt.format(l.settledMinor)} / Released ${numberFmt.format(l.releasedMinor)} µUSD`,
        'neutral',
      ),
    );
  } else if (info.body?.error?.code) {
    const code = info.body.error.code;
    const releasedHold =
      code === 'UPSTREAM_TIMEOUT' || code === 'PROVIDERS_UNAVAILABLE';
    const label = releasedHold ? `${code} (hold auto-released)` : code;
    resultStripEl.appendChild(createBadge(label, statusKind));
  }
}

function showAlert(el, { kind = 'err', title, message, meta }) {
  el.innerHTML = '';
  el.className = `alert alert-${kind}`;

  const titleEl = document.createElement('div');
  titleEl.className = 'alert-title';
  titleEl.textContent = title;
  el.appendChild(titleEl);

  const bodyEl = document.createElement('div');
  bodyEl.className = 'alert-body';
  bodyEl.textContent = message;
  el.appendChild(bodyEl);

  if (meta) {
    const metaEl = document.createElement('div');
    metaEl.className = 'alert-meta';
    metaEl.textContent = meta;
    el.appendChild(metaEl);
  }
}

function clearAlert(el) {
  el.innerHTML = '';
  el.className = 'alert hidden';
}

function setApiKeyError(hasError) {
  apiKeyInput.classList.toggle('input-error', hasError);
  apiKeyInput.setAttribute('aria-invalid', hasError ? 'true' : 'false');
}

function describeGatewayError(httpStatus, errorObj, retryAfterHeader) {
  const code = errorObj?.code ?? `HTTP_${httpStatus}`;
  const reqId = errorObj?.requestId ? `Ref: ${errorObj.requestId}` : '';

  if (httpStatus === 401 || code === 'UNAUTHORIZED') {
    return {
      kind: 'err',
      authError: true,
      title: 'Invalid or missing API key (HTTP 401)',
      message:
        'Check your Bearer API key (click Show to inspect for typos) and verify it matches the DEMO_API_KEY configured on this server.',
      meta: [code, reqId].filter(Boolean).join(' · '),
    };
  }
  if (httpStatus === 402 || code === 'INSUFFICIENT_CREDITS') {
    return {
      kind: 'err',
      authError: false,
      title: 'Insufficient credits (HTTP 402)',
      message:
        errorObj?.message ??
        'Not enough available credits to reserve this request. Lower max tokens or top up via a signed billing webhook.',
      meta: [code, reqId].filter(Boolean).join(' · '),
    };
  }
  if (code === 'ACCOUNT_INACTIVE') {
    return {
      kind: 'err',
      authError: false,
      title: 'Subscription inactive (HTTP 403)',
      message:
        'This account was cancelled and can no longer run metered Path B completions.',
      meta: [code, reqId].filter(Boolean).join(' · '),
    };
  }
  if (httpStatus === 403 || code === 'FORBIDDEN') {
    return {
      kind: 'err',
      authError: true,
      title: 'Access denied (HTTP 403)',
      message:
        errorObj?.message ??
        'This API key is not authorized to access the requested account.',
      meta: [code, reqId].filter(Boolean).join(' · '),
    };
  }
  if (httpStatus === 400 || code === 'VALIDATION_ERROR') {
    return {
      kind: 'err',
      authError: false,
      title: 'Invalid request parameters (HTTP 400)',
      message:
        errorObj?.message ?? 'Check your prompt, model, and max tokens values.',
      meta: [code, reqId].filter(Boolean).join(' · '),
    };
  }
  if (code === 'IDEMPOTENCY_CONFLICT') {
    return {
      kind: 'warn',
      authError: false,
      title: 'Idempotency-Key conflict (HTTP 409)',
      message:
        'This Idempotency-Key was already used with a different prompt or model. Use a new key or resend the exact original payload.',
      meta: [code, reqId].filter(Boolean).join(' · '),
    };
  }
  if (code === 'IDEMPOTENCY_IN_PROGRESS') {
    return {
      kind: 'warn',
      authError: false,
      title: 'Request already in progress (HTTP 409)',
      message:
        'Another request with this Idempotency-Key is currently running. Wait a moment and retry.',
      meta: [code, reqId].filter(Boolean).join(' · '),
    };
  }
  if (httpStatus === 413 || code === 'PAYLOAD_TOO_LARGE') {
    return {
      kind: 'err',
      authError: false,
      title: 'Payload too large (HTTP 413)',
      message:
        'Request body exceeds the 64 KiB gateway cap. Shorten your prompt and try again.',
      meta: [code, reqId].filter(Boolean).join(' · '),
    };
  }
  if (httpStatus === 429 || code === 'RATE_LIMIT_EXCEEDED') {
    const waitText = retryAfterHeader ? ` Wait ${retryAfterHeader}s and retry.` : ' Wait a few seconds and retry.';
    return {
      kind: 'warn',
      authError: false,
      title: 'Rate limit exceeded (HTTP 429)',
      message: `${errorObj?.message ?? 'Too many requests.'}${waitText}`,
      meta: [code, reqId].filter(Boolean).join(' · '),
    };
  }
  if (httpStatus === 504 || code === 'UPSTREAM_TIMEOUT') {
    return {
      kind: 'err',
      authError: false,
      title: 'Upstream provider timed out (HTTP 504)',
      message:
        'No model provider responded in time. Your reserved credit hold was automatically released ($0 charged).',
      meta: ['Infrastructure error', code, reqId].filter(Boolean).join(' · '),
    };
  }
  if (httpStatus === 503 || code === 'PROVIDERS_UNAVAILABLE' || code === 'STORAGE_BUSY') {
    const msg =
      code === 'STORAGE_BUSY'
        ? 'Ledger storage is temporarily busy. Please retry shortly.'
        : 'All upstream model providers are currently unavailable. Any reserved credit hold was automatically released ($0 charged).';
    return {
      kind: 'err',
      authError: false,
      title: 'Service temporarily unavailable (HTTP 503)',
      message: msg,
      meta: ['Infrastructure error', code, reqId].filter(Boolean).join(' · '),
    };
  }
  return {
    kind: 'err',
    authError: false,
    title: `Gateway error (HTTP ${httpStatus})`,
    message: errorObj?.message ?? 'An unexpected server error occurred.',
    meta: ['Infrastructure error', code, reqId].filter(Boolean).join(' · '),
  };
}

function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

// Parses JSON when possible so non-JSON error pages don't throw.
async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: { code: 'non_json_response', message: text.slice(0, 300) } };
  }
}

function showLedgerNote(text) {
  ledgerEntriesEl.innerHTML = '';
  const note = document.createElement('div');
  note.className = 'output-meta';
  note.textContent = text;
  ledgerEntriesEl.appendChild(note);
}

async function refreshHealth() {
  try {
    const res = await fetch('/healthz');
    if (res.ok) renderBreakers((await res.json()).providers);
  } catch {
    breakerBadgesEl.replaceChildren(createBadge('Health: unreachable', 'err'));
  }
}

async function refreshUsage({ preserveAlert = false } = {}) {
  const key = apiKeyInput.value.trim();
  if (!key) {
    ledgerSummaryEl.innerHTML = '';
    setApiKeyError(false);
    if (!preserveAlert) {
      showAlert(pathBAlertEl, {
        kind: 'warn',
        title: 'API key required',
        message:
          'Enter your Bearer API key above (for example, the DEMO_API_KEY configured on this server) to load the ledger and run Path B requests.',
      });
    }
    showLedgerNote('Enter an API key to load the ledger.');
    return;
  }
  try {
    const res = await fetch(
      `/api/v1/accounts/${encodeURIComponent(clientConfig.demoAccountId)}/usage`,
      { headers: { Authorization: `Bearer ${key}` } },
    );
    if (!res.ok) {
      const errData = await readJson(res);
      const described = describeGatewayError(
        res.status,
        errData.error,
        res.headers.get('retry-after'),
      );
      ledgerSummaryEl.innerHTML = '';
      setApiKeyError(described.authError);
      if (!preserveAlert) {
        showAlert(pathBAlertEl, described);
      }
      showLedgerNote(described.title);
      return;
    }
    const data = await res.json();
    setApiKeyError(false);
    if (!preserveAlert) {
      clearAlert(pathBAlertEl);
    }
    renderMetrics(data.usage);
    renderLedgerEntries(data.recentEntries);
  } catch (err) {
    if (!preserveAlert) {
      showAlert(pathBAlertEl, {
        kind: 'err',
        title: 'Gateway unreachable',
        message:
          'Could not connect to the gateway server. Check that npm start or the Docker container is running.',
        meta: `Infrastructure error · ${errorText(err)}`,
      });
    }
    showLedgerNote('Gateway unreachable.');
  }
}

async function refreshAll(options) {
  await Promise.all([refreshHealth(), refreshUsage(options)]);
}

async function callMcp(method, params = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const key = apiKeyInput.value.trim();
  if (key) {
    headers.Authorization = `Bearer ${key}`;
  }

  const started = performance.now();
  const label = params?.name ? `${method} (${params.name})` : method;
  mcpMetaEl.textContent = `Calling ${label}...`;

  try {
    const res = await fetch('/api/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcSeq++, method, params }),
    });
    const data = await readJson(res);
    const elapsed = Math.round(performance.now() - started);
    mcpMetaEl.textContent = `${label} · HTTP ${res.status} · ${elapsed} ms`;
    mcpOutputEl.textContent = JSON.stringify(data, null, 2);

    if (!res.ok) {
      const described = describeGatewayError(
        res.status,
        data.error,
        res.headers.get('retry-after'),
      );
      showAlert(pathAAlertEl, described);
    } else if (data?.error) {
      showAlert(pathAAlertEl, {
        kind: 'err',
        title: `MCP tool error (JSON-RPC ${data.error.code})`,
        message: data.error.message ?? 'The MCP tool call failed.',
        meta: label,
      });
    } else {
      clearAlert(pathAAlertEl);
    }
    return data;
  } catch (err) {
    mcpMetaEl.textContent = `${label} · failed`;
    mcpOutputEl.textContent = `Request failed: ${errorText(err)}`;
    showAlert(pathAAlertEl, {
      kind: 'err',
      title: 'Cannot reach /api/mcp server',
      message:
        'Check that the local server or Docker container is running and reachable.',
      meta: `Infrastructure error · ${errorText(err)}`,
    });
    return null;
  }
}

// Overrides let scenarios send a one-off fault/key without changing the form.
async function sendPathBRequest(overrides = {}) {
  const key = apiKeyInput.value.trim();
  const headers = { 'Content-Type': 'application/json' };
  if (key) {
    headers.Authorization = `Bearer ${key}`;
  }
  const idem = overrides.idem ?? idemInput.value.trim();
  if (idem) {
    headers['Idempotency-Key'] = idem;
  }
  const fault = overrides.fault ?? faultSelect.value.trim();
  if (fault) {
    headers['X-Demo-Fault'] = fault;
  }

  for (const btn of pathBButtons) btn.disabled = true;
  const started = performance.now();
  gatewayMetaEl.textContent = 'Sending Path B request...';

  try {
    const res = await fetch('/api/v1/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: modelSelect.value,
        max_tokens: Number(maxTokensInput.value) || 256,
        messages: [{ role: 'user', content: promptInput.value }],
      }),
    });
    const replay = res.headers.get('idempotent-replay') === 'true';
    const data = await readJson(res);
    const elapsed = Math.round(performance.now() - started);

    const payload = {
      httpStatus: res.status,
      tensorpassPath: res.headers.get('x-tensorpass-path'),
      idempotentReplay: replay,
      body: data,
    };

    gatewayMetaEl.textContent = `HTTP ${res.status} · ${elapsed} ms${replay ? ' · REPLAY' : ''}`;
    renderResultStrip(payload);
    gatewayOutputEl.textContent = JSON.stringify(payload, null, 2);

    if (!res.ok) {
      const described = describeGatewayError(
        res.status,
        data.error,
        res.headers.get('retry-after'),
      );
      setApiKeyError(described.authError);
      showAlert(pathBAlertEl, described);
      await refreshAll({ preserveAlert: true });
    } else {
      setApiKeyError(false);
      clearAlert(pathBAlertEl);
      await refreshAll();
    }
    return payload;
  } catch (err) {
    gatewayMetaEl.textContent = 'Request failed';
    gatewayOutputEl.textContent = `Request failed: ${errorText(err)}`;
    resultStripEl.classList.add('hidden');
    showAlert(pathBAlertEl, {
      kind: 'err',
      title: 'Gateway unreachable',
      message:
        'Could not reach POST /api/v1/chat/completions. Check that the server or Docker container is running.',
      meta: `Infrastructure error · ${errorText(err)}`,
    });
    return null;
  } finally {
    for (const btn of pathBButtons) {
      btn.disabled = Boolean(clientConfig.isProduction && faultPresetBtns.has(btn));
    }
  }
}

function updateSdkState(state) {
  if (state.status === 'connected') {
    setBadge(sdkStatusEl, `SDK: connected (${state.providerName})`, 'ok');
    setBadge(activePathEl, 'Active path: Path A (BYOK)', 'ok');
  } else if (state.status === 'noWallet') {
    setBadge(sdkStatusEl, 'SDK: no AI Wallet detected', 'warn');
    setBadge(activePathEl, 'Active path: Path B (Plan Fallback)', 'warn');
  } else if (state.status === 'error') {
    setBadge(sdkStatusEl, `SDK: error (${state.message})`, 'warn');
    setBadge(activePathEl, 'Active path: Path B (Plan Fallback)', 'warn');
  } else {
    setBadge(sdkStatusEl, `SDK: ${state.status}`, 'neutral');
    setBadge(activePathEl, 'Active path: Path B ready', 'neutral');
  }
}

async function copyOutput(btn, preEl) {
  const original = btn.textContent;
  try {
    await navigator.clipboard.writeText(preEl.textContent ?? '');
    btn.textContent = 'Copied';
  } catch {
    btn.textContent = 'Unavailable';
  }
  setTimeout(() => {
    btn.textContent = original;
  }, 1200);
}

async function init() {
  const cfgRes = await fetch('/client-config.json');
  if (cfgRes.ok) {
    clientConfig = await cfgRes.json();
  }

  siteKeyEl.textContent = clientConfig.siteKey;
  if (clientConfig.demoApiKey) {
    apiKeyInput.value = clientConfig.demoApiKey;
  }
  if (clientConfig.isProduction) {
    const prodNote = 'Fault injection is disabled in NODE_ENV=production';
    faultSelect.value = '';
    faultSelect.disabled = true;
    faultSelect.title = prodNote;
    for (const btn of faultPresetBtns) {
      btn.disabled = true;
      btn.title = prodNote;
    }
    const presetBar = document.querySelector('.preset-bar');
    if (presetBar) {
      const note = document.createElement('span');
      note.className = 'output-meta';
      note.textContent = '(fault demos disabled in production)';
      presetBar.appendChild(note);
    }
  }

  // Initialize the real @tensorpass/aiconnect SDK client.
  aiConnect = new AiConnect({
    siteKey: clientConfig.siteKey,
    freeAnswers: false,
  });
  updateSdkState(aiConnect.state);
  aiConnect.subscribe((nextState) => {
    updateSdkState(nextState);
  });

  await Promise.all([callMcp('tools/list'), refreshAll()]);
}

document.getElementById('btn-connect-wallet').addEventListener('click', async (e) => {
  if (!aiConnect) return;
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    await aiConnect.connect();
  } catch (err) {
    mcpOutputEl.textContent = `Wallet connect note: ${errorText(err)}`;
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('btn-mcp-list').addEventListener('click', () => {
  void callMcp('tools/list');
});

document.getElementById('btn-mcp-usage').addEventListener('click', () => {
  void callMcp('tools/call', {
    name: 'check_plan_usage',
    arguments: {},
  });
});

document.getElementById('btn-mcp-estimate').addEventListener('click', () => {
  void callMcp('tools/call', {
    name: 'estimate_model_cost',
    arguments: {
      model: modelSelect.value,
      promptText: promptInput.value,
      maxOutputTokens: Number(maxTokensInput.value) || 256,
    },
  });
});

document.getElementById('btn-refresh-usage').addEventListener('click', () => {
  void refreshAll();
});

document.getElementById('btn-copy-mcp').addEventListener('click', (e) => {
  void copyOutput(e.currentTarget, mcpOutputEl);
});

document.getElementById('btn-copy-gateway').addEventListener('click', (e) => {
  void copyOutput(e.currentTarget, gatewayOutputEl);
});

// Quick one-click scenarios for live walkthroughs. They pass their fault and
// key as one-off overrides, so the form's own settings are left untouched.
function addPreset(id, run) {
  document.getElementById(id).addEventListener('click', () => {
    if (chatForm.reportValidity()) void run();
  });
}

addPreset('preset-healthy', () => sendPathBRequest({ fault: '', idem: '' }));
addPreset('preset-failover', () => sendPathBRequest({ fault: 'primary-error', idem: '' }));
addPreset('preset-timeout', () => sendPathBRequest({ fault: 'all-timeout', idem: '' }));

addPreset('preset-replay', async () => {
  const opts = { fault: '', idem: `demo-replay-${Date.now()}-${scenarioSeq++}` };
  const first = await sendPathBRequest(opts);
  if (!first) return;
  const second = await sendPathBRequest(opts);
  if (!second) return;
  const summary = (r) => ({
    httpStatus: r.httpStatus,
    idempotentReplay: r.idempotentReplay,
    settledMinor: r.body?.ledger?.settledMinor,
    balanceAfter: r.body?.ledger?.balanceMinor,
  });
  gatewayOutputEl.textContent = JSON.stringify(
    { scenario: 'idempotent-replay-2x', idempotencyKey: opts.idem, call1: summary(first), call2: summary(second) },
    null,
    2,
  );
});

toggleKeyBtn.addEventListener('click', () => {
  const showing = apiKeyInput.type === 'text';
  apiKeyInput.type = showing ? 'password' : 'text';
  toggleKeyBtn.textContent = showing ? 'Show' : 'Hide';
});

apiKeyInput.addEventListener('input', () => {
  setApiKeyError(false);
});

chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  void sendPathBRequest();
});

init().catch((err) => {
  mcpOutputEl.textContent = `Init error: ${errorText(err)}`;
});
