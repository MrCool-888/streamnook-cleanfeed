// SPDX-License-Identifier: GPL-3.0-only
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { LiveWindow, parse, recoverLiveTail } from './hls.mjs';
import { publicMaster, readMaster, twitchText } from './twitch.mjs';

const BACKUPS = ['embed', 'popout', 'site'];
const MAX_SESSIONS = 48;
const SAMPLE_MAX_AGE = 2000;
const HANDOFF_BUDGET = 250;
const STARTUP_BACKUP_BUDGET = 1300;
const SITE_CHECK_INTERVAL = 2000;
const AD_EVIDENCE_MAX_AGE = 6000;

function chooseVariant(master, target) {
    const audio = variant => variant.attributes.CODECS?.split(',').find(codec => codec.trim().startsWith('mp4a'))?.trim();
    const targetAudio = audio(target);
    const compatible = master.variants.filter(variant =>
        variant.codec === target.codec && audio(variant) === targetAudio &&
        (variant.height === 0) === (target.height === 0) &&
        (variant.width >= variant.height) === (target.width >= target.height) &&
        variant.width <= target.width && variant.height <= target.height);
    return compatible.sort((a, b) => b.width * b.height - a.width * a.height ||
        Math.abs(a.frameRate - target.frameRate) - Math.abs(b.frameRate - target.frameRate))[0];
}

function fullQuality(variant, target) {
    return variant.width === target.width && variant.height === target.height &&
        (!target.frameRate || variant.frameRate >= target.frameRate - 0.1);
}

function compareEdge(a, b) {
    if (a.edge.date >= 0 && b.edge.date >= 0) {
        const difference = (a.edge.date - b.edge.date) + (a.edge.duration - b.edge.duration) * 1000;
        if (Math.abs(difference) > 50) return difference;
    }
    return a.edge.liveSequence - b.edge.liveSequence;
}

class MediaLane {
    constructor(session, target, readText, reportAds) {
        this.target = target;
        this.session = session;
        this.readText = readText;
        this.reportAds = reportAds;
        this.window = new LiveWindow();
        this.feeds = new Map(['main', ...BACKUPS.filter(context => context !== session.primaryContext)]
            .map(context => [context, { context, attemptAt: -Infinity, adSeenAt: -Infinity, sample: null, pending: null }]));
        this.lastAdvanceAt = -Infinity;
    }

    refresh(feed, interval = 200) {
        if (feed.pending) return feed.pending;
        if (performance.now() - feed.attemptAt < interval) return Promise.resolve(feed.sample);
        feed.attemptAt = performance.now();
        feed.pending = this.read(feed).then(sample => {
            feed.sample = sample;
            return sample;
        }).finally(() => { feed.pending = null; });
        return feed.pending;
    }

    async read(feed) {
        const main = feed.context === 'main';
        const context = main ? this.session.primaryContext : feed.context;
        const master = context === 'host' ? this.session.master : await this.session.getPublicMaster(context);
        const variant = master === this.session.master ? this.target : master && chooseVariant(master, this.target);
        if (!variant) return null;
        try {
            const { text, url } = await this.readText(variant.uri, this.session.signal);
            const playlist = recoverLiveTail(parse(text, url, true), text);
            if ((main || context === 'site') && (playlist.ads || (playlist.supported && playlist.segments.length))) {
                const now = performance.now();
                feed.adSeenAt = playlist.ads ? now : -Infinity;
                this.reportAds([...this.feeds.values()].some(other => now - other.adSeenAt < AD_EVIDENCE_MAX_AGE));
            }
            if (playlist.ads) this.window.forgetHints(feed.context);
            if (!playlist.supported || playlist.ads || (!main && playlist.ended) ||
                playlist.variants.length || !playlist.segments.length ||
                playlist.segments.some(segment => segment.liveSequence === null)) {
                if (!main && playlist.ended) this.session.invalidateMaster(context, master);
                return null;
            }
            return { context: feed.context, playlist, variant, edge: playlist.segments.at(-1), at: performance.now() };
        } catch (error) {
            if (context !== 'host' && [401, 403, 404].includes(error.status)) this.session.invalidateMaster(context, master);
            return null;
        }
    }

