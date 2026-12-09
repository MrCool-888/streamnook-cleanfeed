// SPDX-License-Identifier: GPL-3.0-only
const PREFERENCE = 'streamnook.cleanfeed.showAdStatus';
const STATUS_SLOT = 'cleanfeed.ad-status';
const TOGGLE_LABEL = 'Show ad status';

function readPreference() {
    try { return localStorage.getItem(PREFERENCE) === 'true'; }
    catch { return false; }
}

function mountBadge(message, getAdPulse) {
    const badge = document.createElement('div');
    badge.dataset.cleanfeedAdStatus = '';
    badge.className = 'glass-badge';
    badge.setAttribute('role', 'status');
    Object.assign(badge.style, {
        right: '12px',
        maxWidth: 'calc(100% - 24px)',
        padding: '4px 8px',
        backgroundColor: 'rgb(15 15 19 / 88%)',
        color: 'white',
        fontSize: '12px',
        fontWeight: '600',
        pointerEvents: 'none',
    });

    let activePlayer;
    let pulseBeforeSwap = -1;
    function position() {
        // The solo player is positioned inline. MultiNook tiles use its class too.
        const visiblePlayers = document.querySelectorAll(
            'html[data-watching="true"] [data-sn-stream-container] .video-player-container');
        const player = Array.from(visiblePlayers).find(node =>
            node.style.position === 'relative' && node.getClientRects().length);
        if (!player) {
            badge.remove();
            return;
        }
        if (activePlayer && player !== activePlayer && getAdPulse) {
            // StreamNook can probe the next stream while the outgoing player is still mounted.
            pulseBeforeSwap = getAdPulse();
        }
        activePlayer = player;
        if (getAdPulse && getAdPulse() <= pulseBeforeSwap) {
            badge.remove();
            return;
        }
        const nativeFullscreen = document.fullscreenElement;
        const fullscreen = player.contains(nativeFullscreen) || player.querySelector('.plyr--fullscreen-active');
        const row = player.querySelector(':scope > .subscribe-overlay');
        badge.style.top = (12 + Math.max(32, row?.offsetHeight ?? 0) + 6) + 'px';
        badge.style.position = fullscreen ? 'fixed' : 'absolute';
        badge.style.zIndex = fullscreen ? 'var(--sn-z-player-fs-badge, 2147483001)' : '49';
        const parent = player.contains(nativeFullscreen) ? nativeFullscreen : player;
        if (badge.parentNode !== parent) parent.append(badge);
        if (!badge.textContent) badge.textContent = message;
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
    let state = { enabled: readPreference(), adSession: null, preview: false };
    let adPulse = 0;
    let expiration;
    let previewTimer;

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
    function setEnabled(enabled) {
        if (enabled === state.enabled) return;
        window.clearTimeout(previewTimer);
        update({ enabled, preview: enabled && state.adSession === null });
        if (state.preview) {
            previewTimer = window.setTimeout(() => update({ preview: false }), 2500);
        }
    }
    function toggle() {
        const enabled = !state.enabled;
        try { localStorage.setItem(PREFERENCE, String(enabled)); }
        catch { /* The switch still works for this window. */ }
        setEnabled(enabled);
    }
    function onStorage(event) {
        if (event.key === PREFERENCE || event.key === null) setEnabled(readPreference());
    }

    api.events.listen('plugin://status', payload => {
        if (payload?.plugin_id !== api.pluginId || payload?.slot !== STATUS_SLOT) return;
        const session = payload.value?.blocking === true && Number.isSafeInteger(payload.value.session) ?
            payload.value.session : null;
        window.clearTimeout(expiration);
        if (session !== null) {
            adPulse++;
            window.clearTimeout(previewTimer);
            update({ adSession: session, preview: false });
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
            description: 'Show a message below the reload and close buttons while CleanFeed blocks ads.',
        }, h(Toggle, { enabled, ariaLabel: TOGGLE_LABEL, onChange: toggle }));
    });
    api.ui.registerOverlay({
        id: 'ad-status',
        Component: function CleanFeedStatus() {
            const { enabled, adSession, preview } = useStatus();
            useEffect(() => {
                if (!enabled) return;
                if (adSession !== null) return mountBadge('Blocking ads', () => adPulse);
                if (preview) return mountBadge('Ad status on');
            }, [enabled, adSession, preview]);
            return null;
        },
    });

    return () => {
        window.clearTimeout(expiration);
        window.clearTimeout(previewTimer);
        window.removeEventListener('storage', onStorage);
    };
}
