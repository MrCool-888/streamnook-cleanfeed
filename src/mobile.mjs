// SPDX-License-Identifier: GPL-3.0-only
import { MediaLane, PlaybackSession } from './core.mjs';
import { publicMaster, twitchText } from './twitch-web.mjs';

const MAX_SESSIONS = 48;

function selectQuality(master, quality) {
    const requested = typeof quality === 'string' ? quality.trim().toLowerCase() : '';
    const videos = master.variants.filter(variant => variant.height > 0);
    const variants = [...(videos.length ? videos : master.variants)].sort((a, b) =>
        a.height - b.height || a.width - b.width || a.frameRate - b.frameRate || a.bandwidth - b.bandwidth);
    if (!variants.length) return null;
    if (requested === 'audio_only') return master.variants.find(variant => variant.height === 0) ?? variants[0];
    if (requested === 'worst') return variants[0];
    const match = /^(\d{3,4})(?:p(\d{2,3})?)?\b/.exec(requested);
    if (!match) return variants.at(-1);
    const height = Number(match[1]);
    const fps = Number(match[2] || 0);
    return variants.findLast(variant => variant.height <= height && (!fps || variant.frameRate <= fps)) ?? variants[0];
}

function withAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', abort, { once: true });
        promise.then(value => {
            signal.removeEventListener('abort', abort);
            resolve(value);
        }, error => {
            signal.removeEventListener('abort', abort);
            reject(error);
        });
    });
}

function createMobileResolver({ loadMaster, readText = twitchText } = {}) {
    return function register(api) {
        if (!api.playback) return;
        const fetchMaster = loadMaster ?? ((channel, context, signal) =>
            publicMaster(channel, context, signal, api.playback.fetchTwitchMaster));
        const sessions = new Set();
        api.playback.registerResolver(request => {
            const channel = typeof request?.channel === 'string' ? request.channel.toLowerCase() : '';
            if (!/^[a-z0-9_]{1,25}$/.test(channel)) return null;
            if (sessions.size >= MAX_SESSIONS) {
                const oldest = sessions.values().next().value;
                oldest.close();
            }
            const controller = new AbortController();
            const lookup = context => fetchMaster(channel, context, controller.signal);
            let initialized;
            const initialize = async () => {
                const { master, context } = await Promise.any(['site', 'embed'].map(async context => {
                    const master = await lookup(context);
                    if (!master) throw new Error('No public master');
                    return { master, context };
                }));
                if (controller.signal.aborted) return null;
                const target = selectQuality(master, request.quality);
                if (!target) return null;
                const session = new PlaybackSession(master, context, lookup, controller);
                return new MediaLane(session, target, readText, () => {});
            };
            const state = {
                close() {
                    controller.abort();
                    sessions.delete(state);
                },
                playlist(signal) {
                    if (controller.signal.aborted || signal?.aborted) return Promise.resolve(null);
                    initialized ??= initialize().catch(() => null).then(lane => {
                        if (!lane) initialized = undefined;
                        return lane;
                    });
                    const result = initialized.then(lane => controller.signal.aborted ? null : lane?.playlist(true) ?? null);
                    return withAbort(result, signal);
                },
            };
            sessions.add(state);
            return state;
        });
        return () => {
            for (const session of sessions) session.close();
        };
    };
}

function activate(api) { return createMobileResolver()(api); }

export { activate, createMobileResolver, selectQuality };
