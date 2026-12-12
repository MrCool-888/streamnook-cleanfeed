// SPDX-License-Identifier: GPL-3.0-only
import { resolve } from './hls.mjs';
import { USHER, MAX_PLAYLIST_BYTES, loadPublicMaster } from './twitch-master.mjs';

async function readBounded(response) {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_PLAYLIST_BYTES) throw new Error('Twitch response too large');
    if (!response.body?.getReader) {
        const text = await response.text();
        if (new TextEncoder().encode(text).byteLength > MAX_PLAYLIST_BYTES) throw new Error('Twitch response too large');
        return text;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_PLAYLIST_BYTES) {
                await reader.cancel();
                throw new Error('Twitch response too large');
            }
            chunks.push(value);
        }
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function twitchText(input, signal, options = {}) {
    const url = resolve(USHER, input);
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    // Cross-origin manual redirects are opaque in browsers, so let Fetch follow and validate the final URL.
    const response = await fetch(url, { ...options, signal: timeout, cache: 'no-store', redirect: 'follow', credentials: 'omit' });
    if (!response.ok) throw Object.assign(new Error('Twitch request failed'), { status: response.status });
    let finalUrl;
    try { finalUrl = resolve(url, response.url || url); }
    catch { throw new Error('Unsupported Twitch redirect'); }
    return { text: await readBounded(response), url: finalUrl };
}

function createPlaylistTransport(fetchTwitchPlaylist) {
    return async (input, signal, options) => {
        if (options?.method === 'POST') return twitchText(input, signal, options);
        const url = resolve(USHER, input);
        signal.throwIfAborted();
        const { status, text } = await fetchTwitchPlaylist(url);
        signal.throwIfAborted();
        if (status < 200 || status >= 300) throw Object.assign(new Error('Twitch playlist request failed'), { status });
        return { text, url };
    };
}

export { createPlaylistTransport, twitchText };