    usable(sample, now) {
        if (!sample || now - sample.at > SAMPLE_MAX_AGE) return false;
        const last = this.window.window.at(-1)?.segment;
        if (!last) return true;
        const sequence = sample.edge.liveSequence;
        if (sequence === last.liveSequence) {
            // The current playlist may repeat between segment publications.
            return sample.context === this.window.source &&
                (sample.playlist.ended || now - this.lastAdvanceAt <= this.window.targetDuration * 2000);
        }
        return sequence > last.liveSequence && compareEdge(sample, { edge: last }) > 0 &&
            (sample.context === 'main' || this.window.compatible(sample.playlist));
    }

    publish(sample) {
        if (!sample) return this.window.render(false);
        const before = this.window.lastLive;
        if (!this.window.accept(sample.playlist, sample.context)) return this.window.render(false);
        if (this.window.lastLive !== before) this.lastAdvanceAt = performance.now();
        return this.window.render(true);
    }

    async update(checkSite) {
        const main = this.refresh(this.feeds.get('main'));
        const activeBackup = this.window.source === 'main' ? null : this.feeds.get(this.window.source);
        const warm = activeBackup ?? this.feeds.get('embed') ?? this.feeds.get('popout');
        const warming = this.refresh(warm, 1100);
        const site = this.feeds.get('site');
        // The host often uses an embed feed even when the normal Twitch site has a preroll.
        if (checkSite && site) this.refresh(site, SITE_CHECK_INTERVAL);
        const deadline = this.window.lastLive === null ? null : delay(HANDOFF_BUDGET, undefined, { ref: false });
        const handoff = async () => {
            const advances = sample => this.usable(sample, performance.now()) &&
                sample.edge.liveSequence > this.window.lastLive &&
                (sample.context === this.window.source || fullQuality(sample.variant, this.target));
            if (advances(warm.sample)) return warm.sample;
            const sample = await warming;
            return advances(sample) ? sample : main;
        };
        // While the main request is pending, a verified warm feed can keep the existing player moving.
        const primary = deadline ? await Promise.race([main, deadline.then(handoff)]) : await main;
        if (this.usable(primary, performance.now())) return this.publish(primary);

        const backups = [...this.feeds.values()].filter(feed => feed.context !== 'main');
        const reads = backups.map(feed => this.refresh(feed));
        const activeIndex = backups.findIndex(feed => feed.context === this.window.source);
        // Give other compatible feeds a brief chance to reach the edge if the warmed feed cannot take over.
        const all = Promise.all(reads);
        const ready = reads[activeIndex]?.then(sample => this.usable(sample, performance.now()) ? sample : all) ?? all;
        const budget = deadline ? HANDOFF_BUDGET : STARTUP_BACKUP_BUDGET;
        await Promise.race([ready, delay(budget, undefined, { ref: false })]);
        const now = performance.now();
        const candidates = backups.map(feed => feed.sample).filter(sample => this.usable(sample, now));
        candidates.sort((a, b) => compareEdge(b, a));
        const freshest = candidates[0];
        if (!freshest) return this.publish(null);
        // Keep the requested picture when it is within one segment of the freshest feed.
        const chosen = candidates.find(sample => fullQuality(sample.variant, this.target) &&
            (freshest.edge.date >= 0 && sample.edge.date >= 0
                ? compareEdge(freshest, sample) <= freshest.edge.duration * 1000 + 50
                : freshest.edge.liveSequence - sample.edge.liveSequence <= 1));
        return this.publish(chosen ?? freshest);
    }

    playlist(checkSite) {
        if (!this.pending) this.pending = this.update(checkSite).finally(() => { this.pending = null; });
        return this.pending;
    }
}

class PlaybackSession {
    constructor(master, primaryContext, lookup, controller) {
        this.master = master;
        this.primaryContext = primaryContext;
        this.lookup = lookup;
        this.controller = controller;
        this.signal = controller.signal;
        this.lanes = new Map();
        this.masters = new Map([[primaryContext, { master }]]);
        this.touched = performance.now();
    }

    getPublicMaster(context) {
        const entry = this.masters.get(context) ?? {};
        this.masters.set(context, entry);
        if (entry.master) return Promise.resolve(entry.master);
        if (entry.pending) return entry.pending;
        if (performance.now() < (entry.retryAfter ?? 0)) return Promise.resolve(null);
        entry.pending = this.lookup(context).catch(() => null).then(master => {
            entry.master = master;
            if (!master) entry.retryAfter = performance.now() + 3000;
            return master;
        }).finally(() => { entry.pending = null; });
        return entry.pending;
    }

