// SPDX-License-Identifier: GPL-3.0-only
const PREFERENCE = 'streamnook.cleanfeed.showAdBlockNotices';
const LABEL = 'Show ad-block notices';
const MESSAGE = 'Ads blocked by CleanFeed';
const DURATION = 4000;

function readEnabled() {
    try { return globalThis.localStorage?.getItem(PREFERENCE) !== 'false'; }
    catch { return true; }
}

export function createMobileNotice(api) {
    const { createElement: h, useSyncExternalStore } = api.libs?.react ?? {};
    const { SettingsRow, Toggle } = api.components ?? {};
    const subscribers = new Set();
    let enabled = readEnabled();
    let activeOwner;
    let timer;
    let node;
    let disposed = false;

    function clear() {
        if (timer !== undefined) globalThis.clearTimeout(timer);
        timer = undefined;
        activeOwner = undefined;
        node?.remove();
        node = undefined;
    }
    function update(value) {
        if (enabled === value) return;
        enabled = value;
        if (!enabled) clear();
        for (const refresh of subscribers) refresh();
    }
    function toggle() {
        const value = !enabled;
        try { globalThis.localStorage?.setItem(PREFERENCE, String(value)); } catch { /* Keep the in-memory setting. */ }
        update(value);
    }
    function onStorage(event) {
        if (event?.key === PREFERENCE || event?.key === null) update(readEnabled());
    }
    function subscribe(refresh) {
        subscribers.add(refresh);
        return () => subscribers.delete(refresh);
    }
    if (h && useSyncExternalStore && SettingsRow && Toggle) {
        api.settings?.registerPanel?.(function MobileNoticeSettings() {
            const value = useSyncExternalStore(subscribe, () => enabled);
            return h(SettingsRow, { label: LABEL, description: 'Show a brief notice in the player when CleanFeed blocks ads.' },
                h(Toggle, { enabled: value, ariaLabel: LABEL, onChange: toggle }));
        });
    }
    globalThis.addEventListener?.('storage', onStorage);

    function show(owner) {
        if (disposed || !enabled || typeof document === 'undefined') return;
        clear();
        // The frame contains the zoomed video and the controls as siblings.
        const video = document.querySelector('video.sn-turn-video');
        const surface = video?.parentElement?.parentElement;
        if (!surface?.appendChild) return;
        node = document.createElement('div');
        node.textContent = MESSAGE;
        node.setAttribute('role', 'status');
        node.setAttribute('aria-live', 'polite');
        Object.assign(node.style, {
            position: 'absolute', top: 'max(8px, env(safe-area-inset-top))',
            left: 'max(8px, env(safe-area-inset-left))', zIndex: '50',
            boxSizing: 'border-box', maxWidth: 'calc(100% - 24px)', padding: '8px 12px',
            borderRadius: '8px', background: 'rgba(0, 0, 0, 0.78)', color: '#fff',
            font: '600 14px/1.35 system-ui, sans-serif', overflowWrap: 'anywhere',
            pointerEvents: 'none',
        });
        surface.appendChild(node);
        activeOwner = owner;
        timer = globalThis.setTimeout(() => {
            if (activeOwner === owner) clear();
        }, DURATION);
    }
    function hide(owner) {
        if (activeOwner === owner) clear();
    }
    function dispose() {
        if (disposed) return;
        disposed = true;
        clear();
        globalThis.removeEventListener?.('storage', onStorage);
        subscribers.clear();
    }
    return { show, hide, dispose };
}
