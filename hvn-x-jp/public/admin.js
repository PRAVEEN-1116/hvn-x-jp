(() => {
    'use strict';

    const FILTERS = ['all', 'active', 'revoked'];
    const state = {
        enabled: false,
        authenticated: false,
        filter: 'all',
        licenses: [],
        counts: { total: 0, active: 0, revoked: 0 },
        audit: [],
        busy: false,
        generating: false,
        lastKey: ''
    };

    const $ = id => document.getElementById(id);
    const els = {
        sessionBadge: $('admin-session-badge'),
        logoutBtn: $('admin-logout-btn'),
        disabledGate: $('admin-disabled'),
        loginGate: $('admin-login-gate'),
        loginForm: $('admin-login-form'),
        passwordInput: $('admin-password-input'),
        loginSubmit: $('admin-login-submit'),
        loginError: $('admin-login-error'),
        shell: $('admin-shell'),
        alert: $('admin-alert'),
        generateForm: $('license-generate-form'),
        labelInput: $('license-label-input'),
        generateBtn: $('license-generate-btn'),
        keyWrap: $('generated-key-wrap'),
        keyValue: $('generated-key-value'),
        keyCopy: $('generated-key-copy'),
        refreshBtn: $('admin-refresh-btn'),
        auditRefreshBtn: $('audit-refresh-btn'),
        countTotal: $('license-count-total'),
        countActive: $('license-count-active'),
        countRevoked: $('license-count-revoked'),
        tableBody: $('license-table-body'),
        auditList: $('audit-list'),
        filterButtons: Array.from(document.querySelectorAll('[data-license-filter]'))
    };

    // --- DOM helpers (textContent only; never inject untrusted HTML) -------------

    function el(tag, options = {}, children = []) {
        const node = document.createElement(tag);
        if (options.className) node.className = options.className;
        if (options.text !== undefined && options.text !== null) node.textContent = String(options.text);
        if (options.title) node.title = String(options.title);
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

    function formatDateTime(value) {
        if (!value) return '—';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return '—';
        return date.toLocaleString();
    }

    function setBadge(text, className) {
        els.sessionBadge.textContent = text;
        els.sessionBadge.className = className;
    }

    function showAlert(message) {
        els.alert.textContent = message;
        els.alert.classList.remove('hidden');
    }

    function hideAlert() {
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

    // --- API ------------------------------------------------------------------------

    async function api(path, options = {}) {
        const headers = { Accept: 'application/json', ...(options.headers || {}) };
        const init = {
            method: options.method || 'GET',
            headers,
            cache: 'no-store',
            credentials: 'same-origin'
        };
        if (options.body !== undefined) {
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
            error.retryAfter = response.headers.get('Retry-After');
            throw error;
        }
        return data;
    }

    // --- views ----------------------------------------------------------------------

    function setView(view) {
        els.disabledGate.classList.toggle('hidden', view !== 'disabled');
        els.loginGate.classList.toggle('hidden', view !== 'login');
        els.shell.classList.toggle('hidden', view !== 'shell');
        els.logoutBtn.classList.toggle('hidden', view !== 'shell');
        if (view === 'disabled') setBadge('Admin disabled', 'chip chip-warn');
        else if (view === 'login') setBadge('Not signed in', 'chip chip-muted');
        else setBadge('Admin signed in', 'chip chip-ok');
    }

    function resetState() {
        state.authenticated = false;
        state.licenses = [];
        state.counts = { total: 0, active: 0, revoked: 0 };
        state.audit = [];
        state.filter = 'all';
        state.lastKey = '';
        state.busy = false;
        state.generating = false;
        hideAlert();
        els.keyWrap.classList.add('hidden');
        els.keyValue.textContent = '';
        els.keyCopy.textContent = 'Copy key';
        els.passwordInput.value = '';
        renderFilterButtons();
        renderCounts();
        renderLicenses();
        renderAudit();
    }

    function showLogin(message) {
        resetState();
        setView('login');
        showLoginError(message);
        try { els.passwordInput.focus(); } catch (error) { /* ignore */ }
    }

    function showDisabled() {
        resetState();
        state.enabled = false;
        setView('disabled');
    }

    async function enterShell() {
        state.authenticated = true;
        hideLoginError();
        hideAlert();
        setView('shell');
        await Promise.all([refreshLicenses(), refreshAudit()]);
    }

    function handleAuthError(error, prefix) {
        if (error && error.status === 401) {
            showLogin('Your admin session is no longer valid. Enter the admin password again.');
            return true;
        }
        if (error && error.status === 503 && error.code === 'ADMIN_DISABLED') {
            showDisabled();
            return true;
        }
        showAlert(`${prefix}: ${error.message || String(error)}`);
        return false;
    }

    // --- render: licenses ------------------------------------------------------------

    function renderFilterButtons() {
        for (const button of els.filterButtons) {
            const active = button.dataset.licenseFilter === state.filter;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', active ? 'true' : 'false');
        }
    }

    function renderCounts() {
        els.countTotal.textContent = String(state.counts.total ?? 0);
        els.countActive.textContent = String(state.counts.active ?? 0);
        els.countRevoked.textContent = String(state.counts.revoked ?? 0);
    }

    function makeActionButton(label, className, onClick, disabled = false) {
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

    function buildLicenseRow(license) {
        const status = license.status === 'revoked' ? 'revoked' : 'active';
        const keyCell = el('td', { className: 'key-cell', text: license.key || license.maskedKey || '—' });
        const labelCell = el('td', { className: 'muted-cell', text: license.label || '—' });
        const statusCell = el('td', {}, [
            el('span', {
                className: 'license-status',
                text: status,
                dataset: { status }
            })
        ]);
        const createdCell = el('td', { className: 'muted-cell', text: formatDateTime(license.createdAt) });
        const revokedCell = el('td', {
            className: 'muted-cell',
            text: status === 'revoked' ? formatDateTime(license.revokedAt) : '—'
        });

        const actions = el('div', { className: 'row-actions' }, [
            makeActionButton('Copy', 'btn-ghost', () => copyKey(license.key || '', null)),
            status === 'active'
                ? makeActionButton('Revoke', 'btn-stop', () => handleRevoke(license), state.busy)
                : null,
            makeActionButton('Delete', 'btn-ghost', () => handleDelete(license), state.busy)
        ]);
        const actionCell = el('td', {}, [actions]);

        return el('tr', {}, [keyCell, labelCell, statusCell, createdCell, revokedCell, actionCell]);
    }

    function renderLicenses() {
        els.tableBody.replaceChildren();
        const licenses = Array.isArray(state.licenses) ? state.licenses : [];

        if (!licenses.length) {
            const label = state.filter === 'all' ? '' : `${state.filter} `;
            els.tableBody.append(el('tr', {}, [
                el('td', {
                    className: 'empty-row',
                    text: `No ${label}license keys yet. Generate one above.`,
                    attrs: { colspan: '6' }
                })
            ]));
            return;
        }

        const fragment = document.createDocumentFragment();
        for (const license of licenses) fragment.append(buildLicenseRow(license));
        els.tableBody.append(fragment);
    }

    // --- render: audit ---------------------------------------------------------------

    function buildAuditEntry(entry) {
        const head = el('div', { className: 'audit-head' }, [
            el('span', { className: 'audit-action', text: entry.action || 'unknown' }),
            el('span', {
                className: 'audit-outcome',
                text: entry.outcome || 'success',
                dataset: { outcome: entry.outcome === 'failure' ? 'failure' : 'success' }
            }),
            el('span', { className: 'audit-time', text: formatDateTime(entry.timestamp) })
        ]);

        const metaParts = [];
        if (entry.actor) metaParts.push(`actor: ${entry.actor}`);
        if (entry.keyMasked) metaParts.push(`key: ${entry.keyMasked}`);
        if (entry.keyId) metaParts.push(`id: ${entry.keyId}`);
        if (entry.ip) metaParts.push(`ip: ${entry.ip}`);

        const children = [head];
        if (metaParts.length) {
            children.push(el('div', { className: 'audit-meta', text: metaParts.join(' · ') }));
        }
        if (entry.detail) {
            children.push(el('div', { className: 'audit-detail', text: entry.detail }));
        }
        return el('article', { className: 'audit-entry' }, children);
    }

    function renderAudit() {
        els.auditList.replaceChildren();
        const entries = Array.isArray(state.audit) ? state.audit : [];

        if (!entries.length) {
            els.auditList.append(el('div', { className: 'empty-row', text: 'No audit activity recorded yet.' }));
            return;
        }

        const fragment = document.createDocumentFragment();
        for (const entry of entries) fragment.append(buildAuditEntry(entry));
        els.auditList.append(fragment);
    }

    // --- data loading ----------------------------------------------------------------

    async function refreshLicenses() {
        if (!state.authenticated) return;
        const query = state.filter === 'all' ? '' : `?status=${encodeURIComponent(state.filter)}`;
        try {
            const data = await api(`/api/admin/licenses${query}`);
            if (!state.authenticated) return;
            state.licenses = Array.isArray(data.licenses) ? data.licenses : [];
            if (data.counts && typeof data.counts === 'object') {
                state.counts = {
                    total: Number(data.counts.total) || 0,
                    active: Number(data.counts.active) || 0,
                    revoked: Number(data.counts.revoked) || 0
                };
            }
            renderCounts();
            renderLicenses();
        } catch (error) {
            handleAuthError(error, 'Could not load license keys');
        }
    }

    async function refreshAudit() {
        if (!state.authenticated) return;
        try {
            const data = await api('/api/admin/audit?limit=200');
            if (!state.authenticated) return;
            state.audit = Array.isArray(data.entries) ? data.entries : [];
            renderAudit();
        } catch (error) {
            handleAuthError(error, 'Could not load the audit log');
        }
    }

    async function refreshAll() {
        if (!state.authenticated || state.busy) return;
        state.busy = true;
        hideAlert();
        try {
            await Promise.all([refreshLicenses(), refreshAudit()]);
        } finally {
            state.busy = false;
            if (state.authenticated) {
                renderLicenses();
                renderAudit();
            }
        }
    }

    // --- actions ---------------------------------------------------------------------

    async function copyKey(key, button) {
        if (!key) return;
        let copied = false;
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(key);
                copied = true;
            }
        } catch (error) {
            copied = false;
        }

        if (button) {
            const original = button.dataset.label || button.textContent;
            button.dataset.label = original;
            button.textContent = copied ? 'Copied' : 'Copy failed';
            setTimeout(() => {
                if (button.isConnected) button.textContent = original;
            }, 1400);
        } else {
            els.keyCopy.textContent = copied ? 'Copied' : 'Copy failed';
            setTimeout(() => { els.keyCopy.textContent = 'Copy key'; }, 1400);
        }
        if (!copied) showAlert('Could not copy automatically. Select the key text and copy it manually.');
    }

    async function handleGenerate(event) {
        event.preventDefault();
        if (!state.authenticated || state.generating) return;

        const label = els.labelInput.value.trim();
        state.generating = true;
        els.generateBtn.disabled = true;
        const previousLabel = els.generateBtn.textContent;
        els.generateBtn.textContent = 'Generating…';
        hideAlert();

        try {
            const body = label ? { label } : {};
            const data = await api('/api/admin/licenses', { method: 'POST', body });
            if (!state.authenticated) return;

            const record = data && data.license ? data.license : null;
            if (record && record.key) {
                state.lastKey = record.key;
                els.keyValue.textContent = record.key;
                els.keyWrap.classList.remove('hidden');
                els.keyCopy.textContent = 'Copy key';
            }
            if (data && data.counts) {
                state.counts = {
                    total: Number(data.counts.total) || 0,
                    active: Number(data.counts.active) || 0,
                    revoked: Number(data.counts.revoked) || 0
                };
            }
            els.labelInput.value = '';
            await Promise.all([refreshLicenses(), refreshAudit()]);
        } catch (error) {
            handleAuthError(error, 'Could not generate a license key');
        } finally {
            state.generating = false;
            els.generateBtn.disabled = false;
            els.generateBtn.textContent = previousLabel;
        }
    }

    async function handleRevoke(license) {
        if (!state.authenticated || state.busy) return;
        const confirmed = window.confirm(`Revoke license key ${license.maskedKey || license.key}? Anyone signed in with it will be signed out immediately.`);
        if (!confirmed) return;

        state.busy = true;
        hideAlert();
        try {
            await api(`/api/admin/licenses/${encodeURIComponent(license.id)}/revoke`, { method: 'POST' });
            await Promise.all([refreshLicenses(), refreshAudit()]);
        } catch (error) {
            handleAuthError(error, 'Could not revoke the license key');
        } finally {
            state.busy = false;
            if (state.authenticated) {
                renderLicenses();
                renderAudit();
            }
        }
    }

    async function handleDelete(license) {
        if (!state.authenticated || state.busy) return;
        const confirmed = window.confirm(`Delete license key ${license.maskedKey || license.key} permanently? This cannot be undone.`);
        if (!confirmed) return;

        state.busy = true;
        hideAlert();
        try {
            await api(`/api/admin/licenses/${encodeURIComponent(license.id)}`, { method: 'DELETE' });
            await Promise.all([refreshLicenses(), refreshAudit()]);
        } catch (error) {
            handleAuthError(error, 'Could not delete the license key');
        } finally {
            state.busy = false;
            if (state.authenticated) {
                renderLicenses();
                renderAudit();
            }
        }
    }

    // --- events ----------------------------------------------------------------------

    function bindEvents() {
        els.loginForm.addEventListener('submit', async (event) => {
            event.preventDefault();
            const password = els.passwordInput.value;
            if (!password) return;

            els.loginSubmit.disabled = true;
            const previousLabel = els.loginSubmit.textContent;
            els.loginSubmit.textContent = 'Unlocking…';
            hideLoginError();

            try {
                await api('/api/admin/login', { method: 'POST', body: { password } });
                els.passwordInput.value = '';
                await enterShell();
            } catch (error) {
                let message = error.message || String(error);
                if (error.status === 401) message = 'Invalid admin password.';
                else if (error.status === 429) message = message || 'Too many attempts. Try again later.';
                showLoginError(message);
                try { els.passwordInput.focus(); els.passwordInput.select(); } catch (selectError) { /* ignore */ }
            } finally {
                els.loginSubmit.disabled = false;
                els.loginSubmit.textContent = previousLabel;
            }
        });

        els.logoutBtn.addEventListener('click', async () => {
            els.logoutBtn.blur();
            try { await api('/api/admin/logout', { method: 'POST' }); } catch (error) { /* ignore */ }
            showLogin();
        });

        els.generateForm.addEventListener('submit', handleGenerate);
        els.keyCopy.addEventListener('click', () => {
            els.keyCopy.blur();
            copyKey(state.lastKey, null);
        });

        for (const button of els.filterButtons) {
            button.addEventListener('click', async () => {
                const filter = button.dataset.licenseFilter;
                if (!FILTERS.includes(filter) || filter === state.filter) return;
                state.filter = filter;
                renderFilterButtons();
                await refreshLicenses();
            });
        }

        els.refreshBtn.addEventListener('click', () => {
            els.refreshBtn.blur();
            refreshAll();
        });
        els.auditRefreshBtn.addEventListener('click', () => {
            els.auditRefreshBtn.blur();
            refreshAudit();
        });
    }

    async function init() {
        bindEvents();
        renderFilterButtons();
        renderCounts();
        renderLicenses();
        renderAudit();

        try {
            const session = await api('/api/admin/session');
            state.enabled = Boolean(session && session.enabled);
            if (!state.enabled) {
                showDisabled();
            } else if (session && session.authenticated) {
                await enterShell();
            } else {
                showLogin();
            }
        } catch (error) {
            showLogin(`Could not reach the control server: ${error.message || String(error)}`);
        }
    }

    init();
})();
