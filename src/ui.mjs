// SPDX-License-Identifier: GPL-3.0-only
const PREFERENCE = 'streamnook.cleanfeed.showAdStatus';
const STATUS_SLOT = 'cleanfeed.ad-status';
const TOGGLE_LABEL = 'Show ad status';

function readPreference() {
    try { return localStorage.getItem(PREFERENCE) === 'true'; }
    catch { return false; }
}

function mountBadge(isBlocking) {
    const badge = document.createElement('div');
    badge.dataset.cleanfeedAdStatus = '';
    badge.className = 'glass-badge';
    badge.setAttribute('role', 'status');
    Object.assign(badge.style, {
        padding: '4px 7px',
        color: 'white',
        fontSize: '11px',
        fontWeight: '600',
        flexShrink: '0',
        pointerEvents: 'none',
    });

    let activePlayer;
    let pulseBeforeSwap = -1;
    function position() {
        // The native row mounts and unmounts with the player menu.
        const row = document.querySelector('.video-player-container > .subscribe-overlay');
        if (!row) {
            badge.remove();
            return;
        }
        const player = row.parentElement;
        const { blocking, pulse } = isBlocking();
        if (activePlayer && player !== activePlayer) pulseBeforeSwap = pulse;
        activePlayer = player;
        const message = blocking && pulse > pulseBeforeSwap ? 'Blocking ads' : 'No ads detected';
        if (badge.textContent !== message) badge.textContent = message;
        if (row.firstElementChild !== badge) row.prepend(badge);
    }

    position();
    const timer = window.setInterval(position, 200);
    return () => {
        window.clearInterval(timer);
        badge.remove();
    };
}

export function activate(api) {
    const { createElement: h, useEffect, useSyncExternalStore } = api.libs.react;
    const { SettingsRow, Toggle } = api.components;
    const subscribers = new Set();
    let state = { enabled: readPreference(), adSession: null };
    let adPulse = 0;
    let expiration;

    function update(changes) {
        if (Object.keys(changes).every(key => changes[key] === state[key])) return;
        state = { ...state, ...changes };
        for (const refresh of subscribers) refresh();
    }
    function subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
    }
    function useStatus() {
        return useSyncExternalStore(subscribe, () => state);
    }
    function toggle() {
        const enabled = !state.enabled;
        try { localStorage.setItem(PREFERENCE, String(enabled)); }
        catch { /* The switch still works for this window. */ }
        update({ enabled });
    }
    function onStorage(event) {
        if (event.key === PREFERENCE || event.key === null) update({ enabled: readPreference() });
    }

    api.events.listen('plugin://status', payload => {
        if (payload?.plugin_id !== api.pluginId || payload?.slot !== STATUS_SLOT) return;
        const session = payload.value?.blocking === true && Number.isSafeInteger(payload.value.session) ?
            payload.value.session : null;
        window.clearTimeout(expiration);
        if (session !== null) {
            adPulse++;
            update({ adSession: session });
            expiration = window.setTimeout(() => update({ adSession: null }), 8000);
        } else {
            update({ adSession: null });
        }
    }).catch(error => api.log.warn('Could not subscribe to ad status', error));
    window.addEventListener('storage', onStorage);

    api.settings.registerPanel(function CleanFeedSettings() {
        const { enabled } = useStatus();
        return h(SettingsRow, {
            label: TOGGLE_LABEL,
            description: 'Show CleanFeed at the left edge of the player�s top-right controls.',
        }, h(Toggle, { enabled, ariaLabel: TOGGLE_LABEL, onChange: toggle }));
    });
    api.ui.registerOverlay({
        id: 'ad-status',
        Component: function CleanFeedStatus() {
            const { enabled } = useStatus();
            useEffect(() => enabled
                ? mountBadge(() => ({ blocking: state.adSession !== null, pulse: adPulse }))
                : undefined, [enabled]);
            return null;
        },
    });

    return () => {
        window.clearTimeout(expiration);
        window.removeEventListener('storage', onStorage);
    };
}