    invalidateMaster(context, master) {
        const entry = this.masters.get(context);
        if (entry?.master === master) {
            entry.master = null;
            entry.retryAfter = performance.now() + 1000;
        }
    }
}

async function startPlaybackServer({ loadMaster = publicMaster, readText = twitchText, onAdStatus = () => {} } = {}) {
    const sessions = new Map();
    const shutdown = new AbortController();
    let currentSolo = 0;
    let nextSolo = 0;
    let blockingAds = false;
    let lastStatusAt = -Infinity;

    function reportAds(blocking) {
        const now = performance.now();
        if (blocking === blockingAds && (!blocking || now - lastStatusAt < 1000)) return;
        blockingAds = blocking;
        lastStatusAt = now;
        onAdStatus({ blocking, session: currentSolo });
    }

    const server = createServer(async (request, response) => {
        try {
            const path = request.url.split('?')[0];
            const match = /^\/([a-f0-9-]{36})\/(\d{1,2})\.m3u8$/.exec(path);
            const session = match && sessions.get(match[1]);
            const index = match && Number(match[2]);
            const target = session?.master.variants[index];
            if (request.method !== 'GET' || request.headers.host !== authority || !target) {
                response.writeHead(404).end();
                return;
            }
            // The host may resolve a replacement before it consumes that stream.
            if (session.soloId !== null && session.soloId > currentSolo) {
                currentSolo = session.soloId;
                reportAds(false);
            }
            session.touched = performance.now();
            session.activeLane = index;
            if (!session.lanes.has(index)) {
                session.lanes.set(index, new MediaLane(session, target, readText, blocking => {
                    if (session.soloId === currentSolo && session.activeLane === index && !session.signal.aborted) {
                        reportAds(blocking);
                    }
                }));
            }
            const body = await session.lanes.get(index).playlist(session.soloId === currentSolo);
            response.writeHead(body ? 200 : 503, {
                'Content-Type': 'application/vnd.apple.mpegurl',
                'Cache-Control': 'no-store',
            }).end(body ?? '');
        } catch {
            response.writeHead(502).end();
        }
    });
    await new Promise((done, fail) => {
        server.once('error', fail);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', fail);
            done();
        });
    });
    const authority = '127.0.0.1:' + server.address().port;
    const base = 'http://' + authority;

    return {
        async resolve(args) {
            const channel = typeof args?.channel === 'string' ? args.channel.toLowerCase() : '';
            if (!/^[a-z0-9_]{1,25}$/.test(channel) || typeof args?.stream_id !== 'string' ||
                !args.stream_id.length || args.stream_id.length > 128 || shutdown.signal.aborted) return { declined: true };
            const soloId = args.stream_id === 'solo' ? ++nextSolo : null;
            const controller = new AbortController();
            const signal = AbortSignal.any([controller.signal, shutdown.signal]);
            const lookup = context => loadMaster(channel, context, signal);
            let primaryContext = 'host';
            let master = readMaster(args.auth_master);
            if (!master) {
                try {
                    ({ master, context: primaryContext } = await Promise.any(['site', 'embed'].map(async context => {
                        const master = await lookup(context);
                        if (!master) throw new Error('No public master');
                        return { master, context };
                    })));
                } catch { return { declined: true }; }
            }
            if (shutdown.signal.aborted) return { declined: true };
            if (sessions.size >= MAX_SESSIONS) {
                const [id, oldest] = [...sessions].reduce((first, other) =>
                    first[1].touched <= other[1].touched ? first : other);
                oldest.controller.abort();
                sessions.delete(id);
            }
            const route = randomUUID();
            const session = new PlaybackSession(master, primaryContext, lookup, controller);
            session.soloId = soloId;
            sessions.set(route, session);
            session.getPublicMaster(primaryContext === 'embed' ? 'popout' : 'embed');
            const lines = ['#EXTM3U', ...master.groups];
            master.variants.forEach((variant, index) => {
                lines.push(variant.tag, base + '/' + route + '/' + index + '.m3u8');
            });
            // StreamNook uses the label as playback provenance in its native notice.
            return { master: lines.join('\n') + '\n', base, region: 'CleanFeed' };
        },
        async close() {
            reportAds(false);
            shutdown.abort();
            sessions.clear();
            await new Promise(done => {
                server.close(done);
                server.closeAllConnections();
            });
        },
    };
}

export { startPlaybackServer };
