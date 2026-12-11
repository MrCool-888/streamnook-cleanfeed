// SPDX-License-Identifier: GPL-3.0-only
const PREFERENCE = 'streamnook.cleanfeed.showAdStatus';
const STATUS_SLOT = 'cleanfeed.ad-status';
const TOGGLE_LABEL = 'Show ad status';
const PLAYER_CONTAINER = '.video-player-container';
const HOST_TITLE = 'Ad-free via plugin';
// StreamNook includes the resolver's provenance label in its own notice.
const HOST_DETAIL = 'An installed plugin resolved this stream through CleanFeed.';
const CLEANFEED_TITLE = 'Ad-free via CleanFeed';
const CLEANFEED_DETAIL = 'CleanFeed resolved this stream';

function readPreference() {
    try { return localStorage.getItem(PREFERENCE) === 'true'; }
    catch { return false; }
}

function paragraphText(element) {
    const text = element?.firstChild;
    return element?.tagName === 'P' && text?.nodeType === 3 && element.lastChild === text ? text : null;
}

function mountResolutionNotice() {
    const branded = new Map();
    function restore(title, detail) {
        if (title.data === CLEANFEED_TITLE) title.data = HOST_TITLE;
        if (detail.data === CLEANFEED_DETAIL) detail.data = HOST_DETAIL;
    }
    function refresh() {
        for (const [title, detail] of branded) {
            if (title.isConnected && detail.isConnected && title.parentElement?.nextElementSibling === detail.parentElement &&
                title.data === CLEANFEED_TITLE && detail.data === CLEANFEED_DETAIL) continue;
            restore(title, detail);
            branded.delete(title);
        }
        for (const paragraph of document.querySelectorAll(PLAYER_CONTAINER + ' p')) {
            const title = paragraphText(paragraph);
            if (title?.data !== HOST_TITLE) continue;
            const detail = paragraphText(paragraph.nextElementSibling);
            if (detail?.data !== HOST_DETAIL) continue;
            branded.set(title, detail);
            title.data = CLEANFEED_TITLE;
            detail.data = CLEANFEED_DETAIL;
        }
    }
    const observer = new MutationObserver(records => {
        if (records.some(({ target, addedNodes }) => {
            const element = target.nodeType === 3 ? target.parentElement : target;
            return element?.closest?.(PLAYER_CONTAINER) || Array.from(addedNodes).some(node =>
                node.matches?.(PLAYER_CONTAINER) || node.querySelector?.(PLAYER_CONTAINER));
        })) refresh();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    refresh();
    return () => {
        observer.disconnect();
        for (const [title, detail] of branded) restore(title, detail);
        branded.clear();
    };
}

function mountBadge(isBlocking) {
    const badge = document.createElement('div');
    badge.dataset.cleanfeedAdStatus = '';
    badge.className = 'chrome-glaze chrome-glaze--frosted';
    badge.setAttribute('role', 'status');
    Object.assign(badge.style, {
        alignSelf: 'stretch',
        display: 'inline-flex',
        alignItems: 'center',
        minHeight: '2rem',
        paddingInline: '8px',
        color: 'var(--color-text-primary)',
        fontSize: '11px',
        fontWeight: '600',
        flexShrink: '0',
        pointerEvents: 'none',
    });

    function position() {
        // The native row mounts and unmounts with the player menu.
        const row = document.querySelector(PLAYER_CONTAINER + ' > .subscribe-overlay');
        if (!row) {
            badge.remove();
            return;
        }
        const message = isBlocking() ? 'Blocking ads' : 'No ads detected';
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
    let expiration;
    const stopResolutionNotice = mountResolutionNotice();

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
                ? mountBadge(() => state.adSession !== null)
                : undefined, [enabled]);
            return null;
        },
    });

    return () => {
        stopResolutionNotice();
        window.clearTimeout(expiration);
        window.removeEventListener('storage', onStorage);
    };
}
