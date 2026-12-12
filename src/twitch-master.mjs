// SPDX-License-Identifier: GPL-3.0-only
import { attributes, parse } from './hls.mjs';

const USHER = 'https://usher.ttvnw.net/';
const MAX_PLAYLIST_BYTES = 512 * 1024;
const WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const TOKEN_QUERY = 'query StreamAccessTokenQuery($channelName: String!, $params: PlaybackAccessTokenParams!) {' +
    ' streamPlaybackAccessToken(channelName: $channelName, params: $params) { value signature } }';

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

async function loadPublicMaster(channel, context, signal, readText) {
    const { text: json } = await readText('https://gql.twitch.tv/gql', signal, {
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
        p: String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000),
    });
    const playback = await readText(url.href, signal);
    return readMaster(playback.text, playback.url);
}

export { USHER, MAX_PLAYLIST_BYTES, loadPublicMaster, readMaster };
