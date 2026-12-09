// SPDX-License-Identifier: GPL-3.0-only
import { randomInt } from 'node:crypto';
import { attributes, parse, resolve } from './hls.mjs';

const USHER = 'https://usher.ttvnw.net/';
const MAX_PLAYLIST_BYTES = 512 * 1024;
const WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const TOKEN_QUERY = 'query StreamAccessTokenQuery($channelName: String!, $params: PlaybackAccessTokenParams!) {' +
    ' streamPlaybackAccessToken(channelName: $channelName, params: $params) { value signature } }';

async function twitchText(input, signal, options = {}) {
    let url = resolve(USHER, input);
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    for (let redirects = 0; redirects <= 2; redirects++) {
        const response = await fetch(url, { ...options, signal: timeout, cache: 'no-store', redirect: 'manual' });
        const location = response.headers.get('location');
        if (!options.method && response.status >= 300 && response.status < 400 && location) {
            await response.body?.cancel();
            url = resolve(url, location);
            continue;
        }
        if (!response.ok) {
            await response.body?.cancel();
            throw Object.assign(new Error('Twitch request failed'), { status: response.status });
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
            size += chunk.byteLength;
            if (size > MAX_PLAYLIST_BYTES) throw new Error('Twitch response too large');
            chunks.push(chunk);
        }
        return { text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)), url };
    }
    throw new Error('Too many Twitch redirects');
}

function readMaster(text, base = USHER) {
    if (typeof text !== 'string' || text.length > MAX_PLAYLIST_BYTES) return null;
    const playlist = parse(text, base);
    if (!playlist.supported || playlist.ads || !playlist.variants.length || playlist.segments.length) return null;
    // Keep the quality labels and in-band groups the native StreamNook resolver reads.
    const groups = [];
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line.startsWith('#EXT-X-MEDIA:')) continue;
        let group;
        try { group = attributes(line.slice('#EXT-X-MEDIA:'.length)); }
        catch { return null; }
        if (group.URI) return null;
        groups.push(line);
    }
    return { groups, variants: playlist.variants };
}

async function publicMaster(channel, context, signal) {
    const { text: json } = await twitchText('https://gql.twitch.tv/gql', signal, {
        method: 'POST',
        headers: { 'Client-ID': WEB_CLIENT_ID, 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({
            operationName: 'StreamAccessTokenQuery',
            variables: { channelName: channel, params: { platform: 'web', playerType: context, playerBackend: 'mediaplayer' } },
            query: TOKEN_QUERY,
        }),
    });
    const token = JSON.parse(json)?.data?.streamPlaybackAccessToken;
    if (typeof token?.signature !== 'string' || typeof token?.value !== 'string') return null;
    const url = new URL('api/v2/channel/hls/' + channel + '.m3u8', USHER);
    url.search = new URLSearchParams({
        sig: token.signature,
        token: token.value,
        player_type: context,
        allow_source: 'true',
        allow_audio_only: 'true',
        p: String(randomInt(1000000)),
    });
    const playback = await twitchText(url.href, signal);
    return readMaster(playback.text, playback.url);
}

export { publicMaster, readMaster, twitchText };
