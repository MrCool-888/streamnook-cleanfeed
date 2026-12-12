import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

test('the Android ad-block notice expires, follows its owner, and remembers the toggle', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let mounted;
    const surface = { appendChild: node => { mounted = node; } };
    const document = {
        querySelector(selector) {
            assert.equal(selector, 'video.sn-turn-video');
            return { parentElement: { parentElement: surface } };
        },
        createElement: () => ({ style: {}, setAttribute() {}, remove() { mounted = undefined; } }),
    };
    const storage = new Map();
    const localStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
    const source = await readFile(new URL('../src/mobile-notice.mjs', import.meta.url), 'utf8');
    const createNotice = runInNewContext(source.replace('export function', 'function') + '\ncreateMobileNotice;', {
        document, localStorage, setTimeout, clearTimeout,
    });

    let settings;
    const api = {
        libs: { react: {
            createElement: (_component, props, child) => ({ props, child }),
            useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
        } },
        components: { SettingsRow() {}, Toggle() {} },
        settings: { registerPanel: panel => { settings = panel; } },
    };
    const notice = createNotice(api);
    const toggle = () => settings().child.props;
    const owner = {}, other = {};
    assert.equal(toggle().enabled, true);
    assert.equal(toggle().ariaLabel, 'Show ad-block notices');

    notice.show(owner);
    assert.equal(mounted.textContent, 'Ads blocked by CleanFeed');
    assert.equal(mounted.style.pointerEvents, 'none');
    notice.hide(other);
    t.mock.timers.tick(3999);
    assert.ok(mounted);
    t.mock.timers.tick(1);
    assert.equal(mounted, undefined);

    notice.show(owner);
    toggle().onChange();
    assert.equal(toggle().enabled, false);
    assert.equal(mounted, undefined);
    notice.show(owner);
    assert.equal(mounted, undefined);
    notice.dispose();

    const reloaded = createNotice(api);
    assert.equal(toggle().enabled, false);
    toggle().onChange();
    reloaded.show(other);
    assert.ok(mounted);
    reloaded.hide(other);
    assert.equal(mounted, undefined);
    reloaded.show(other);
    reloaded.dispose();
    assert.equal(mounted, undefined);
});
