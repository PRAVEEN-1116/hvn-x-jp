(() => {
    'use strict';

    const LEVEL_RANK = { debug: 10, info: 20, warn: 30, error: 40 };
    const STATE_LABEL = {
        stopped: 'Stopped',
        starting: 'Starting',
        running: 'Running',
        recovering: 'Recovering',
        failed: 'Failed'
    };
    const STATE_CHIP = {
        stopped: 'chip chip-muted',
        starting: 'chip chip-info',
        running: 'chip chip-ok',
        recovering: 'chip chip-warn',
        failed: 'chip chip-bad'
    };
    const ACTION_LABEL = { start: 'Starting…', stop: 'Stopping…', restart: 'Restarting…' };
    const MASTER_LABELS = {
        'start-all': 'Starting all…',
        'stop-all': 'Stopping all…',
        'restart-all': 'Restarting all…',
        'leave-all-vc': 'Leaving all VC…'
    };
    const STATUS_OPTIONS = ['online', 'idle', 'dnd', 'invisible'];
    const ACTIVITY_TYPE_OPTIONS = ['playing', 'listening', 'watching', 'competing'];
    const LOG_FILTERS = ['all', 'info', 'warn', 'error'];
    const TABS = ['dashboard', 'bots', 'voice', 'soundboard', 'access', 'about'];
    const MAX_LOG_ENTRIES = 600;
    const POLL_INTERVAL_MS = 3000;
    const FALLBACK_TTS_VOICES = [
        { id: 'ta-IN-PallaviNeural', label: 'Tamil - Pallavi (Female)' },
        { id: 'ta-IN-ValluvarNeural', label: 'Tamil - Valluvar (Male)' },
        { id: 'en-IN-NeerjaNeural', label: 'English (India) - Neerja (Female)' },
        { id: 'en-IN-PrabhatNeural', label: 'English (India) - Prabhat (Male)' }
    ];
    const FALLBACK_SENSITIVITIES = ['low', 'medium', 'high'];
    const SENSITIVITY_LABELS = { low: 'Low', medium: 'Medium', high: 'High' };
    const GLOBAL_STATUS_DEFAULT = "Load the guild's voice channels, then send every online bot into one VC or pull them all out.";

    const state = {
        authenticated: false,
        license: null,
        tab: 'dashboard',
        bots: [],
        summary: null,
        status: null,
        busy: new Map(),
        addingBot: false,
        masterBusy: null,
        lastSignature: '',
        pendingRender: false,
        refreshing: false,
        refreshQueued: false,
        logs: [],
        seenLogIds: new Set(),
        logsLoaded: false,
        paused: false,
        logFilter: 'all',
        streamAbort: null,
        streamReconnectTimer: null,
        pollTimer: null,
        drafts: new Map(),
        relays: new Map(),
        ttsVoices: [],
        muteSensitivities: [],
        alertKind: null,
        global: {
            server: null,
            loading: false,
            joining: false,
            leaving: false
        },
        soundboard: {
            loaded: false,
            loading: false,
            busy: false,
            uploading: false,
            targetSignature: '',
            clips: [],
            limits: null,
            status: '',
            statusKind: '',
            results: [],
            resultsTitle: ''
        },
        admin: {
            loaded: false,
            loading: false,
            enabled: true,
            authenticated: false,
            busy: false,
            generating: false,
            licenses: [],
            counts: { total: 0, active: 0, revoked: 0 },
            lastKey: ''
        }
    };

    const $ = id => document.getElementById(id);
    const els = {
        streamBadge: $('stream-badge'),
        refreshBadge: $('refresh-badge'),
        refreshBtn: $('refresh-btn'),
        logoutBtn: $('logout-btn'),
        loginGate: $('login-gate'),
        licenseForm: $('license-form'),
        licenseInput: $('license-key-input'),
        licenseSubmit: $('license-submit'),
        loginError: $('login-error'),
        dashboardShell: $('dashboard-shell'),
        navButtons: Array.from(document.querySelectorAll('[data-tab]')),
        tabViews: Array.from(document.querySelectorAll('[data-tab-view]')),
        sidebarFleet: $('sidebar-fleet'),
        masterButtons: {
            'start-all': $('master-start-all'),
            'stop-all': $('master-stop-all'),
            'restart-all': $('master-restart-all'),
            'leave-all-vc': $('master-leave-vc')
        },
        statTotal: $('stat-total'),
        statRunning: $('stat-running'),
        statConnected: $('stat-connected'),
        statRecovering: $('stat-recovering'),
        statFailed: $('stat-failed'),
        statStopped: $('stat-stopped'),
        alert: $('alert'),
        globalGuildId: $('global-guild-id'),
        globalVcSelect: $('global-vc-select'),
        globalTargets: $('global-targets'),
        globalVcId: $('global-vc-id'),
        globalLoadServer: $('global-load-server'),
        globalJoinAll: $('global-join-all'),
        globalLeaveAll: $('global-leave-all'),
        globalStatus: $('global-status'),
        bots: $('bots'),
        emptyBots: $('empty-bots'),
        addBotPanel: $('add-bot-panel'),
        addBotAdminChip: $('add-bot-admin-chip'),
        addBotLocked: $('add-bot-locked'),
        addBotForm: $('add-bot-form'),
        addBotName: $('add-bot-name'),
        addBotToken: $('add-bot-token'),
        addBotGuildId: $('add-bot-guild-id'),
        addBotSubmit: $('add-bot-submit'),
        addBotError: $('add-bot-error'),
        voiceBots: $('voice-bots'),
        emptyVoice: $('empty-voice'),
        logStream: $('log-stream'),
        logFilterButtons: Array.from(document.querySelectorAll('[data-log-filter]')),
        logAutoscroll: $('log-autoscroll'),
        logPaused: $('log-paused'),
        logClear: $('log-clear'),
        accessLoading: $('access-loading'),
        accessDisabled: $('access-disabled'),
        accessLock: $('access-lock'),
        accessLoginForm: $('access-login-form'),
        accessPasswordInput: $('access-password-input'),
        accessLoginBtn: $('access-login-btn'),
        accessLoginError: $('access-login-error'),
        accessPanel: $('access-panel'),
        accessAdminBadge: $('access-admin-badge'),
        accessLicenseSession: $('access-license-session'),
        accessAdminSession: $('access-admin-session'),
        accessRefresh: $('access-refresh'),
        accessLogout: $('access-logout'),
        accessAlert: $('access-alert'),
        accessGenerateForm: $('access-generate-form'),
        accessLabelInput: $('access-label-input'),
        accessGenerateBtn: $('access-generate-btn'),
        accessKeyOutput: $('access-key-output'),
        accessKeyValue: $('access-key-value'),
        accessKeyCopy: $('access-key-copy'),
        accessCountTotal: $('access-count-total'),
        accessCountActive: $('access-count-active'),
        accessCountRevoked: $('access-count-revoked'),
        accessLicenseList: $('access-license-list'),
        soundboardForm: $('soundboard-form'),
        soundboardLabel: $('soundboard-label'),
        soundboardFile: $('soundboard-file'),
        soundboardUpload: $('soundboard-upload'),
        soundboardFormError: $('soundboard-form-error'),
        soundboardLimits: $('soundboard-limits'),
        soundboardTarget: $('soundboard-target'),
        soundboardVolume: $('soundboard-volume'),
        soundboardVolumeValue: $('soundboard-volume-value'),
        soundboardStop: $('soundboard-stop'),
        soundboardStatus: $('soundboard-status'),
        soundboardResults: $('soundboard-results'),
        soundboardSummary: $('soundboard-summary'),
        soundboardEmpty: $('soundboard-empty'),
        soundboardClips: $('soundboard-clips')
    };

    // --- tiny DOM helpers (textContent only: never inject untrusted markup) ----

    function el(tag, options = {}, children = []) {
        const node = document.createElement(tag);
        if (options.className) node.className = options.className;
        if (options.text !== undefined && options.text !== null) node.textContent = String(options.text);
        if (options.title) node.title = options.title;
        if (options.attrs) {
            for (const [key, value] of Object.entries(options.attrs)) {
                if (value === undefined || value === null || value === false) continue;
                node.setAttribute(key, value === true ? '' : String(value));
            }
        }
        if (options.dataset) {
            for (const [key, value] of Object.entries(options.dataset)) {
                if (value !== undefined && value !== null) node.dataset[key] = String(value);
            }
        }
        for (const child of children) {
            if (child === null || child === undefined) continue;
            node.append(child);
        }
        return node;
    }

    function makeSelect(options, current, attrs = {}) {
        const select = el('select', { attrs });
        for (const option of options) {
            const opt = el('option', { text: option.label, attrs: { value: option.value } });
            if (option.value === current) opt.selected = true;
            select.append(opt);
        }
        return select;
    }

    function formatClock(value) {
        const date = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(date.getTime())) return '--:--:--';
        return [date.getHours(), date.getMinutes(), date.getSeconds()]
            .map(part => String(part).padStart(2, '0'))
            .join(':');
    }

    function formatDateTime(value) {
        if (!value) return '—';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '—';
        return date.toLocaleString();
    }

    function capitalize(value) {
        return value ? value.charAt(0).toUpperCase() + value.slice(1) : '';
    }

    function safeStringify(value) {
        try {
            return JSON.stringify(value);
        } catch (error) {
            return '[unserializable]';
        }
    }

    // --- draft inputs (survive polling re-renders) --------------------------------

    function draftKey(botId, field) {
        return `${botId}:${field}`;
    }

    function getDraft(botId, field, fallback) {
        const key = draftKey(botId, field);
        if (state.drafts.has(key)) return state.drafts.get(key);
        return fallback === null || fallback === undefined ? '' : String(fallback);
    }

    function setDraft(botId, field, value) {
        state.drafts.set(draftKey(botId, field), value === null || value === undefined ? '' : String(value));
    }

    function clearDraft(botId, field) {
        state.drafts.delete(draftKey(botId, field));
    }

    // --- API helpers --------------------------------------------------------------

    async function api(path, options = {}) {
        const headers = { Accept: 'application/json', ...(options.headers || {}) };
        const init = {
            method: options.method || 'GET',
            headers,
            cache: 'no-store',
            credentials: 'same-origin'
        };
        if (options.rawBody !== undefined) {
            headers['Content-Type'] = options.contentType || 'application/octet-stream';
            init.body = options.rawBody;
        } else if (options.body !== undefined) {
            headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(options.body);
        }

        const response = await fetch(path, init);
        let data = null;
        try { data = await response.json(); } catch (error) { data = null; }

        if (!response.ok) {
            const error = new Error((data && data.error) || `Request failed (HTTP ${response.status})`);
            error.status = response.status;
            error.code = data && data.code;
            error.data = data;
            error.retryAfter = response.headers.get('Retry-After');
            throw error;
        }
        return data;
    }

    function showAlert(message, kind = 'action') {
        state.alertKind = kind;
        els.alert.textContent = message;
        els.alert.classList.remove('hidden');
    }

    function hideAlert() {
        state.alertKind = null;
        els.alert.textContent = '';
        els.alert.classList.add('hidden');
    }

    function showLoginError(message) {
        els.loginError.textContent = message || '';
        els.loginError.classList.toggle('hidden', !message);
    }

    function hideLoginError() {
        els.loginError.textContent = '';
        els.loginError.classList.add('hidden');
    }

    function setStreamBadge(text, chipClass) {
        els.streamBadge.textContent = text;
        els.streamBadge.className = chipClass;
    }

    function updateRefreshBadge() {
        const now = new Date();
        els.refreshBadge.textContent = `Updated ${formatClock(now)}`;
        els.refreshBadge.className = 'chip chip-ok';
    }

    // --- no-reload tabs ------------------------------------------------------------

    function normalizeTab(tab) {
        return TABS.includes(tab) ? tab : 'dashboard';
    }

    function setTab(tab) {
        const next = normalizeTab(tab);
        state.tab = next;
        for (const button of els.navButtons) {
            const active = button.dataset.tab === next;
            button.classList.toggle('is-active', active);
            if (active) button.setAttribute('aria-current', 'page');
            else button.removeAttribute('aria-current');
        }
        for (const view of els.tabViews) {
            view.classList.toggle('hidden', view.dataset.tabView !== next);
        }
        if (next === 'access' || next === 'bots') ensureAdminSession();
        if (next === 'bots') renderAdminBotPanel();
        if (next === 'soundboard') {
            renderSoundboard();
            if (!state.soundboard.loaded && !state.soundboard.loading) loadSoundboard();
        }
    }

    // --- session / login gate -----------------------------------------------------

    function stopPolling() {
        if (state.pollTimer) {
            clearInterval(state.pollTimer);
            state.pollTimer = null;
        }
    }

    function startPolling() {
        if (state.pollTimer) return;
        state.pollTimer = setInterval(() => {
            if (!document.hidden && state.authenticated) refreshBots();
        }, POLL_INTERVAL_MS);
    }

    function showLoginGate(message) {
        state.authenticated = false;
        els.dashboardShell.classList.add('hidden');
        els.loginGate.classList.remove('hidden');
        els.logoutBtn.classList.add('hidden');
        if (message) showLoginError(message);
        else hideLoginError();
        setStreamBadge('Logs: offline', 'chip chip-muted');
        try { els.licenseInput.focus(); } catch (error) { /* ignore */ }
    }

    function resetForLogout({ message = '' } = {}) {
        stopPolling();
        disconnectStream();
        stopAllRelays();
        state.authenticated = false;
        state.license = null;
        state.masterBusy = null;
        state.busy.clear();
        state.bots = [];
        state.summary = null;
        state.status = null;
        state.lastSignature = '';
        state.pendingRender = false;
        state.ttsVoices = [];
        state.muteSensitivities = [];
        state.logs = [];
        state.seenLogIds.clear();
        state.logsLoaded = false;
        state.paused = false;
        state.logFilter = 'all';
        state.drafts.clear();
        state.refreshing = false;
        state.refreshQueued = false;
        state.addingBot = false;
        state.global = { server: null, loading: false, joining: false, leaving: false };

        resetAdminState();
        setGlobalStatus(GLOBAL_STATUS_DEFAULT, '');
        resetGlobalServerOptions();

        els.logPaused.checked = false;
        els.logAutoscroll.checked = true;
        els.refreshBadge.textContent = 'Not refreshed';
        els.refreshBadge.className = 'chip chip-muted';
        hideAlert();
        setTab('dashboard');
        renderMasterBar();
        renderGlobalBar();
        updateLogFilterButtons();
        renderLogs();
        updateSummary();
        renderBots({ ignoreEditing: true });
        renderAdminBotPanel();
        renderAccessVisibility();
        renderAccessSession();
        renderAccessCounts();
        renderAccessActions();
        resetSoundboardState();
        showLoginGate(message);
    }

    function handleSessionExpired(message) {
        resetForLogout({
            message: message || 'Your license session is no longer valid. Enter an active license key to continue.'
        });
    }

    async function enterDashboard(session) {
        state.authenticated = true;
        state.license = session && session.license ? session.license : null;
        els.loginGate.classList.add('hidden');
        els.dashboardShell.classList.remove('hidden');
        els.logoutBtn.classList.remove('hidden');
        hideLoginError();
        hideAlert();
        renderMasterBar();
        renderGlobalBar();
        renderAccessSession();
        startPolling();
        await refreshBots(true);
        if (state.authenticated) await loadLogs();
    }

    // --- summary + master + sidebar fleet status -----------------------------------

    function updateSummary() {
        const summary = state.summary;
        const set = (node, value) => { node.textContent = value; };
        if (!summary) {
            [els.statTotal, els.statRunning, els.statConnected, els.statRecovering, els.statFailed, els.statStopped]
                .forEach(node => set(node, '–'));
            els.sidebarFleet.textContent = 'No bots loaded';
            return;
        }
        set(els.statTotal, summary.total ?? 0);
        set(els.statRunning, summary.running ?? 0);
        set(els.statConnected, summary.connected ?? 0);
        set(els.statRecovering, summary.recovering ?? 0);
        set(els.statFailed, summary.failed ?? 0);
        set(els.statStopped, summary.stopped ?? 0);
        els.sidebarFleet.textContent = `${summary.connected ?? 0} connected · ${summary.running ?? 0} running / ${summary.total ?? 0} bots`;
    }

    function renderMasterBar() {
        for (const [action, button] of Object.entries(els.masterButtons)) {
            if (!button) continue;
            const active = state.masterBusy === action;
            button.disabled = !state.authenticated || Boolean(state.masterBusy);
            button.textContent = active ? MASTER_LABELS[action] : button.dataset.label || button.textContent;
        }
    }

    // --- global Join All / Leave All bar -------------------------------------------

    function setGlobalStatus(message, kind = '') {
        els.globalStatus.textContent = message || '';
        els.globalStatus.className = `global-status${kind ? ` is-${kind}` : ''}`;
    }

    function resetGlobalServerOptions() {
        els.globalVcSelect.replaceChildren(el('option', {
            text: 'Load a server to list voice channels',
            attrs: { value: '' }
        }));
        els.globalGuildId.value = '';
        els.globalVcId.value = '';
    }

    function renderGlobalBar() {
        const g = state.global;
        const locked = !state.authenticated || g.loading || g.joining || g.leaving;
        const targets = Array.isArray(state.bots)
            ? state.bots.filter(bot => bot && bot.connected === true)
            : [];
        if (els.globalTargets) {
            els.globalTargets.textContent = targets.length
                ? `Online Join All / Leave All targets (${targets.length}): ${targets.map(bot => `${bot.name || bot.id} (#${bot.id})`).join(', ')}`
                : 'Online Join All / Leave All targets: no online bots yet - start a bot to include it.';
        }
        els.globalGuildId.disabled = locked;
        els.globalVcSelect.disabled = locked;
        els.globalVcId.disabled = locked;
        els.globalLoadServer.disabled = locked;
        els.globalJoinAll.disabled = locked;
        els.globalLeaveAll.disabled = locked;
        els.globalLoadServer.textContent = g.loading ? 'Loading VCs…' : 'Load VCs';
        els.globalJoinAll.textContent = g.joining ? 'Joining all…' : 'Join All Bots';
        els.globalLeaveAll.textContent = g.leaving ? 'Leaving all…' : 'Leave All VCs';
    }

    function resolveGlobalTarget() {
        const manual = els.globalVcId.value.trim();
        const selected = els.globalVcSelect.value.trim();
        const channelId = manual || selected;
        const guildInput = els.globalGuildId.value.trim();
        const serverId = state.global.server && state.global.server.id ? String(state.global.server.id) : '';
        const guildId = guildInput || serverId;
        return { channelId, guildId };
    }

    async function handleGlobalLoadServer() {
        const g = state.global;
        if (!state.authenticated || g.loading || g.joining || g.leaving) return;
        const guildId = els.globalGuildId.value.trim();
        if (!guildId) {
            setGlobalStatus('Enter a Guild ID first, or type a manual Channel ID below to join directly.', 'warn');
            return;
        }
        g.loading = true;
        renderGlobalBar();
        setGlobalStatus('Loading voice channels from an online bot…', 'info');
        try {
            const data = await api('/api/bots/load-server', { method: 'POST', body: { guildId } });
            if (!state.authenticated) return;
            const server = data && data.server && typeof data.server === 'object' ? data.server : null;
            if (!server) throw new Error('The server response did not include server details.');
            g.server = server;
            const channels = Array.isArray(server.voiceChannels) ? server.voiceChannels : [];
            const options = [el('option', {
                text: channels.length ? 'Select a voice channel' : 'No voice channels found',
                attrs: { value: '' }
            })];
            for (const channel of channels) {
                const members = Number.isFinite(channel.members) ? ` · ${channel.members} in VC` : '';
                options.push(el('option', {
                    text: `${channel.name || channel.id} (${channel.id})${members}`,
                    attrs: { value: channel.id }
                }));
            }
            els.globalVcSelect.replaceChildren(...options);
            if (server.id) els.globalGuildId.value = server.id;
            const memberText = Number.isFinite(server.memberCount)
                ? `${server.memberCount.toLocaleString()} members`
                : 'member count unavailable';
            const via = data && data.botId ? ` via ${data.botId}` : '';
            setGlobalStatus(
                `Loaded ${server.name || server.id} (${server.id})${via} — ${memberText}, ${channels.length} voice channel${channels.length === 1 ? '' : 's'}. Select a channel or type a manual Channel ID.`,
                channels.length ? 'ok' : 'warn'
            );
        } catch (error) {
            if (error && error.status === 401) {
                handleSessionExpired(error.message);
                return;
            }
            g.server = null;
            els.globalVcSelect.replaceChildren(el('option', {
                text: 'Could not load channels — use manual Channel ID',
                attrs: { value: '' }
            }));
            setGlobalStatus(`Could not load server: ${error.message || String(error)}`, 'bad');
        } finally {
            g.loading = false;
            if (state.authenticated) renderGlobalBar();
        }
    }

    async function handleGlobalJoinAll() {
        const g = state.global;
        if (!state.authenticated || g.joining || g.loading || g.leaving) return;
        const { channelId, guildId } = resolveGlobalTarget();
        if (!channelId) {
            setGlobalStatus('Select a voice channel or enter a manual Channel ID first.', 'warn');
            return;
        }
        g.joining = true;
        renderGlobalBar();
        setGlobalStatus(`Forcing every online bot into voice channel ${channelId}…`, 'info');
        try {
            const body = { channelId };
            if (guildId) body.guildId = guildId;
            const data = await api('/api/bots/join-all', { method: 'POST', body });
            if (!state.authenticated) return;
            const joined = Array.isArray(data.joined) ? data.joined : [];
            const failed = Array.isArray(data.failed) ? data.failed : [];
            if (Array.isArray(data.bots)) state.bots = data.bots;
            if (data.summary) state.summary = data.summary;
            if (data.status) state.status = data.status;
            updateSummary();
            renderBotsIfChanged(true);
            if (failed.length) {
                const detail = failed
                    .map(item => `${item.botId}: ${item.error || item.code || 'failed'}`)
                    .join('; ');
                setGlobalStatus(
                    `Joined ${joined.length} bot${joined.length === 1 ? '' : 's'}${joined.length ? ` (${joined.join(', ')})` : ''}. ${failed.length} failed — ${detail}`,
                    'warn'
                );
            } else {
                setGlobalStatus(
                    `All ${joined.length} online bot${joined.length === 1 ? '' : 's'} joined ${channelId}${joined.length ? ` (${joined.join(', ')})` : ''}. Forced Join All bypasses the 1-bot-per-VC Auto-Join distribution.`,
                    'ok'
                );
            }
        } catch (error) {
            if (error && error.status === 401) {
                handleSessionExpired(error.message);
                return;
            }
            setGlobalStatus(`Could not join all bots: ${error.message || String(error)}`, 'bad');
        } finally {
            g.joining = false;
            if (state.authenticated) {
                renderGlobalBar();
                refreshBots();
            }
        }
    }

    async function handleGlobalLeaveAll() {
        const g = state.global;
        if (!state.authenticated || g.leaving || g.loading || g.joining) return;
        g.leaving = true;
        stopAllRelays();
        renderGlobalBar();
        setGlobalStatus('Disconnecting every bot from voice…', 'info');
        try {
            const data = await api('/api/bots/leave-all', { method: 'POST' });
            if (!state.authenticated) return;
            if (Array.isArray(data.bots)) state.bots = data.bots;
            if (data.summary) state.summary = data.summary;
            if (data.status) state.status = data.status;
            updateSummary();
            renderBotsIfChanged(true);
            setGlobalStatus('Leave All sent — every bot was disconnected from its voice channel and any local mic relay was stopped.', 'ok');
        } catch (error) {
            if (error && error.status === 401) {
                handleSessionExpired(error.message);
                return;
            }
            setGlobalStatus(`Could not leave all voice channels: ${error.message || String(error)}`, 'bad');
        } finally {
            g.leaving = false;
            if (state.authenticated) {
                renderGlobalBar();
                refreshBots();
            }
        }
    }

    // --- Access Control tab (admin only) -------------------------------------------

    function resetAdminState() {
        state.admin = {
            loaded: false,
            loading: false,
            enabled: true,
            authenticated: false,
            busy: false,
            generating: false,
            licenses: [],
            counts: { total: 0, active: 0, revoked: 0 },
            lastKey: ''
        };
        els.accessPasswordInput.value = '';
        els.accessLabelInput.value = '';
        els.accessKeyOutput.classList.add('hidden');
        els.accessKeyValue.textContent = '';
        els.accessKeyCopy.textContent = 'Copy key';
        els.accessGenerateBtn.textContent = 'Generate Key';
        hideAccessLoginError();
        hideAccessAlert();
    }

    function showAccessLoginError(message) {
        els.accessLoginError.textContent = message || '';
        els.accessLoginError.classList.toggle('hidden', !message);
    }

    function hideAccessLoginError() {
        els.accessLoginError.textContent = '';
        els.accessLoginError.classList.add('hidden');
    }

    function showAccessAlert(message, kind = 'ok') {
        els.accessAlert.className = kind === 'ok' ? 'notice' : 'alert';
        els.accessAlert.textContent = message;
    }

    function hideAccessAlert() {
        els.accessAlert.className = 'alert hidden';
        els.accessAlert.textContent = '';
    }

    function describeLicenseSession() {
        if (!state.authenticated) return 'Not signed in.';
        const license = state.license;
        if (!license) return 'License session active · persistent HttpOnly cookie (renews up to 30 days).';
        const parts = [];
        if (license.id) parts.push(`Key #${license.id}`);
        if (license.label) parts.push(`label “${license.label}”`);
        if (license.maskedKey) parts.push(license.maskedKey);
        if (license.createdAt) parts.push(`created ${formatDateTime(license.createdAt)}`);
        const summary = parts.join(' · ') || 'License session active';
        return `${summary} — active persistent session, rechecked on every page load and kept up to 30 days.`;
    }

    function renderAccessVisibility() {
        const admin = state.admin;
        const checking = admin.loading && !admin.loaded;
        els.accessLoading.classList.toggle('hidden', !checking);
        els.accessDisabled.classList.toggle('hidden', checking || admin.enabled !== false);
        els.accessLock.classList.toggle('hidden', checking || admin.enabled === false || admin.authenticated);
        els.accessPanel.classList.toggle('hidden', checking || admin.enabled === false || !admin.authenticated);
        if (admin.authenticated) {
            els.accessAdminBadge.textContent = 'Admin active';
            els.accessAdminBadge.className = 'chip chip-ok';
            els.accessAdminSession.textContent = 'Signed in · persistent server-side admin session held in a secure HttpOnly cookie (up to 30 days).';
        } else {
            els.accessAdminBadge.textContent = 'Admin locked';
            els.accessAdminBadge.className = 'chip chip-warn';
            els.accessAdminSession.textContent = admin.enabled === false
                ? 'Admin panel disabled on the server.'
                : 'Not signed in — enter ADMIN_PASSWORD above to manage license keys.';
        }
        els.accessLicenseSession.textContent = describeLicenseSession();
        renderAdminBotPanel();
    }

    function showAddBotError(message) {
        els.addBotError.textContent = message || '';
        els.addBotError.classList.toggle('hidden', !message);
    }

    function hideAddBotError() {
        els.addBotError.textContent = '';
        els.addBotError.classList.add('hidden');
    }

    function renderAdminBotPanel() {
        if (!els.addBotPanel) return;
        if (!state.authenticated) {
            els.addBotPanel.classList.add('hidden');
            return;
        }
        els.addBotPanel.classList.remove('hidden');
        const admin = state.admin;
        const canAdd = admin.enabled !== false && admin.authenticated === true;
        const checking = Boolean(admin.loading && !admin.loaded);

        els.addBotForm.classList.toggle('hidden', !canAdd);
        els.addBotLocked.classList.toggle('hidden', canAdd);
        els.addBotSubmit.disabled = !canAdd || state.addingBot;
        els.addBotSubmit.textContent = state.addingBot ? 'Adding & starting…' : 'Add & Start Bot';

        if (canAdd) {
            els.addBotAdminChip.textContent = 'Admin active';
            els.addBotAdminChip.className = 'chip chip-ok';
            return;
        }
        if (admin.enabled === false) {
            els.addBotAdminChip.textContent = 'Admin disabled';
            els.addBotAdminChip.className = 'chip chip-bad';
            els.addBotLocked.textContent = 'Admin panel is disabled on the server. Set ADMIN_PASSWORD and restart to add or remove bots.';
        } else if (checking) {
            els.addBotAdminChip.textContent = 'Checking admin…';
            els.addBotAdminChip.className = 'chip chip-muted';
            els.addBotLocked.textContent = 'Checking admin session…';
        } else {
            els.addBotAdminChip.textContent = 'Admin locked';
            els.addBotAdminChip.className = 'chip chip-warn';
            els.addBotLocked.textContent = 'Admin sign-in required — open Access Control and enter ADMIN_PASSWORD to add or remove bot tokens.';
        }
    }

    function renderAccessSession() {
        renderAccessVisibility();
    }

    function renderAccessCounts() {
        const counts = state.admin.counts || {};
        els.accessCountTotal.textContent = String(counts.total ?? 0);
        els.accessCountActive.textContent = String(counts.active ?? 0);
        els.accessCountRevoked.textContent = String(counts.revoked ?? 0);
    }

    function updateAdminCounts(counts) {
        if (!counts || typeof counts !== 'object') return;
        state.admin.counts = {
            total: Number(counts.total) || 0,
            active: Number(counts.active) || 0,
            revoked: Number(counts.revoked) || 0
        };
        renderAccessCounts();
    }

    function buildAccessLicenseRow(license) {
        const admin = state.admin;
        const status = license.status === 'revoked' ? 'revoked' : 'active';
        const keyText = license.key || license.maskedKey || '-';
        const keyCell = el('td', { className: 'key-cell', text: keyText });
        const labelCell = el('td', { className: 'muted-cell', text: license.label || '—' });
        const statusCell = el('td', {}, [
            el('span', { className: 'license-status', text: status, dataset: { status } })
        ]);
        const createdCell = el('td', { className: 'muted-cell', text: formatDateTime(license.createdAt) });
        const revokedCell = el('td', {
            className: 'muted-cell',
            text: status === 'revoked' ? formatDateTime(license.revokedAt) : '—'
        });

        const makeButton = (label, className, onClick, disabled = false) => {
            const button = el('button', {
                className: `btn btn-small ${className}`,
                text: label,
                attrs: { type: 'button' }
            });
            button.disabled = Boolean(disabled);
            button.addEventListener('click', () => {
                button.blur();
                onClick(button);
            });
            return button;
        };

        const actions = el('div', { className: 'row-actions' }, [
            makeButton('Copy', 'btn-ghost', (button) => copyLicenseKey(keyText, button)),
            status === 'active'
                ? makeButton('Revoke', 'btn-stop', () => handleAccessRevoke(license), admin.busy || admin.generating)
                : null,
            makeButton('Delete', 'btn-ghost', () => handleAccessDelete(license), admin.busy || admin.generating)
        ]);
        const actionCell = el('td', {}, [actions]);
        return el('tr', {}, [keyCell, labelCell, statusCell, createdCell, revokedCell, actionCell]);
    }

    function renderAccessLicenses() {
        els.accessLicenseList.replaceChildren();
        const licenses = Array.isArray(state.admin.licenses) ? state.admin.licenses : [];
        if (!licenses.length) {
            els.accessLicenseList.append(el('tr', {}, [
                el('td', {
                    className: 'empty-row',
                    text: 'No license keys yet. Generate one above to unlock the dashboard.',
                    attrs: { colspan: '6' }
                })
            ]));
            return;
        }
        const fragment = document.createDocumentFragment();
        for (const license of licenses) fragment.append(buildAccessLicenseRow(license));
        els.accessLicenseList.append(fragment);
    }

    function renderAccessActions() {
        const admin = state.admin;
        els.accessGenerateBtn.disabled = admin.generating || admin.busy;
        els.accessGenerateBtn.textContent = admin.generating ? 'Generating…' : 'Generate Key';
        els.accessRefresh.disabled = admin.busy || admin.generating;
        els.accessLogout.disabled = false;
        renderAccessLicenses();
    }

    async function fetchAdminLicenses() {
        const data = await api('/api/admin/licenses');
        if (!state.authenticated || !state.admin.authenticated) return false;
        state.admin.licenses = Array.isArray(data.licenses) ? data.licenses : [];
        updateAdminCounts(data.counts);
        renderAccessLicenses();
        return true;
    }

    function handleAdminError(error, prefix) {
        if (!state.authenticated) return;
        if (error && error.status === 401) {
            state.admin.authenticated = false;
            renderAccessVisibility();
            showAccessLoginError('Your admin session is no longer valid. Enter the admin password again.');
            return;
        }
        if (error && error.status === 503 && error.code === 'ADMIN_DISABLED') {
            state.admin.enabled = false;
            state.admin.authenticated = false;
            renderAccessVisibility();
            return;
        }
        showAccessAlert(`${prefix}: ${error.message || String(error)}`, 'error');
    }

    async function loadAdminSession() {
        if (!state.authenticated) return;
        const admin = state.admin;
        if (admin.loading) return;
        admin.loading = true;
        hideAccessLoginError();
        renderAccessVisibility();
        try {
            const data = await api('/api/admin/session');
            if (!state.authenticated) return;
            admin.loaded = true;
            admin.enabled = !data || data.enabled !== false;
            admin.authenticated = Boolean(data && data.authenticated);
            renderAccessVisibility();
            if (admin.authenticated) {
                admin.busy = true;
                renderAccessActions();
                try {
                    await fetchAdminLicenses();
                } finally {
                    admin.busy = false;
                    renderAccessActions();
                }
            }
        } catch (error) {
            if (!state.authenticated) return;
            admin.loaded = true;
            admin.enabled = true;
            admin.authenticated = false;
            renderAccessVisibility();
            showAccessLoginError(`Could not check the admin session: ${error.message || String(error)}`);
        } finally {
            admin.loading = false;
            if (state.authenticated) renderAccessVisibility();
        }
    }

    async function ensureAdminSession() {
        if (!state.authenticated) return;
        const admin = state.admin;
        if (admin.loading) return;
        if (!admin.loaded) {
            await loadAdminSession();
            return;
        }
        if (admin.enabled !== false && admin.authenticated && !admin.busy) {
            admin.busy = true;
            renderAccessActions();
            try {
                await fetchAdminLicenses();
            } catch (error) {
                handleAdminError(error, 'Could not refresh license keys');
            } finally {
                admin.busy = false;
                if (state.authenticated) renderAccessActions();
            }
        }
    }

    async function loadAdminLicenses() {
        if (!state.authenticated || !state.admin.authenticated) return;
        const admin = state.admin;
        if (admin.busy || admin.generating) return;
        admin.busy = true;
        renderAccessActions();
        try {
            await fetchAdminLicenses();
        } catch (error) {
            handleAdminError(error, 'Could not load license keys');
        } finally {
            admin.busy = false;
            if (state.authenticated) renderAccessActions();
        }
    }

    async function handleAccessLogin(event) {
        event.preventDefault();
        const admin = state.admin;
        if (!state.authenticated || admin.loading || admin.authenticated) return;
        const password = els.accessPasswordInput.value;
        if (!password) {
            showAccessLoginError('Enter the admin password.');
            return;
        }
        els.accessLoginBtn.disabled = true;
        const previousLabel = els.accessLoginBtn.textContent;
        els.accessLoginBtn.textContent = 'Unlocking…';
        hideAccessLoginError();
        try {
            await api('/api/admin/login', { method: 'POST', body: { password } });
            if (!state.authenticated) return;
            els.accessPasswordInput.value = '';
            admin.loaded = true;
            admin.enabled = true;
            admin.authenticated = true;
            renderAccessVisibility();
            admin.busy = true;
            renderAccessActions();
            try {
                await fetchAdminLicenses();
            } catch (error) {
                handleAdminError(error, 'Could not load license keys');
            } finally {
                admin.busy = false;
                if (state.authenticated) renderAccessActions();
            }
        } catch (error) {
            if (error && error.status === 503) {
                admin.loaded = true;
                admin.enabled = false;
                admin.authenticated = false;
                renderAccessVisibility();
            } else {
                let message = error.message || String(error);
                if (error.status === 401) message = 'Invalid admin password.';
                showAccessLoginError(message);
                try {
                    els.accessPasswordInput.focus();
                    els.accessPasswordInput.select();
                } catch (selectError) { /* ignore */ }
            }
        } finally {
            els.accessLoginBtn.disabled = false;
            els.accessLoginBtn.textContent = previousLabel;
        }
    }

    async function handleAccessLogout() {
        if (!state.authenticated) return;
        const admin = state.admin;
        try {
            await api('/api/admin/logout', { method: 'POST' });
        } catch (error) {
            if (!error || error.status !== 401) {
                showAccessAlert(`Could not end the admin session: ${error && error.message ? error.message : String(error)}`, 'error');
                return;
            }
        }
        admin.authenticated = false;
        admin.busy = false;
        admin.generating = false;
        admin.licenses = [];
        admin.counts = { total: 0, active: 0, revoked: 0 };
        els.accessPasswordInput.value = '';
        hideAccessAlert();
        hideAccessLoginError();
        renderAccessVisibility();
        renderAccessCounts();
        renderAccessActions();
    }

    async function handleAccessGenerate(event) {
        event.preventDefault();
        const admin = state.admin;
        if (!state.authenticated || !admin.authenticated || admin.generating) return;
        const label = els.accessLabelInput.value.trim();
        admin.generating = true;
        renderAccessActions();
        hideAccessAlert();
        try {
            const body = label ? { label } : {};
            const data = await api('/api/admin/licenses', { method: 'POST', body });
            if (!state.authenticated || !admin.authenticated) return;
            const record = data && data.license ? data.license : null;
            if (record && record.key) {
                admin.lastKey = record.key;
                els.accessKeyValue.textContent = record.key;
                els.accessKeyCopy.textContent = 'Copy key';
                els.accessKeyOutput.classList.remove('hidden');
                els.accessLabelInput.value = '';
            }
            updateAdminCounts(data && data.counts);
            showAccessAlert('License key generated. Keys never expire; revoke or delete it to cut off access immediately.', 'ok');
            try {
                await fetchAdminLicenses();
            } catch (error) {
                handleAdminError(error, 'Could not refresh license keys');
            }
        } catch (error) {
            handleAdminError(error, 'Could not generate a license key');
        } finally {
            admin.generating = false;
            if (state.authenticated) renderAccessActions();
        }
    }

    async function handleAccessRevoke(license) {
        const admin = state.admin;
        if (!state.authenticated || !admin.authenticated || admin.busy || admin.generating) return;
        const confirmed = window.confirm(`Revoke license key ${license.maskedKey || license.key}? Anyone signed in with it is signed out immediately.`);
        if (!confirmed) return;
        admin.busy = true;
        renderAccessActions();
        hideAccessAlert();
        try {
            await api(`/api/admin/licenses/${encodeURIComponent(license.id)}/revoke`, { method: 'POST' });
            if (!state.authenticated || !admin.authenticated) return;
            showAccessAlert(`License key ${license.maskedKey || license.key} revoked. Active sessions using it are now invalid.`, 'ok');
            try {
                await fetchAdminLicenses();
            } catch (error) {
                handleAdminError(error, 'Could not refresh license keys');
            }
        } catch (error) {
            handleAdminError(error, 'Could not revoke the license key');
        } finally {
            admin.busy = false;
            if (state.authenticated) renderAccessActions();
        }
    }

    async function handleAccessDelete(license) {
        const admin = state.admin;
        if (!state.authenticated || !admin.authenticated || admin.busy || admin.generating) return;
        const confirmed = window.confirm(`Delete license key ${license.maskedKey || license.key} permanently? This cannot be undone and signs out its active sessions.`);
        if (!confirmed) return;
        admin.busy = true;
        renderAccessActions();
        hideAccessAlert();
        try {
            await api(`/api/admin/licenses/${encodeURIComponent(license.id)}`, { method: 'DELETE' });
            if (!state.authenticated || !admin.authenticated) return;
            if (admin.lastKey === license.key) {
                admin.lastKey = '';
                els.accessKeyOutput.classList.add('hidden');
                els.accessKeyValue.textContent = '';
            }
            showAccessAlert(`License key ${license.maskedKey || license.key} deleted permanently.`, 'ok');
            try {
                await fetchAdminLicenses();
            } catch (error) {
                handleAdminError(error, 'Could not refresh license keys');
            }
        } catch (error) {
            handleAdminError(error, 'Could not delete the license key');
        } finally {
            admin.busy = false;
            if (state.authenticated) renderAccessActions();
        }
    }

    async function copyToClipboard(text) {
        if (!text) return false;
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch (error) { /* ignore */ }
        return false;
    }

    async function copyLicenseKey(key, button) {
        const copied = await copyToClipboard(key);
        if (button) {
            const original = button.dataset.label || button.textContent;
            button.dataset.label = original;
            button.textContent = copied ? 'Copied' : 'Copy failed';
            setTimeout(() => {
                if (button.isConnected) button.textContent = original;
            }, 1400);
        }
        if (copied) showAccessAlert('License key copied to the clipboard.', 'ok');
        else showAccessAlert('Could not copy automatically. Select the key text and copy it manually.', 'error');
    }

    async function handleAccessCopyGenerated() {
        if (!state.admin.lastKey) return;
        const copied = await copyToClipboard(state.admin.lastKey);
        els.accessKeyCopy.textContent = copied ? 'Copied' : 'Copy failed';
        setTimeout(() => { els.accessKeyCopy.textContent = 'Copy key'; }, 1400);
        if (copied) showAccessAlert('Generated license key copied to the clipboard.', 'ok');
        else showAccessAlert('Could not copy automatically. Select the key text and copy it manually.', 'error');
    }

    // --- summary + bot cards -----------------------------------------------------

    function isEditingInputs() {
        const active = document.activeElement;
        if (!active) return false;
        if (!els.bots.contains(active) && !els.voiceBots.contains(active)) return false;
        return active.tagName === 'INPUT' || active.tagName === 'SELECT' || active.tagName === 'TEXTAREA';
    }

    function makeCardButton(label, className, onClick, disabled = false) {
        const button = el('button', {
            className: `btn btn-small ${className}`,
            text: label,
            attrs: { type: 'button' }
        });
        button.disabled = Boolean(disabled);
        button.addEventListener('click', () => {
            button.blur();
            onClick();
        });
        return button;
    }

    function getTtsVoices() {
        const list = state.ttsVoices.length ? state.ttsVoices : FALLBACK_TTS_VOICES;
        const voices = [];
        for (const item of list) {
            if (item && typeof item.id === 'string' && item.id) {
                voices.push({ value: item.id, label: item.label || item.id });
            }
        }
        if (voices.length) return voices;
        return FALLBACK_TTS_VOICES.map(voice => ({ value: voice.id, label: voice.label }));
    }

    function getSensitivityOptions() {
        const list = state.muteSensitivities.length ? state.muteSensitivities : FALLBACK_SENSITIVITIES;
        const values = list.filter(value => FALLBACK_SENSITIVITIES.includes(value));
        return (values.length ? values : FALLBACK_SENSITIVITIES).map(value => ({
            value,
            label: SENSITIVITY_LABELS[value] || capitalize(value)
        }));
    }

    function buildBotCard(bot) {
        const busyLabel = state.busy.get(bot.id) || null;
        const cardBusy = Boolean(busyLabel);
        const chip = el('span', { className: STATE_CHIP[bot.state] || 'chip', text: STATE_LABEL[bot.state] || bot.state });

        const nameBlock = el('div', { className: 'bot-title' }, [
            el('div', { className: 'bot-name', text: bot.name || bot.id }),
            el('div', { className: 'bot-id', text: `#${bot.id}` })
        ]);
        const head = el('div', { className: 'bot-head' }, [nameBlock, chip]);

        const accountText = bot.account && bot.account.username
            ? `@${bot.account.username}${bot.account.id ? ` (${bot.account.id})` : ''}`
            : 'Not connected';
        const meta = el('div', { className: 'bot-meta' }, [
            el('span', {}, ['Account: ', el('strong', { text: accountText })]),
            el('span', {}, ['Guilds: ', el('strong', { text: bot.guildCount === null || bot.guildCount === undefined ? '—' : bot.guildCount })]),
            el('span', {}, ['Auto-restarts: ', el('strong', { text: `${bot.restarts} total · ${bot.consecutiveFailures}/${bot.maxRestarts} in window` })]),
            el('span', {}, ['Ready since: ', el('strong', { text: formatDateTime(bot.readyAt) })]),
            bot.origin === 'dynamic'
                ? el('span', {}, ['Source: ', el('strong', { text: `dynamic · token ${bot.tokenMasked || '••••••••'}` })])
                : null
        ]);

        const activityLabel = bot.activity ? `${capitalize(bot.activity.type)} ${bot.activity.text}` : 'No activity';
        const presence = el('div', { className: 'presence-line' }, [
            el('span', { className: 'presence-dot', dataset: { status: bot.status }, title: bot.status }),
            el('strong', { text: bot.status }),
            document.createTextNode(' · '),
            el('span', { text: activityLabel })
        ]);

        const children = [head, meta, presence];

        if (bot.state === 'recovering' && bot.nextRestartAt) {
            children.push(el('div', { className: 'muted small', text: `Next automatic restart at ${formatDateTime(bot.nextRestartAt)}` }));
        }

        if (bot.lastError) {
            const detail = [bot.lastError.code ? `code ${bot.lastError.code}` : null, bot.lastError.source || null, bot.lastError.at ? formatDateTime(bot.lastError.at) : null]
                .filter(Boolean)
                .join(' · ');
            children.push(el('div', { className: 'error-box' }, [
                el('div', { text: bot.lastError.message || 'Unknown error' }),
                detail ? el('div', {}, [el('code', { text: detail })]) : null
            ]));
        }

        // --- lifecycle controls ---
        const makeAction = (action, label, className) => {
            const disabled = cardBusy
                || (action === 'start' && (bot.state === 'running' || bot.state === 'starting'))
                || (action === 'stop' && bot.state === 'stopped');
            const text = busyLabel && busyLabel === ACTION_LABEL[action] ? busyLabel : label;
            const button = el('button', {
                className: `btn btn-small ${className}`,
                text,
                attrs: { type: 'button', title: `${label} bot ${bot.id}` }
            });
            button.disabled = disabled;
            button.addEventListener('click', () => {
                button.blur();
                handleAction(bot.id, action);
            });
            return button;
        };

        const actionButtons = [
            makeAction('start', 'Start', 'btn-start'),
            makeAction('stop', 'Stop', 'btn-stop'),
            makeAction('restart', 'Restart', 'btn-restart')
        ];
        if (bot.origin === 'dynamic') {
            const removeBtn = el('button', {
                className: 'btn btn-small btn-remove-bot',
                text: 'Remove Bot',
                attrs: { type: 'button', title: `Remove dynamically added bot ${bot.id}` }
            });
            removeBtn.disabled = cardBusy;
            removeBtn.addEventListener('click', () => {
                removeBtn.blur();
                handleRemoveBot(bot.id, bot.name);
            });
            actionButtons.push(removeBtn);
        }
        children.push(el('div', { className: 'bot-actions' }, actionButtons));

        // --- presence form ---
        const statusSelect = makeSelect(
            STATUS_OPTIONS.map(value => ({ value, label: value })),
            STATUS_OPTIONS.includes(bot.status) ? bot.status : 'online',
            { 'aria-label': `Status for ${bot.id}`, id: `presence-status-${bot.id}` }
        );
        const typeSelect = makeSelect(
            ACTIVITY_TYPE_OPTIONS.map(value => ({ value, label: capitalize(value) })),
            bot.activity && ACTIVITY_TYPE_OPTIONS.includes(bot.activity.type) ? bot.activity.type : 'playing',
            { 'aria-label': `Activity type for ${bot.id}`, id: `presence-type-${bot.id}` }
        );
        const textInput = el('input', {
            attrs: {
                type: 'text',
                maxlength: '128',
                placeholder: 'HVN × JP (leave empty for none)',
                autocomplete: 'off',
                spellcheck: 'false',
                'aria-label': `Activity text for ${bot.id}`,
                id: `presence-text-${bot.id}`
            }
        });
        textInput.value = bot.activity ? bot.activity.text : '';

        const saveButton = el('button', { className: 'btn btn-primary btn-small', text: 'Save presence', attrs: { type: 'submit' } });
        const clearButton = el('button', { className: 'btn btn-ghost btn-small', text: 'No activity', attrs: { type: 'button' } });
        const form = el('form', { className: 'presence-form', attrs: { autocomplete: 'off' } }, [
            el('label', {}, ['Status', statusSelect]),
            el('label', {}, ['Activity type', typeSelect]),
            el('label', { className: 'span-2' }, ['Activity text', textInput]),
            el('div', { className: 'presence-hint', text: 'Leave activity text empty to show no activity.' }),
            el('div', { className: 'presence-form-foot' }, [saveButton, clearButton])
        ]);

        clearButton.addEventListener('click', () => {
            textInput.value = '';
            if (typeof form.requestSubmit === 'function') form.requestSubmit();
            else form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
        });

        form.addEventListener('submit', async (event) => {
            event.preventDefault();
            if (saveButton.disabled) return;

            const text = textInput.value.trim();
            const payload = { status: statusSelect.value };
            payload.activity = text ? { type: typeSelect.value, text } : null;

            saveButton.disabled = true;
            clearButton.disabled = true;
            const previousSaveLabel = saveButton.textContent;
            saveButton.textContent = 'Saving…';

            try {
                await api(`/api/bots/${encodeURIComponent(bot.id)}/presence`, { method: 'PATCH', body: payload });
                hideAlert();
                if (document.activeElement === saveButton || document.activeElement === clearButton || document.activeElement === textInput) {
                    document.activeElement.blur();
                }
                await refreshBots(true);
            } catch (error) {
                saveButton.disabled = false;
                clearButton.disabled = false;
                saveButton.textContent = previousSaveLabel;
                handleApiError(error, `Could not update presence for ${bot.id}`);
            }
        });

        children.push(form);

        // --- per-bot Server ID + voice channel controls ---
        const server = bot.server && typeof bot.server === 'object' ? bot.server : null;
        const voice = bot.voice && typeof bot.voice === 'object' ? bot.voice : {};
        const savedGuildId = voice.savedGuildId || null;
        const savedChannelId = voice.savedChannelId || null;

        const serverIdInput = el('input', {
            attrs: {
                type: 'text',
                inputmode: 'numeric',
                placeholder: 'Server (Guild) ID',
                autocomplete: 'off',
                spellcheck: 'false',
                'aria-label': `Server ID for ${bot.id}`,
                id: `server-id-${bot.id}`
            }
        });
        serverIdInput.value = getDraft(bot.id, 'serverId', server ? server.id : (savedGuildId || ''));
        serverIdInput.addEventListener('input', () => setDraft(bot.id, 'serverId', serverIdInput.value));
        const loadServerBtn = makeCardButton(
            'Load Server',
            'btn-primary',
            () => handleLoadServer(bot.id, serverIdInput.value),
            cardBusy
        );

        const voiceChildren = [
            el('div', { className: 'voice-panel-head' }, [
                el('span', { className: 'voice-panel-title', text: 'Server & Voice Channel' }),
                el('span', { className: 'voice-panel-sub', text: `Independent controls for ${bot.name || bot.id}` })
            ]),
            el('div', { className: 'voice-row' }, [serverIdInput, loadServerBtn])
        ];

        if (server) {
            const channels = Array.isArray(server.voiceChannels) ? server.voiceChannels : [];
            const memberText = Number.isFinite(server.memberCount)
                ? `${server.memberCount.toLocaleString()} members`
                : 'member count unavailable';
            const channelOptions = [{
                value: '',
                label: channels.length ? 'Select a voice channel' : 'No voice channels found'
            }];
            for (const channel of channels) {
                const members = Number.isFinite(channel.members) ? ` · ${channel.members} in VC` : '';
                channelOptions.push({
                    value: channel.id,
                    label: `${channel.name} (${channel.id})${members}`
                });
            }

            const currentChannel = getDraft(
                bot.id,
                'channel',
                voice.guildId === server.id ? (voice.channelId || '') : ''
            );
            const channelSelect = makeSelect(channelOptions, currentChannel, {
                id: `voice-channel-${bot.id}`,
                'aria-label': `Voice channel for ${bot.id}`
            });
            channelSelect.disabled = cardBusy || !channels.length;
            channelSelect.addEventListener('change', () => setDraft(bot.id, 'channel', channelSelect.value));

            const joinBtn = makeCardButton(
                'Join VC',
                'btn-primary',
                () => {
                    if (!channelSelect.value) {
                        showAlert(`Select a voice channel for ${bot.id} first.`, 'action');
                        return;
                    }
                    handleJoinVoice(bot.id, { guildId: server.id, channelId: channelSelect.value });
                },
                cardBusy || !channels.length
            );
            const leaveBtn = makeCardButton('Leave VC', 'btn-stop', () => handleLeaveVoice(bot.id), cardBusy);

            voiceChildren.push(el('div', { className: 'voice-server' }, [
                el('div', { className: 'voice-guild' }, [
                    el('span', {}, ['Server: ', el('strong', { text: server.name || server.id })]),
                    el('span', { className: 'voice-guild-id', text: `ID ${server.id}` })
                ]),
                el('div', {
                    className: 'voice-guild-meta',
                    text: `${memberText} · ${channels.length} voice channel${channels.length === 1 ? '' : 's'}`
                }),
                el('div', { className: 'voice-row' }, [channelSelect, joinBtn, leaveBtn])
            ]));
        } else {
            voiceChildren.push(el('p', {
                className: 'voice-hint',
                text: "Enter the Server (Guild) ID and click Load Server to list that server's voice channels for this bot only."
            }));
        }

        const isLive = Boolean(voice.guildId) && voice.status && voice.status !== 'idle';
        const statusClass = voice.status === 'connected' ? 'chip chip-ok' : (voice.status === 'connecting' ? 'chip chip-info' : 'chip chip-warn');
        const voiceStatus = el('div', { className: `voice-status${isLive ? ' is-live' : ''}` }, isLive ? [
            el('span', { className: statusClass, text: voice.status }),
            el('span', {}, [
                'In VC: ',
                el('strong', { text: `#${voice.channelName || voice.channelId}` }),
                ` · ${voice.channelId}`
            ]),
            el('span', { className: 'voice-guild-id', text: `${voice.guildName || voice.guildId} · ${voice.guildId}` })
        ] : [
            el('span', { text: 'Not connected to a voice channel.' })
        ]);
        voiceChildren.push(voiceStatus);

        const manualVcInput = el('input', {
            attrs: {
                type: 'text',
                inputmode: 'numeric',
                placeholder: 'Manual Voice Channel ID',
                autocomplete: 'off',
                spellcheck: 'false',
                'aria-label': `Manual voice channel ID for ${bot.id}`,
                id: `manual-vc-${bot.id}`
            }
        });
        manualVcInput.value = getDraft(bot.id, 'manualVc', savedChannelId || '');
        manualVcInput.addEventListener('input', () => setDraft(bot.id, 'manualVc', manualVcInput.value));

        const manualGuildId = server ? server.id : (savedGuildId || null);
        const saveVcBtn = makeCardButton(
            'Save VC',
            'btn-ghost',
            () => handleSaveVoice(bot.id, manualVcInput.value, manualGuildId),
            cardBusy
        );
        const joinManualBtn = makeCardButton(
            'Join manual VC',
            'btn-ghost',
            () => handleJoinVoice(bot.id, { guildId: manualGuildId || undefined, channelId: manualVcInput.value.trim() }),
            cardBusy
        );

        voiceChildren.push(el('div', { className: 'voice-backup' }, [
            el('div', { className: 'voice-backup-title', text: 'Manual VC ID backup' }),
            el('div', { className: 'voice-row' }, [manualVcInput, saveVcBtn, joinManualBtn]),
            savedChannelId
                ? el('div', {
                    className: 'voice-saved',
                    text: `Saved backup: VC ${savedChannelId}${savedGuildId ? ` · Server ${savedGuildId}` : ''}`
                })
                : null,
            el('p', { className: 'voice-hint', text: 'Save VC stores a per-bot backup on the server. It does not join the channel.' })
        ]));

        children.push(el('section', {
            className: 'voice-panel',
            attrs: { 'aria-label': `Server and voice controls for ${bot.id}` }
        }, voiceChildren));

        // --- Phase 3: Auto-Join distribution + Auto-Mute settings ---
        const controls = bot.voiceControls && typeof bot.voiceControls === 'object' ? bot.voiceControls : {};
        const autoJoinState = controls.autoJoin && typeof controls.autoJoin === 'object'
            ? controls.autoJoin
            : { enabled: false, guildId: null };
        const autoMuteState = controls.autoMute && typeof controls.autoMute === 'object'
            ? controls.autoMute
            : { enabled: false, sensitivity: 'medium' };

        const autoJoinToggle = el('input', {
            attrs: {
                type: 'checkbox',
                id: `auto-join-enabled-${bot.id}`,
                'aria-label': `Auto-Join voice channel for ${bot.id}`
            }
        });
        autoJoinToggle.checked = getDraft(bot.id, 'autoJoinEnabled', autoJoinState.enabled ? '1' : '0') === '1';
        autoJoinToggle.addEventListener('change', () => setDraft(bot.id, 'autoJoinEnabled', autoJoinToggle.checked ? '1' : '0'));

        const defaultAutoJoinGuild = autoJoinState.guildId || (server ? server.id : '') || savedGuildId || '';
        const autoJoinGuildInput = el('input', {
            attrs: {
                type: 'text',
                inputmode: 'numeric',
                placeholder: 'Server (Guild) ID to watch',
                autocomplete: 'off',
                spellcheck: 'false',
                'aria-label': `Auto-Join server ID for ${bot.id}`,
                id: `auto-join-guild-${bot.id}`
            }
        });
        autoJoinGuildInput.value = getDraft(bot.id, 'autoJoinGuild', defaultAutoJoinGuild);
        autoJoinGuildInput.addEventListener('input', () => setDraft(bot.id, 'autoJoinGuild', autoJoinGuildInput.value));

        const autoMuteToggle = el('input', {
            attrs: {
                type: 'checkbox',
                id: `auto-mute-enabled-${bot.id}`,
                'aria-label': `Auto-Mute loud speakers for ${bot.id}`
            }
        });
        autoMuteToggle.checked = getDraft(bot.id, 'autoMuteEnabled', autoMuteState.enabled ? '1' : '0') === '1';
        autoMuteToggle.addEventListener('change', () => setDraft(bot.id, 'autoMuteEnabled', autoMuteToggle.checked ? '1' : '0'));

        const sensitivityOptions = getSensitivityOptions();
        const savedSensitivity = sensitivityOptions.some(option => option.value === autoMuteState.sensitivity)
            ? autoMuteState.sensitivity
            : 'medium';
        const sensitivitySelect = makeSelect(
            sensitivityOptions,
            getDraft(bot.id, 'sensitivity', savedSensitivity),
            { id: `auto-mute-sensitivity-${bot.id}`, 'aria-label': `Auto-Mute sensitivity for ${bot.id}` }
        );
        sensitivitySelect.addEventListener('change', () => setDraft(bot.id, 'sensitivity', sensitivitySelect.value));

        const saveControlsBtn = makeCardButton(
            'Save Voice Controls',
            'btn-primary',
            () => {
                const guildId = autoJoinGuildInput.value.trim();
                handleSaveVoiceControls(bot.id, {
                    autoJoin: autoJoinToggle.checked,
                    autoJoinGuildId: guildId || null,
                    autoMute: autoMuteToggle.checked,
                    sensitivity: sensitivitySelect.value
                });
            },
            cardBusy
        );

        const phase3Children = [
            el('div', { className: 'voice-panel-head' }, [
                el('span', { className: 'voice-panel-title', text: 'Phase 3 · Auto-Join & Auto-Mute' }),
                el('span', { className: 'voice-panel-sub', text: `Distribution, auto-leave and loud-mic mute for ${bot.name || bot.id}` })
            ]),
            el('div', { className: 'phase3-grid' }, [
                el('div', { className: 'phase3-block' }, [
                    el('div', { className: 'phase3-block-title', text: 'Auto-Join & Auto-Leave' }),
                    el('label', { className: 'check' }, [
                        autoJoinToggle,
                        document.createTextNode('Auto-Join VC when members join')
                    ]),
                    el('div', { className: 'voice-row' }, [autoJoinGuildInput]),
                    el('p', { className: 'voice-hint', text: 'Joins an active channel in the watched server, one bot per voice channel. Skips channels already occupied by another managed bot and leaves when no unoccupied active channel or member remains.' })
                ]),
                el('div', { className: 'phase3-block' }, [
                    el('div', { className: 'phase3-block-title', text: 'Auto Loud-Mic / Bass / Echo Mute' }),
                    el('label', { className: 'check' }, [
                        autoMuteToggle,
                        document.createTextNode('Auto server-mute loud speakers')
                    ]),
                    el('div', { className: 'voice-row' }, [
                        el('span', { className: 'phase3-inline-label', text: 'Sensitivity' }),
                        sensitivitySelect
                    ]),
                    el('p', { className: 'voice-hint', text: 'Server-mutes members whose mic stays loud, bass-heavy or clipped for about 1 second. It never auto-unmutes and stays active on every occupied bot.' })
                ])
            ]),
            el('div', { className: 'voice-row phase3-actions' }, [
                saveControlsBtn,
                el('span', { className: 'voice-hint', text: 'Saves and applies live for this bot only.' })
            ])
        ];

        children.push(el('section', {
            className: 'voice-panel phase3-panel',
            attrs: { 'aria-label': `Phase 3 auto-join and auto-mute controls for ${bot.id}` }
        }, phase3Children));

        return el('article', {
            className: 'bot-card',
            dataset: { botId: bot.id, state: bot.state },
            attrs: { 'aria-label': `Bot ${bot.name || bot.id}` }
        }, children);
    }

    function buildVoiceCard(bot) {
        const busyLabel = state.busy.get(bot.id) || null;
        const cardBusy = Boolean(busyLabel);
        const chip = el('span', { className: STATE_CHIP[bot.state] || 'chip', text: STATE_LABEL[bot.state] || bot.state });
        const nameBlock = el('div', { className: 'bot-title' }, [
            el('div', { className: 'bot-name', text: bot.name || bot.id }),
            el('div', { className: 'bot-id', text: `#${bot.id}` })
        ]);
        const head = el('div', { className: 'bot-head' }, [nameBlock, chip]);

        const voice = bot.voice && typeof bot.voice === 'object' ? bot.voice : {};
        const runtime = bot.voiceRuntime && typeof bot.voiceRuntime === 'object'
            ? bot.voiceRuntime
            : { relayActive: false, ttsPlaying: false };
        const relayEntry = state.relays.get(bot.id) || null;
        const voiceConnected = voice.status === 'connected' && Boolean(voice.guildId);
        const isLive = Boolean(voice.guildId) && voice.status && voice.status !== 'idle';
        const statusClass = voice.status === 'connected' ? 'chip chip-ok' : (voice.status === 'connecting' ? 'chip chip-info' : 'chip chip-warn');

        const voiceStatus = el('div', { className: `voice-status voice-card-status${isLive ? ' is-live' : ''}` }, isLive ? [
            el('span', { className: statusClass, text: voice.status }),
            el('span', {}, [
                'In VC: ',
                el('strong', { text: `#${voice.channelName || voice.channelId}` }),
                ` · ${voice.channelId}`
            ]),
            el('span', { className: 'voice-guild-id', text: `${voice.guildName || voice.guildId} · ${voice.guildId}` })
        ] : [
            el('span', { text: 'Not connected to a voice channel yet — join one from Bot Manager to enable the relay and TTS.' })
        ]);
        if (busyLabel) voiceStatus.append(el('span', { className: 'chip chip-info', text: busyLabel }));

        // --- Live microphone relay ---
        const relayLive = relayEntry ? relayEntry.status === 'live' : Boolean(runtime.relayActive);
        const relayChipClass = relayLive ? 'chip chip-ok' : (relayEntry ? 'chip chip-warn' : 'chip chip-muted');
        const relayChipText = relayLive ? 'Live' : (relayEntry ? 'Starting…' : 'Idle');
        let relayText;
        if (relayEntry) relayText = relayEntry.detail || 'Starting the microphone relay…';
        else if (runtime.relayActive) relayText = 'A live relay is active for this bot in another dashboard session.';
        else if (!voiceConnected) relayText = 'Join a voice channel with this bot to enable the live relay.';
        else relayText = 'Ready. Start the relay to stream this browser microphone into the bot voice channel.';

        const relayBtn = makeCardButton(
            relayEntry ? 'Stop Mic Relay' : 'Start Mic Relay',
            relayEntry ? 'btn-stop' : 'btn-primary',
            () => {
                if (state.relays.has(bot.id)) {
                    stopRelay(bot.id, { notifyServer: true, message: `Mic relay stopped for ${bot.id}.` });
                } else {
                    startRelay(bot.id);
                }
            },
            relayEntry ? false : (cardBusy || !voiceConnected)
        );

        const relayBlock = el('div', { className: 'phase3-block phase3-block-wide' }, [
            el('div', { className: 'phase3-block-title', text: 'Live Voice Relay' }),
            el('div', { className: 'voice-row' }, [
                el('span', { className: relayChipClass, text: relayChipText }),
                el('span', { className: 'phase3-relay-text', text: relayText }),
                relayBtn
            ]),
            el('p', { className: 'voice-hint', text: "Streams this browser microphone live into the bot's active voice channel over a same-origin WebSocket. Allow microphone access when prompted." })
        ]);

        // --- Manual TTS ---
        const ttsVoices = getTtsVoices();
        const ttsTextInput = el('input', {
            attrs: {
                type: 'text',
                maxlength: '500',
                placeholder: 'Text for the bot to speak',
                autocomplete: 'off',
                spellcheck: 'false',
                'aria-label': `TTS text for ${bot.id}`,
                id: `tts-text-${bot.id}`
            }
        });
        ttsTextInput.value = getDraft(bot.id, 'ttsText', '');
        ttsTextInput.addEventListener('input', () => setDraft(bot.id, 'ttsText', ttsTextInput.value));

        const defaultTtsVoice = ttsVoices.some(option => option.value === 'ta-IN-PallaviNeural')
            ? 'ta-IN-PallaviNeural'
            : ttsVoices[0].value;
        const ttsVoiceSelect = makeSelect(
            ttsVoices,
            getDraft(bot.id, 'ttsVoice', defaultTtsVoice),
            { id: `tts-voice-${bot.id}`, 'aria-label': `TTS voice for ${bot.id}` }
        );
        ttsVoiceSelect.addEventListener('change', () => setDraft(bot.id, 'ttsVoice', ttsVoiceSelect.value));

        const speakBtn = el('button', {
            className: 'btn btn-small btn-primary',
            text: 'Speak',
            attrs: { type: 'submit', title: `Speak text in ${bot.id}'s active voice channel` }
        });
        speakBtn.disabled = cardBusy;
        const ttsForm = el('form', { className: 'voice-row tts-form', attrs: { autocomplete: 'off' } }, [
            ttsTextInput,
            ttsVoiceSelect,
            speakBtn
        ]);
        ttsForm.addEventListener('submit', (event) => {
            event.preventDefault();
            if (speakBtn.disabled) return;
            speakBtn.blur();
            handleSpeakTts(bot.id, ttsTextInput.value, ttsVoiceSelect.value);
        });

        const ttsBlock = el('div', { className: 'phase3-block phase3-block-wide' }, [
            el('div', { className: 'phase3-block-head' }, [
                el('div', { className: 'phase3-block-title', text: 'Manual TTS' }),
                runtime.ttsPlaying ? el('span', { className: 'chip chip-ok', text: 'TTS playing' }) : null
            ]),
            ttsForm,
            el('p', { className: 'voice-hint', text: "Synthesizes speech with Microsoft Edge neural voices and plays it into this bot's current voice channel." })
        ]);

        return el('article', {
            className: 'bot-card voice-card',
            dataset: { botId: bot.id, state: bot.state },
            attrs: { 'aria-label': `Live voice relay and TTS for ${bot.name || bot.id}` }
        }, [
            head,
            voiceStatus,
            el('div', { className: 'voice-card-sections' }, [relayBlock, ttsBlock])
        ]);
    }

    function renderBots({ ignoreEditing = false } = {}) {
        if (!ignoreEditing && isEditingInputs()) {
            state.pendingRender = true;
            return;
        }
        state.pendingRender = false;

        els.bots.replaceChildren();
        els.voiceBots.replaceChildren();
        const hasBots = state.bots.length > 0;
        els.emptyBots.classList.toggle('hidden', hasBots);
        els.emptyVoice.classList.toggle('hidden', hasBots);
        if (!hasBots) return;

        const botFragment = document.createDocumentFragment();
        const voiceFragment = document.createDocumentFragment();
        for (const bot of state.bots) {
            botFragment.append(buildBotCard(bot));
            voiceFragment.append(buildVoiceCard(bot));
        }
        els.bots.append(botFragment);
        els.voiceBots.append(voiceFragment);
    }

    function renderBotsIfChanged(force = false) {
        const signature = JSON.stringify({
            bots: state.bots,
            summary: state.summary,
            status: state.status,
            busy: [...state.busy.entries()],
            relays: [...state.relays.entries()].map(([botId, entry]) => [botId, entry.status, entry.detail || '']),
            masterBusy: state.masterBusy
        });
        if (!force && signature === state.lastSignature) return;
        state.lastSignature = signature;
        renderBots();
    }

    async function refreshBots(force = false) {
        if (!state.authenticated) return;
        if (state.refreshing) {
            state.refreshQueued = true;
            return;
        }
        state.refreshing = true;

        try {
            const data = await api('/api/bots');
            if (!state.authenticated) return;

            state.bots = Array.isArray(data.bots) ? data.bots : [];
            state.summary = data.summary || null;
            state.status = data.status || null;
            if (Array.isArray(data.ttsVoices)) state.ttsVoices = data.ttsVoices;
            if (Array.isArray(data.muteSensitivities)) state.muteSensitivities = data.muteSensitivities;

            if (state.alertKind === 'poll') hideAlert();

            updateSummary();
            updateRefreshBadge();
            renderBotsIfChanged(force);
            renderGlobalBar();
            renderSoundboardTargets();
        } catch (error) {
            if (error && error.status === 401) {
                handleSessionExpired(error.message);
            } else {
                els.refreshBadge.textContent = 'Refresh failed';
                els.refreshBadge.className = 'chip chip-warn';
                showAlert(`Could not load bots: ${error.message || String(error)}`, 'poll');
            }
        } finally {
            state.refreshing = false;
            if (state.refreshQueued) {
                state.refreshQueued = false;
                if (state.authenticated) refreshBots(true);
            }
        }
    }

    function handleApiError(error, prefix) {
        if (error && error.status === 401) {
            handleSessionExpired(error.message);
            return;
        }
        showAlert(`${prefix}: ${error.message || String(error)}`, 'action');
    }

    async function runCardTask(botId, busyText, task, errorPrefix) {
        if (!state.authenticated || state.busy.has(botId)) return;
        state.busy.set(botId, busyText);
        renderBotsIfChanged();

        try {
            await task();
            if (state.authenticated) hideAlert();
        } catch (error) {
            handleApiError(error, errorPrefix);
        } finally {
            state.busy.delete(botId);
            if (state.authenticated) await refreshBots(true);
            else renderBotsIfChanged();
        }
    }

    async function handleAction(id, action) {
        if (action !== 'start') stopRelay(id, { notifyServer: false });
        await runCardTask(
            id,
            ACTION_LABEL[action] || 'Working…',
            () => api(`/api/bots/${encodeURIComponent(id)}/${action}`, { method: 'POST' }),
            `Could not ${action} bot ${id}`
        );
    }

    async function handleMasterAction(action) {
        if (!state.authenticated || state.masterBusy) return;
        if (action !== 'start-all') stopAllRelays();
        state.masterBusy = action;
        renderMasterBar();

        try {
            await api(`/api/master/${action}`, { method: 'POST' });
            if (state.authenticated) hideAlert();
        } catch (error) {
            handleApiError(error, `Master action "${action}" failed`);
        } finally {
            state.masterBusy = null;
            renderMasterBar();
            if (state.authenticated) await refreshBots(true);
        }
    }

    async function handleLoadServer(botId, rawGuildId) {
        const guildId = String(rawGuildId || '').trim();
        if (!guildId) {
            showAlert(`Enter a Server (Guild) ID for ${botId} first.`, 'action');
            return;
        }
        await runCardTask(
            botId,
            'Loading server…',
            async () => {
                await api(`/api/bots/${encodeURIComponent(botId)}/server`, { method: 'POST', body: { guildId } });
                clearDraft(botId, 'serverId');
            },
            `Could not load server for ${botId}`
        );
    }

    async function handleJoinVoice(botId, payload) {
        const channelId = payload && payload.channelId ? String(payload.channelId).trim() : '';
        if (!channelId) {
            showAlert(`Select or enter a voice channel ID for ${botId} first.`, 'action');
            return;
        }
        const body = { channelId };
        if (payload.guildId) body.guildId = payload.guildId;

        await runCardTask(
            botId,
            'Joining VC…',
            () => api(`/api/bots/${encodeURIComponent(botId)}/voice/join`, { method: 'POST', body }),
            `Could not join VC for ${botId}`
        );
    }

    async function handleLeaveVoice(botId) {
        stopRelay(botId, { notifyServer: false });
        await runCardTask(
            botId,
            'Leaving VC…',
            () => api(`/api/bots/${encodeURIComponent(botId)}/voice/leave`, { method: 'POST' }),
            `Could not leave VC for ${botId}`
        );
    }

    async function handleSaveVoice(botId, rawChannelId, guildId) {
        const channelId = String(rawChannelId || '').trim();
        if (!channelId) {
            showAlert(`Enter a manual Voice Channel ID for ${botId} first.`, 'action');
            return;
        }
        const body = { channelId };
        if (guildId) body.guildId = guildId;

        await runCardTask(
            botId,
            'Saving VC…',
            async () => {
                await api(`/api/bots/${encodeURIComponent(botId)}/voice/settings`, { method: 'POST', body });
                clearDraft(botId, 'manualVc');
            },
            `Could not save VC for ${botId}`
        );
    }

    async function handleSaveVoiceControls(botId, payload) {
        await runCardTask(
            botId,
            'Saving voice controls…',
            async () => {
                await api(`/api/bots/${encodeURIComponent(botId)}/voice/controls`, {
                    method: 'PATCH',
                    body: payload
                });
                clearDraft(botId, 'autoJoinEnabled');
                clearDraft(botId, 'autoJoinGuild');
                clearDraft(botId, 'autoMuteEnabled');
                clearDraft(botId, 'sensitivity');
            },
            `Could not save voice controls for ${botId}`
        );
    }

    function handleDynamicBotAdminError(error, prefix) {
        if (error && error.status === 401) {
            state.admin.authenticated = false;
            renderAccessVisibility();
            return 'Admin authentication required. Unlock Access Control first.';
        }
        if (error && error.status === 503 && error.code === 'ADMIN_DISABLED') {
            state.admin.enabled = false;
            state.admin.authenticated = false;
            renderAccessVisibility();
            return 'Admin panel is disabled on the server. Set ADMIN_PASSWORD and restart.';
        }
        if (error && error.status === 404) return `Bot not found — it may already have been removed.`;
        return `${prefix}: ${error.message || String(error)}`;
    }

    async function handleAddBot(event) {
        event.preventDefault();
        if (!state.authenticated || state.addingBot) return;
        hideAddBotError();

        const admin = state.admin;
        if (!admin.enabled || !admin.authenticated) {
            showAddBotError('Admin authentication required. Unlock Access Control first.');
            return;
        }

        const name = els.addBotName.value.trim();
        const token = els.addBotToken.value.trim();
        const guildId = els.addBotGuildId.value.trim();
        if (!name) {
            showAddBotError('Enter a Bot Name.');
            try { els.addBotName.focus(); } catch (error) { /* ignore */ }
            return;
        }
        if (!token) {
            showAddBotError('Enter the Discord Bot Token.');
            try { els.addBotToken.focus(); } catch (error) { /* ignore */ }
            return;
        }

        state.addingBot = true;
        renderAdminBotPanel();
        try {
            const body = { name, token };
            if (guildId) body.guildId = guildId;
            const data = await api('/api/admin/bots', { method: 'POST', body });
            if (!state.authenticated) return;
            els.addBotForm.reset();
            hideAddBotError();
            hideAlert();
            await refreshBots(true);
            const addedName = data && data.bot ? (data.bot.name || data.bot.id) : name;
            showAlert(`Bot "${addedName}" added and started.`, 'action');
        } catch (error) {
            if (state.authenticated) showAddBotError(handleDynamicBotAdminError(error, 'Could not add bot'));
        } finally {
            state.addingBot = false;
            if (state.authenticated) renderAdminBotPanel();
        }
    }

    async function handleRemoveBot(botId, botName) {
        if (!state.authenticated || state.busy.has(botId)) return;
        if (!state.admin.enabled || !state.admin.authenticated) {
            showAlert('Admin authentication required. Unlock Access Control before removing a bot.', 'action');
            return;
        }
        const label = botName || botId;
        let confirmed = true;
        try {
            if (typeof window.confirm === 'function') {
                confirmed = window.confirm(`Remove bot "${label}"?\n\nThis stops the bot, disconnects it from voice and deletes its saved token from data/bots.json.`);
            }
        } catch (error) { confirmed = true; }
        if (!confirmed) return;

        state.busy.set(botId, 'Removing…');
        renderBotsIfChanged();
        try {
            await api(`/api/admin/bots/${encodeURIComponent(botId)}`, { method: 'DELETE' });
            stopRelay(botId, { notifyServer: true });
            for (const key of [...state.drafts.keys()]) {
                if (key.startsWith(`${botId}:`)) state.drafts.delete(key);
            }
            hideAlert();
            await refreshBots(true);
            if (state.authenticated) showAlert(`Bot "${label}" removed.`, 'action');
        } catch (error) {
            if (state.authenticated) {
                const message = handleDynamicBotAdminError(error, `Could not remove bot "${label}"`);
                showAlert(message, 'action');
            }
        } finally {
            state.busy.delete(botId);
            if (state.authenticated) await refreshBots(true);
            else renderBotsIfChanged();
        }
    }

    async function handleSpeakTts(botId, rawText, voice) {
        const text = String(rawText || '').trim();
        if (!text) {
            showAlert(`Enter text for ${botId} to speak first.`, 'action');
            return;
        }
        await runCardTask(
            botId,
            'Speaking…',
            async () => {
                await api(`/api/bots/${encodeURIComponent(botId)}/voice/tts`, {
                    method: 'POST',
                    body: { text, voice }
                });
                clearDraft(botId, 'ttsText');
            },
            `Could not play TTS for ${botId}`
        );
    }

    // --- Live microphone relay -----------------------------------------------------

    function describeRelayReason(reason) {
        switch (reason) {
            case 'replaced-by-tts': return 'Live relay stopped because TTS started playing.';
            case 'leave-voice': return 'Live relay stopped because the bot left the voice channel.';
            case 'voice-reset': return 'Live relay stopped because the bot restarted.';
            case 'voice-disconnected': return 'Live relay stopped because the bot is no longer in a voice channel.';
            case 'finished': return 'Live relay finished.';
            case 'client-stop': return 'Live relay stopped.';
            default: return 'Live relay stopped.';
        }
    }

    function releaseRelayEntry(entry, { notifyServer = false } = {}) {
        if (!entry) return;
        entry.closing = true;

        const ws = entry.ws;
        if (ws) {
            if (notifyServer && ws.readyState === 1) {
                try { ws.send(JSON.stringify({ type: 'stop' })); } catch (error) { /* ignore */ }
            }
            ws.onopen = null;
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            try { ws.close(); } catch (error) { /* ignore */ }
        }
        if (entry.processor) {
            entry.processor.onaudioprocess = null;
            try { entry.processor.disconnect(); } catch (error) { /* ignore */ }
        }
        if (entry.gain) {
            try { entry.gain.disconnect(); } catch (error) { /* ignore */ }
        }
        if (entry.source) {
            try { entry.source.disconnect(); } catch (error) { /* ignore */ }
        }
        if (entry.stream) {
            for (const track of entry.stream.getTracks()) {
                try { track.stop(); } catch (error) { /* ignore */ }
            }
        }
        if (entry.audioContext) {
            try {
                const closing = entry.audioContext.close();
                if (closing && typeof closing.catch === 'function') closing.catch(() => {});
            } catch (error) { /* ignore */ }
        }
    }

    function stopRelay(botId, { notifyServer = false, message = '', kind = 'action' } = {}) {
        const entry = state.relays.get(botId);
        if (entry) {
            state.relays.delete(botId);
            releaseRelayEntry(entry, { notifyServer });
        }
        if (message) showAlert(message, kind);
        if (state.authenticated) renderBotsIfChanged();
    }

    function stopAllRelays(options = {}) {
        for (const botId of [...state.relays.keys()]) {
            const entry = state.relays.get(botId);
            state.relays.delete(botId);
            releaseRelayEntry(entry, options);
        }
    }

    async function startRelay(botId) {
        if (!state.authenticated || state.relays.has(botId)) return;

        const mediaDevices = typeof navigator !== 'undefined' && navigator ? navigator.mediaDevices : null;
        if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
            showAlert('Microphone capture is not available in this browser context.', 'action');
            return;
        }
        const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextCtor) {
            showAlert('Web Audio is not available in this browser.', 'action');
            return;
        }

        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/ws/voice-relay?bot=${encodeURIComponent(botId)}`;
        const entry = {
            botId,
            status: 'starting',
            detail: 'Waiting for microphone permission…',
            closing: false,
            ws: null,
            stream: null,
            audioContext: null,
            source: null,
            gain: null,
            processor: null
        };
        state.relays.set(botId, entry);
        renderBotsIfChanged();

        let stream;
        try {
            stream = await mediaDevices.getUserMedia({
                audio: {
                    channelCount: 1,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true
                }
            });
        } catch (error) {
            if (state.relays.get(botId) === entry) {
                state.relays.delete(botId);
                if (state.authenticated) {
                    showAlert(`Could not access the microphone for ${botId}: ${error && error.message ? error.message : String(error)}`, 'action');
                    renderBotsIfChanged();
                }
            }
            return;
        }

        if (state.relays.get(botId) !== entry || entry.closing || !state.authenticated) {
            for (const track of stream.getTracks()) {
                try { track.stop(); } catch (error) { /* ignore */ }
            }
            return;
        }
        entry.stream = stream;
        entry.status = 'connecting';
        entry.detail = 'Connecting to the voice relay…';
        renderBotsIfChanged();

        let ws;
        try {
            ws = new WebSocket(wsUrl);
        } catch (error) {
            stopRelay(botId, {
                message: `Could not open the live relay for ${botId}: ${error && error.message ? error.message : String(error)}`
            });
            return;
        }
        ws.binaryType = 'arraybuffer';
        entry.ws = ws;

        const finishWithMessage = (message) => {
            if (state.relays.get(botId) !== entry) return;
            stopRelay(botId, { message, kind: 'action' });
        };

        ws.onopen = () => {
            if (entry.closing || state.relays.get(botId) !== entry) return;
            try {
                const audioContext = new AudioContextCtor({ sampleRate: 48000 });
                const source = audioContext.createMediaStreamSource(stream);
                const processor = typeof audioContext.createScriptProcessor === 'function'
                    ? audioContext.createScriptProcessor(2048, 1, 1)
                    : audioContext.createJavaScriptNode(2048, 1, 1);
                const gain = audioContext.createGain();
                gain.gain.value = 0;
                processor.onaudioprocess = (event) => {
                    if (entry.closing || state.relays.get(botId) !== entry) return;
                    const socket = entry.ws;
                    if (!socket || socket.readyState !== 1) return;
                    const input = event.inputBuffer;
                    const frames = input.length;
                    const channelCount = Math.max(1, input.numberOfChannels || 1);
                    const pcm = new Int16Array(frames);
                    for (let i = 0; i < frames; i += 1) {
                        let mixed = 0;
                        for (let ch = 0; ch < channelCount; ch += 1) {
                            mixed += input.getChannelData(ch)[i] || 0;
                        }
                        mixed /= channelCount;
                        if (!Number.isFinite(mixed)) mixed = 0;
                        const clamped = mixed < -1 ? -1 : (mixed > 1 ? 1 : mixed);
                        pcm[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
                    }
                    try { socket.send(pcm.buffer); } catch (error) { /* ignore */ }
                };
                source.connect(processor);
                processor.connect(gain);
                gain.connect(audioContext.destination);
                if (audioContext.state === 'suspended' && typeof audioContext.resume === 'function') {
                    const resumed = audioContext.resume();
                    if (resumed && typeof resumed.catch === 'function') resumed.catch(() => {});
                }
                entry.audioContext = audioContext;
                entry.source = source;
                entry.processor = processor;
                entry.gain = gain;
            } catch (error) {
                finishWithMessage(`Could not start microphone capture for ${botId}: ${error && error.message ? error.message : String(error)}`);
                return;
            }
            entry.detail = 'Waiting for the relay to become ready…';
            renderBotsIfChanged();
        };

        ws.onmessage = (event) => {
            if (entry.closing || state.relays.get(botId) !== entry) return;
            if (typeof event.data !== 'string') return;
            let message = null;
            try { message = JSON.parse(event.data); } catch (error) { return; }
            if (!message || typeof message !== 'object') return;
            if (message.type === 'ready') {
                entry.status = 'live';
                const channelName = message.voice && message.voice.channelName ? `#${message.voice.channelName}` : 'the active voice channel';
                entry.detail = `Streaming microphone into ${channelName}.`;
                renderBotsIfChanged();
                return;
            }
            if (message.type === 'error') {
                finishWithMessage(`Live relay error for ${botId}: ${message.message || message.code || 'unknown error'}`);
                return;
            }
            if (message.type === 'stopped') {
                finishWithMessage(describeRelayReason(message.reason));
            }
        };

        ws.onerror = () => {
            if (entry.closing || state.relays.get(botId) !== entry) return;
            finishWithMessage(`Live relay connection failed for ${botId}. Check that the bot is still connected to a voice channel.`);
        };

        ws.onclose = (event) => {
            if (entry.closing || state.relays.get(botId) !== entry) return;
            const detail = event && event.reason ? ` (${event.reason})` : '';
            finishWithMessage(`Live relay closed for ${botId}${detail}.`);
        };
    }

    // --- live logs ---------------------------------------------------------------

    function updateLogFilterButtons() {
        for (const button of els.logFilterButtons) {
            const active = button.dataset.logFilter === state.logFilter;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', active ? 'true' : 'false');
        }
    }

    function renderLogs() {
        const filter = LOG_FILTERS.includes(state.logFilter) ? state.logFilter : 'all';
        const filtered = filter === 'all'
            ? state.logs
            : state.logs.filter(entry => (LEVEL_RANK[entry.level] || 0) >= LEVEL_RANK[filter] && entry.level === filter);

        const fragment = document.createDocumentFragment();
        if (!filtered.length) {
            const label = filter === 'all' ? '' : `${filter} `;
            fragment.append(el('div', { className: 'log-empty', text: `No ${label}log entries to display.` }));
        } else {
            for (const entry of filtered) {
                const scope = entry.scope ? el('span', { className: 'log-scope', text: `[${entry.scope}] ` }) : null;
                const meta = entry.meta && Object.keys(entry.meta).length
                    ? el('span', { className: 'log-meta', text: ` ${safeStringify(entry.meta)}` })
                    : null;
                const body = el('div', { className: 'log-body' }, [scope, document.createTextNode(entry.message || ''), meta]);
                fragment.append(el('div', { className: 'log-line' }, [
                    el('span', { className: 'log-time', text: formatClock(entry.timestamp) }),
                    el('span', { className: 'log-level', text: entry.level, dataset: { level: entry.level } }),
                    body
                ]));
            }
        }

        els.logStream.replaceChildren(fragment);
        if (els.logAutoscroll.checked) els.logStream.scrollTop = els.logStream.scrollHeight;
    }

    function addLogEntries(entries) {
        let changed = false;
        for (const entry of entries) {
            if (!entry || typeof entry.id !== 'number' || state.seenLogIds.has(entry.id)) continue;
            state.seenLogIds.add(entry.id);
            state.logs.push(entry);
            changed = true;
        }

        if (state.logs.length > MAX_LOG_ENTRIES) {
            state.logs.splice(0, state.logs.length - MAX_LOG_ENTRIES);
        }

        if (changed && !state.paused) renderLogs();
    }

    function handleSseFrame(frame) {
        let eventName = 'message';
        const dataLines = [];

        for (const rawLine of frame.split('\n')) {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }

        if (!dataLines.length) return;

        if (eventName === 'log') {
            try {
                addLogEntries([JSON.parse(dataLines.join('\n'))]);
            } catch (error) { /* ignore malformed frame */ }
        }
    }

    function disconnectStream() {
        if (state.streamReconnectTimer) {
            clearTimeout(state.streamReconnectTimer);
            state.streamReconnectTimer = null;
        }
        if (state.streamAbort) {
            try { state.streamAbort.abort(); } catch (error) { /* ignore */ }
            state.streamAbort = null;
        }
    }

    function scheduleStreamReconnect() {
        if (!state.authenticated) return;
        if (state.streamReconnectTimer) clearTimeout(state.streamReconnectTimer);
        state.streamReconnectTimer = setTimeout(() => {
            state.streamReconnectTimer = null;
            if (state.authenticated) connectStream();
        }, 1500);
    }

    async function connectStream() {
        disconnectStream();
        if (!state.authenticated) return;

        const controller = new AbortController();
        state.streamAbort = controller;
        setStreamBadge('Logs: connecting…', 'chip chip-muted');

        try {
            const response = await fetch('/api/events?replay=50', {
                headers: { Accept: 'text/event-stream' },
                cache: 'no-store',
                credentials: 'same-origin',
                signal: controller.signal
            });

            if (!response.ok) {
                let data = null;
                try { data = await response.json(); } catch (error) { data = null; }

                if (response.status === 401) {
                    handleSessionExpired(data && data.error ? data.error : 'License session expired.');
                    return;
                }
                throw new Error((data && data.error) || `HTTP ${response.status}`);
            }

            if (!response.body) throw new Error('Streaming is not supported by this browser.');

            setStreamBadge('Logs: live', 'chip chip-ok');
            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';

            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });

                let boundary;
                while ((boundary = buffer.indexOf('\n\n')) !== -1) {
                    const frame = buffer.slice(0, boundary);
                    buffer = buffer.slice(boundary + 2);
                    handleSseFrame(frame);
                }
            }

            if (!controller.signal.aborted && state.authenticated) {
                state.streamAbort = null;
                setStreamBadge('Logs: reconnecting…', 'chip chip-warn');
                scheduleStreamReconnect();
            }
        } catch (error) {
            if (controller.signal.aborted || (error && error.name === 'AbortError')) return;
            state.streamAbort = null;
            if (!state.authenticated) return;
            setStreamBadge('Logs: reconnecting…', 'chip chip-warn');
            scheduleStreamReconnect();
        }
    }

    async function loadLogs() {
        if (!state.authenticated) return;

        try {
            const data = await api('/api/logs?limit=200');
            if (!state.authenticated) return;
            addLogEntries(Array.isArray(data.logs) ? data.logs : []);
            state.logsLoaded = true;
            renderLogs();
            connectStream();
        } catch (error) {
            if (error && error.status === 401) {
                handleSessionExpired(error.message);
                return;
            }
            setStreamBadge('Logs: offline', 'chip chip-warn');
            showAlert(`Could not load logs: ${error.message || String(error)}`, 'poll');
        }
    }

    // --- soundboard --------------------------------------------------------------

    function formatBytes(value) {
        const bytes = Number(value);
        if (!Number.isFinite(bytes) || bytes < 0) return '--';
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    function setSoundboardFormError(message) {
        els.soundboardFormError.textContent = message || '';
        els.soundboardFormError.classList.toggle('hidden', !message);
    }

    function setSoundboardStatus(message, kind = '') {
        state.soundboard.status = message || '';
        state.soundboard.statusKind = kind || '';
        els.soundboardStatus.textContent = message || '';
        els.soundboardStatus.className = `soundboard-status${kind ? ` is-${kind}` : ''}${message ? '' : ' hidden'}`;
    }

    function renderSoundboardLimits() {
        const limits = state.soundboard.limits;
        if (limits && Number.isFinite(Number(limits.maxBytes))) {
            const formats = Array.isArray(limits.extensions) && limits.extensions.length
                ? limits.extensions.map(ext => String(ext).replace(/^\./, '').toUpperCase()).join(', ')
                : 'MP3, WAV, OGG';
            els.soundboardLimits.textContent = `Accepted formats: ${formats}. Maximum size ${formatBytes(limits.maxBytes)} per clip.`;
        } else {
            els.soundboardLimits.textContent = 'Accepted formats: MP3, WAV and OGG.';
        }
    }

    function renderSoundboardControls() {
        const sb = state.soundboard;
        const locked = !state.authenticated || sb.busy || sb.uploading;
        els.soundboardUpload.disabled = !state.authenticated || sb.uploading;
        els.soundboardUpload.textContent = sb.uploading ? 'Uploading…' : 'Upload Clip';
        els.soundboardLabel.disabled = !state.authenticated || sb.uploading;
        els.soundboardFile.disabled = !state.authenticated || sb.uploading;
        els.soundboardTarget.disabled = locked;
        els.soundboardStop.disabled = locked;
        els.soundboardVolume.disabled = !state.authenticated;
        els.soundboardVolumeValue.textContent = `${els.soundboardVolume.value || '100'}%`;
    }

    function renderSoundboardTargets() {
        const bots = Array.isArray(state.bots) ? state.bots : [];
        const signature = bots.map(bot => {
            const voice = bot && bot.voice ? `${bot.voice.status || ''}:${bot.voice.channelId || ''}` : '';
            const sb = bot && bot.soundboard && bot.soundboard.playing
                ? `sb:${bot.soundboard.clipLabel || bot.soundboard.clipId || ''}`
                : '';
            return `${bot ? bot.id : ''}:${bot ? bot.name : ''}:${voice}:${sb}`;
        }).join('|');
        if (signature === state.soundboard.targetSignature) return;
        state.soundboard.targetSignature = signature;

        const previous = els.soundboardTarget.value || 'all';
        els.soundboardTarget.replaceChildren();
        els.soundboardTarget.append(el('option', {
            text: 'All Connected Bots',
            attrs: { value: 'all' }
        }));
        for (const bot of bots) {
            if (!bot || !bot.id) continue;
            const connected = Boolean(bot.voice && bot.voice.status === 'connected');
            const playing = bot.soundboard && bot.soundboard.playing
                ? ` · playing ${bot.soundboard.clipLabel || 'clip'}`
                : '';
            const status = connected ? 'in voice' : 'not in voice';
            els.soundboardTarget.append(el('option', {
                text: `${bot.name || bot.id} (#${bot.id}) — ${status}${playing}`,
                attrs: { value: String(bot.id) }
            }));
        }
        const available = Array.from(els.soundboardTarget.options).some(option => option.value === previous);
        els.soundboardTarget.value = available ? previous : 'all';
    }

    function renderSoundboardClips() {
        const sb = state.soundboard;
        els.soundboardClips.replaceChildren();
        els.soundboardEmpty.classList.toggle('hidden', sb.clips.length > 0 || sb.loading);
        if (sb.clips.length === 0) {
            els.soundboardEmpty.textContent = sb.loading
                ? 'Loading clips…'
                : 'No clips uploaded yet. Add an MP3, WAV or OGG file above.';
        }
        els.soundboardSummary.textContent = sb.loading
            ? 'Loading clips…'
            : `${sb.clips.length} clip${sb.clips.length === 1 ? '' : 's'} stored on the server · shared by every dashboard session.`;

        const locked = !state.authenticated || sb.busy || sb.uploading;
        const fragment = document.createDocumentFragment();
        for (const clip of sb.clips) {
            if (!clip || !clip.id) continue;
            const playBtn = el('button', {
                className: 'btn btn-primary btn-small soundboard-play',
                text: 'Play',
                attrs: { type: 'button', 'aria-label': `Play ${clip.label}` }
            });
            playBtn.disabled = locked;
            playBtn.addEventListener('click', () => {
                playBtn.blur();
                handleSoundboardPlay(clip);
            });
            const deleteBtn = el('button', {
                className: 'btn btn-stop btn-small soundboard-delete',
                text: 'Delete',
                attrs: { type: 'button', 'aria-label': `Delete ${clip.label}` }
            });
            deleteBtn.disabled = locked;
            deleteBtn.addEventListener('click', () => {
                deleteBtn.blur();
                handleSoundboardDelete(clip);
            });

            fragment.append(el('li', { className: 'soundboard-clip' }, [
                el('div', { className: 'soundboard-clip-info' }, [
                    el('strong', { className: 'soundboard-clip-label', text: clip.label || 'Untitled clip' }),
                    el('span', {
                        className: 'soundboard-clip-meta',
                        text: `${clip.filename || ''} · ${formatDateTime(clip.createdAt)}`
                    })
                ]),
                el('div', { className: 'soundboard-clip-actions' }, [playBtn, deleteBtn])
            ]));
        }
        els.soundboardClips.append(fragment);
    }

    function renderSoundboardResults() {
        const sb = state.soundboard;
        els.soundboardResults.replaceChildren();
        if (!sb.results.length) {
            els.soundboardResults.classList.add('hidden');
            return;
        }
        els.soundboardResults.classList.remove('hidden');
        const chipClass = {
            playing: 'chip chip-ok',
            'skipped-not-connected': 'chip chip-warn',
            stopped: 'chip chip-info',
            idle: 'chip chip-muted',
            error: 'chip chip-bad'
        };
        const statusText = {
            playing: 'playing',
            'skipped-not-connected': 'skipped-not-connected',
            stopped: 'stopped',
            idle: 'idle',
            error: 'error'
        };
        for (const item of sb.results) {
            if (!item || typeof item !== 'object') continue;
            const status = String(item.status || 'error');
            const children = [
                el('span', {
                    className: 'soundboard-result-bot',
                    text: `${item.name || '(unknown bot)'} (#${item.botId || '?'})`
                }),
                el('span', {
                    className: chipClass[status] || 'chip chip-muted',
                    text: statusText[status] || status
                })
            ];
            if (item.error) {
                children.push(el('span', { className: 'soundboard-result-error', text: item.error }));
            }
            els.soundboardResults.append(el('li', { className: 'soundboard-result' }, children));
        }
    }

    function renderSoundboard() {
        if (!els.soundboardClips) return;
        renderSoundboardLimits();
        renderSoundboardControls();
        renderSoundboardTargets();
        renderSoundboardClips();
        renderSoundboardResults();
        if (state.soundboard.status) {
            setSoundboardStatus(state.soundboard.status, state.soundboard.statusKind);
        } else {
            setSoundboardStatus('');
        }
    }

    function resetSoundboardState() {
        state.soundboard = {
            loaded: false,
            loading: false,
            busy: false,
            uploading: false,
            targetSignature: '',
            clips: [],
            limits: null,
            status: '',
            statusKind: '',
            results: [],
            resultsTitle: ''
        };
        setSoundboardFormError('');
        try { els.soundboardForm.reset(); } catch (error) { /* ignore */ }
        els.soundboardVolume.value = '100';
        els.soundboardTarget.replaceChildren(el('option', {
            text: 'All Connected Bots',
            attrs: { value: 'all' }
        }));
        renderSoundboard();
    }

    async function loadSoundboard() {
        if (!state.authenticated) return;
        const sb = state.soundboard;
        if (sb.loading) return;
        sb.loading = true;
        renderSoundboardClips();
        try {
            const data = await api('/api/soundboard/clips');
            if (!state.authenticated) return;
            sb.clips = Array.isArray(data.clips) ? data.clips : [];
            sb.limits = data.limits && typeof data.limits === 'object' ? data.limits : null;
            sb.loaded = true;
            renderSoundboardLimits();
        } catch (error) {
            if (error && error.status === 401) {
                handleSessionExpired(error.message);
                return;
            }
            setSoundboardStatus(`Could not load clips: ${error.message || String(error)}`, 'bad');
        } finally {
            sb.loading = false;
            if (state.authenticated) {
                renderSoundboardControls();
                renderSoundboardClips();
            }
        }
    }

    async function handleSoundboardUpload(event) {
        event.preventDefault();
        if (!state.authenticated || state.soundboard.uploading) return;
        const sb = state.soundboard;
        const label = els.soundboardLabel.value.trim();
        const file = els.soundboardFile.files && els.soundboardFile.files[0];
        setSoundboardFormError('');

        if (!label) {
            setSoundboardFormError('Enter a clip label.');
            return;
        }
        if (!file) {
            setSoundboardFormError('Choose an MP3, WAV or OGG file to upload.');
            return;
        }
        const name = file.name || '';
        const lower = name.toLowerCase();
        const extension = lower.slice(lower.lastIndexOf('.'));
        if (!['.mp3', '.wav', '.ogg'].includes(extension)) {
            setSoundboardFormError('Unsupported file type. Choose an MP3, WAV or OGG file.');
            return;
        }
        if (!file.size) {
            setSoundboardFormError('The selected file is empty.');
            return;
        }
        if (sb.limits && Number.isFinite(Number(sb.limits.maxBytes)) && file.size > Number(sb.limits.maxBytes)) {
            setSoundboardFormError(`File is too large. Maximum size is ${formatBytes(sb.limits.maxBytes)}.`);
            return;
        }
        // Derive the declared content type from the validated extension so
        // browser-specific MIME quirks (or an empty file.type) never block a
        // legitimate MP3/WAV/OGG upload.
        const contentType = extension === '.mp3' ? 'audio/mpeg' : (extension === '.wav' ? 'audio/wav' : 'audio/ogg');

        sb.uploading = true;
        renderSoundboardControls();
        renderSoundboardClips();
        setSoundboardStatus(`Uploading "${label}"…`, 'info');
        try {
            const query = `label=${encodeURIComponent(label)}&filename=${encodeURIComponent(name)}`;
            const data = await api(`/api/soundboard/clips?${query}`, {
                method: 'POST',
                rawBody: file,
                contentType
            });
            if (!state.authenticated) return;
            if (data && data.clip) {
                sb.clips = [data.clip, ...sb.clips.filter(item => item.id !== data.clip.id)];
            }
            els.soundboardForm.reset();
            setSoundboardStatus(`Uploaded "${data && data.clip ? data.clip.label : label}".`, 'ok');
        } catch (error) {
            if (error && error.status === 401) {
                handleSessionExpired(error.message);
                return;
            }
            const message = error.message || String(error);
            setSoundboardFormError(message);
            setSoundboardStatus(`Upload failed: ${message}`, 'bad');
        } finally {
            sb.uploading = false;
            renderSoundboardControls();
            renderSoundboardClips();
        }
    }

    async function handleSoundboardPlay(clip) {
        if (!state.authenticated || state.soundboard.busy) return;
        const sb = state.soundboard;
        const target = els.soundboardTarget.value || 'all';
        const volume = Number(els.soundboardVolume.value);
        sb.busy = true;
        renderSoundboardControls();
        renderSoundboardClips();
        sb.results = [];
        renderSoundboardResults();
        setSoundboardStatus(
            `Sending "${clip.label}" to ${target === 'all' ? 'all connected bots' : `bot #${target}`}…`,
            'info'
        );
        try {
            const data = await api('/api/soundboard/play', {
                method: 'POST',
                body: { clipId: clip.id, target, volume }
            });
            if (!state.authenticated) return;
            sb.results = Array.isArray(data.results) ? data.results : [];
            renderSoundboardResults();
            const played = Number(data.played) || 0;
            const skipped = Number(data.skipped) || 0;
            const failed = Number(data.failed) || 0;
            const parts = [`Playing "${clip.label}" on ${played} bot${played === 1 ? '' : 's'}.`];
            if (skipped > 0) parts.push(`${skipped} skipped (not connected to a voice channel).`);
            if (failed > 0) parts.push(`${failed} failed.`);
            setSoundboardStatus(parts.join(' '), failed > 0 ? 'warn' : 'ok');
            await refreshBots();
        } catch (error) {
            if (error && error.status === 401) {
                handleSessionExpired(error.message);
                return;
            }
            const data = error && error.data ? error.data : null;
            if (data && Array.isArray(data.results)) {
                sb.results = data.results;
                renderSoundboardResults();
            }
            setSoundboardStatus(error.message || String(error), 'bad');
        } finally {
            sb.busy = false;
            renderSoundboardControls();
            renderSoundboardClips();
        }
    }

    async function handleSoundboardStop() {
        if (!state.authenticated || state.soundboard.busy) return;
        const sb = state.soundboard;
        sb.busy = true;
        renderSoundboardControls();
        renderSoundboardClips();
        setSoundboardStatus('Stopping soundboard playback on all bots…', 'info');
        try {
            const data = await api('/api/soundboard/stop', {
                method: 'POST',
                body: { target: 'all' }
            });
            if (!state.authenticated) return;
            sb.results = Array.isArray(data.results) ? data.results : [];
            renderSoundboardResults();
            const count = Array.isArray(data.stopped) ? data.stopped.length : 0;
            setSoundboardStatus(
                count > 0
                    ? `Stopped playback on ${count} bot${count === 1 ? '' : 's'}. Bots stay in their voice channels.`
                    : 'No active soundboard playback was running.',
                count > 0 ? 'ok' : 'info'
            );
            await refreshBots();
        } catch (error) {
            if (error && error.status === 401) {
                handleSessionExpired(error.message);
                return;
            }
            setSoundboardStatus(error.message || String(error), 'bad');
        } finally {
            sb.busy = false;
            renderSoundboardControls();
            renderSoundboardClips();
        }
    }

    async function handleSoundboardDelete(clip) {
        if (!state.authenticated || state.soundboard.busy) return;
        const sb = state.soundboard;
        sb.busy = true;
        renderSoundboardControls();
        renderSoundboardClips();
        try {
            await api(`/api/soundboard/clips/${encodeURIComponent(clip.id)}`, { method: 'DELETE' });
            if (!state.authenticated) return;
            sb.clips = sb.clips.filter(item => item.id !== clip.id);
            setSoundboardStatus(`Deleted "${clip.label}".`, 'ok');
        } catch (error) {
            if (error && error.status === 401) {
                handleSessionExpired(error.message);
                return;
            }
            setSoundboardStatus(`Could not delete "${clip.label}": ${error.message || String(error)}`, 'bad');
        } finally {
            sb.busy = false;
            renderSoundboardControls();
            renderSoundboardClips();
        }
    }

    // --- events ------------------------------------------------------------------

    function bindEvents() {
        for (const button of els.navButtons) {
            button.addEventListener('click', () => {
                button.blur();
                setTab(button.dataset.tab || 'dashboard');
            });
        }

        els.licenseForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            const key = els.licenseInput.value.trim();
            if (!key) return;

            els.licenseSubmit.disabled = true;
            const previousLabel = els.licenseSubmit.textContent;
            els.licenseSubmit.textContent = 'Unlocking…';
            hideLoginError();

            try {
                await api('/api/auth/license', { method: 'POST', body: { key } });
                els.licenseInput.value = '';
                let me = null;
                try { me = await api('/api/auth/me'); } catch (metaError) { me = null; }
                await enterDashboard(me && me.license ? me : { license: null });
            } catch (error) {
                let message = error.message || String(error);
                if (error.status === 401) message = 'Invalid or revoked license key. Check the key and try again.';
                showLoginError(message);
                try { els.licenseInput.focus(); els.licenseInput.select(); } catch (selectError) { /* ignore */ }
            } finally {
                els.licenseSubmit.disabled = false;
                els.licenseSubmit.textContent = previousLabel;
            }
        });

        els.logoutBtn.addEventListener('click', async () => {
            els.logoutBtn.blur();
            try { await api('/api/auth/logout', { method: 'POST' }); } catch (error) { /* ignore */ }
            resetForLogout();
        });

        for (const [action, button] of Object.entries(els.masterButtons)) {
            if (!button) continue;
            button.dataset.label = button.textContent;
            button.addEventListener('click', () => {
                button.blur();
                handleMasterAction(action);
            });
        }

        els.refreshBtn.addEventListener('click', async () => {
            els.refreshBtn.blur();
            if (!state.authenticated) return;
            await refreshBots(true);
            if (!state.authenticated) return;
            if (!state.logsLoaded) await loadLogs();
            else connectStream();
            if (state.tab === 'access' && state.admin.authenticated) loadAdminLicenses();
        });

        // Global Join All / Leave All bar
        els.globalLoadServer.addEventListener('click', () => {
            els.globalLoadServer.blur();
            handleGlobalLoadServer();
        });
        els.globalJoinAll.addEventListener('click', () => {
            els.globalJoinAll.blur();
            handleGlobalJoinAll();
        });
        els.globalLeaveAll.addEventListener('click', () => {
            els.globalLeaveAll.blur();
            handleGlobalLeaveAll();
        });
        els.globalVcSelect.addEventListener('change', () => {
            if (els.globalVcSelect.value) els.globalVcId.value = '';
        });
        els.globalVcId.addEventListener('input', () => {
            if (els.globalVcId.value.trim()) els.globalVcSelect.value = '';
        });

        // Soundboard tab
        els.soundboardForm.addEventListener('submit', handleSoundboardUpload);
        els.soundboardVolume.addEventListener('input', renderSoundboardControls);
        els.soundboardStop.addEventListener('click', () => {
            els.soundboardStop.blur();
            handleSoundboardStop();
        });

        // Access Control tab
        els.accessLoginForm.addEventListener('submit', handleAccessLogin);
        els.accessGenerateForm.addEventListener('submit', handleAccessGenerate);
        els.accessRefresh.addEventListener('click', () => {
            els.accessRefresh.blur();
            loadAdminLicenses();
        });
        els.accessLogout.addEventListener('click', () => {
            els.accessLogout.blur();
            handleAccessLogout();
        });
        els.accessKeyCopy.addEventListener('click', () => {
            els.accessKeyCopy.blur();
            handleAccessCopyGenerated();
        });

        // Bot + voice cards
        els.addBotForm.addEventListener('submit', handleAddBot);
        const handleCardFocusOut = () => {
            setTimeout(() => {
                if (state.pendingRender && !isEditingInputs()) renderBots();
            }, 0);
        };
        els.bots.addEventListener('focusout', handleCardFocusOut);
        els.voiceBots.addEventListener('focusout', handleCardFocusOut);

        for (const button of els.logFilterButtons) {
            button.addEventListener('click', () => {
                const filter = button.dataset.logFilter || 'all';
                if (!LOG_FILTERS.includes(filter)) return;
                state.logFilter = filter;
                updateLogFilterButtons();
                renderLogs();
            });
        }

        els.logAutoscroll.addEventListener('change', () => {
            if (els.logAutoscroll.checked) els.logStream.scrollTop = els.logStream.scrollHeight;
        });
        els.logPaused.addEventListener('change', () => {
            state.paused = els.logPaused.checked;
            if (!state.paused) renderLogs();
        });
        els.logClear.addEventListener('click', () => {
            els.logClear.blur();
            state.logs = [];
            renderLogs();
        });

        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && state.authenticated) refreshBots();
        });

        window.addEventListener('beforeunload', () => {
            stopAllRelays();
            disconnectStream();
            stopPolling();
        });
    }

    async function init() {
        bindEvents();
        updateLogFilterButtons();
        renderMasterBar();
        renderGlobalBar();
        renderAccessVisibility();
        renderAccessSession();
        renderAccessCounts();
        renderAccessActions();
        renderSoundboard();
        renderLogs();
        setTab('dashboard');

        try {
            const session = await api('/api/auth/me');
            if (session && session.authenticated) {
                await enterDashboard(session);
            } else {
                showLoginGate();
            }
        } catch (error) {
            showLoginGate(`Could not reach the control server: ${error.message || String(error)}`);
        }
    }

    init();
})();
