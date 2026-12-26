(function (root) {
    'use strict';

    // Capture native fetch before any app-level wrapper injects backend auth headers.
    const _rawFetch = (typeof root.fetch === 'function')
        ? root.fetch.bind(root)
        : (typeof fetch === 'function' ? fetch.bind(root) : null);

    const STORAGE_POOL_KEY = 'rolmo_audio_pool_v1';
    const STORAGE_STREAM_CACHE_KEY = 'rolmo_stream_cache_v1';
    const STORAGE_CONFIG_URL_KEY = 'rolmo_audio_config_url';

    const HEALTH_TIMEOUT_MS = 2500;
    const REQUEST_TIMEOUT_MS = 5500;
    const POOL_TTL_MS = 5 * 60 * 1000;
    const STREAM_CACHE_TTL_MS = 30 * 60 * 1000;
    const INSTANCE_COOLDOWN_MS = 2 * 60 * 1000;
    const MAX_STREAM_CACHE_ENTRIES = 100;

    const DEFAULT_PIPED_INSTANCES = [
        'https://pipedapi.kavin.rocks',
        'https://pipedapi.tokhmi.xyz',
        'https://pipedapi.moomoo.me',
        'https://pipedapi.syncpundit.io',
        'https://api-piped.mha.fi',
        'https://piped-api.garudalinux.org',
        'https://pipedapi.adminforge.de',
        'https://pipedapi.leptons.xyz'
    ];

    const DEFAULT_INVIDIOUS_INSTANCES = [
        'https://invidious.nerdvpn.de',
        'https://inv.nadeko.net',
        'https://invidious.jing.rocks',
        'https://yt.artemislena.eu',
        'https://invidious.privacyredirect.com',
        'https://yewtu.be',
        'https://vid.puffyan.us',
        'https://invidious.protokolla.fi'
    ];

    const _state = {
        piped: DEFAULT_PIPED_INSTANCES.map((url, i) => ({
            url,
            healthy: true,
            latency: 9000 + i,
            cooldownUntil: 0,
            failCount: 0,
            lastChecked: 0
        })),
        invidious: DEFAULT_INVIDIOUS_INSTANCES.map((url, i) => ({
            url,
            healthy: true,
            latency: 9000 + i,
            cooldownUntil: 0,
            failCount: 0,
            lastChecked: 0
        })),
        configUrl: null,
        initialized: false,
        healthPromise: null,
        // Per-track failed instances during active retry cycle
        failedInstancesByTrack: new Map()
    };

    function _safeJsonParse(str, fallback) {
        try {
            return JSON.parse(str);
        } catch (_) {
            return fallback;
        }
    }

    function _normalizeBaseUrl(url) {
        if (!url || typeof url !== 'string') return '';
        const trimmed = url.trim().replace(/\/+$/, '');
        if (!/^https?:\/\//i.test(trimmed)) return '';
        return trimmed;
    }

    function _mergeInstanceList(type, urls) {
        if (!Array.isArray(urls) || urls.length === 0) return;
        const existingMap = new Map(_state[type].map((item) => [item.url, item]));
        const nextList = [];
        const seen = new Set();

        const addUrl = (raw) => {
            const u = _normalizeBaseUrl(raw);
            if (!u || seen.has(u)) return;
            seen.add(u);
            if (existingMap.has(u)) {
                nextList.push(existingMap.get(u));
            } else {
                nextList.push({
                    url: u,
                    healthy: true,
                    latency: 9500,
                    cooldownUntil: 0,
                    failCount: 0,
                    lastChecked: 0
                });
            }
        };

        urls.forEach(addUrl);
        _state[type].forEach((item) => addUrl(item.url));
        _state[type] = nextList;
    }

    function _loadPoolFromStorage() {
        try {
            if (typeof localStorage === 'undefined') return false;
            const raw = localStorage.getItem(STORAGE_POOL_KEY);
            if (!raw) return false;
            const parsed = _safeJsonParse(raw, null);
            if (!parsed || typeof parsed !== 'object') return false;

            const applyStored = (type) => {
                const stored = Array.isArray(parsed[type]) ? parsed[type] : [];
                if (stored.length === 0) return;
                const byUrl = new Map(stored.map((s) => [_normalizeBaseUrl(s && s.url), s]));
                _state[type].forEach((entry) => {
                    const hit = byUrl.get(entry.url);
                    if (hit) {
                        entry.healthy = Boolean(hit.healthy);
                        entry.latency = typeof hit.latency === 'number' ? hit.latency : 9999;
                        entry.lastChecked = typeof hit.lastChecked === 'number' ? hit.lastChecked : 0;
                        entry.cooldownUntil = typeof hit.cooldownUntil === 'number' ? hit.cooldownUntil : 0;
                    }
                });
                _sortPool(type);
            };

            applyStored('piped');
            applyStored('invidious');

            const age = Date.now() - Number(parsed.updatedAt || 0);
            return age >= 0 && age < POOL_TTL_MS;
        } catch (_) {
            return false;
        }
    }

    function _savePoolToStorage() {
        try {
            if (typeof localStorage === 'undefined') return;
            const serialize = (list) => list.map((x) => ({
                url: x.url,
                healthy: x.healthy,
                latency: x.latency,
                cooldownUntil: x.cooldownUntil,
                lastChecked: x.lastChecked
            }));
            localStorage.setItem(STORAGE_POOL_KEY, JSON.stringify({
                updatedAt: Date.now(),
                piped: serialize(_state.piped),
                invidious: serialize(_state.invidious)
            }));
        } catch (_) {}
    }

    function _sortPool(type) {
        const now = Date.now();
        _state[type].sort((a, b) => {
            const aCool = a.cooldownUntil > now ? 1 : 0;
            const bCool = b.cooldownUntil > now ? 1 : 0;
            if (aCool !== bCool) return aCool - bCool;
            if (a.healthy !== b.healthy) return a.healthy ? -1 : 1;
            return (a.latency || 9999) - (b.latency || 9999);
        });
    }

    function _markInstanceFailed(type, baseUrl) {
        const list = _state[type];
        if (!list) return;
        const entry = list.find((x) => x.url === baseUrl);
        if (!entry) return;
        entry.failCount = (entry.failCount || 0) + 1;
        entry.healthy = false;
        entry.cooldownUntil = Date.now() + INSTANCE_COOLDOWN_MS;
        _sortPool(type);
        _savePoolToStorage();
    }

    function _markInstanceSuccess(type, baseUrl, latencyMs) {
        const list = _state[type];
        if (!list) return;
        const entry = list.find((x) => x.url === baseUrl);
        if (!entry) return;
        entry.healthy = true;
        entry.failCount = 0;
        entry.cooldownUntil = 0;
        entry.lastChecked = Date.now();
        if (typeof latencyMs === 'number' && isFinite(latencyMs)) {
            entry.latency = Math.round(latencyMs);
        }
        _sortPool(type);
    }

    async function _fetchJsonWithTimeout(url, timeoutMs) {
        if (!_rawFetch) throw new Error('fetch unavailable');
        const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, timeoutMs) : null;
        try {
            const res = await _rawFetch(url, {
                method: 'GET',
                mode: 'cors',
                credentials: 'omit',
                signal: ctrl ? ctrl.signal : undefined
            });
            if (!res.ok) {
                const err = new Error('HTTP ' + res.status);
                err.status = res.status;
                throw err;
            }
            const data = await res.json();
            if (!data || typeof data !== 'object') {
                throw new Error('Invalid JSON payload');
            }
            if (data.error && typeof data.error === 'string') {
                const err = new Error(data.error);
                err.status = 502;
                throw err;
            }
            return data;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async function refreshInstanceList(configUrl) {
        const target = configUrl || _state.configUrl || root.CLIENT_AUDIO_CONFIG_URL ||
            (typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_CONFIG_URL_KEY) : '');
        if (!target || typeof target !== 'string') return false;
        try {
            const data = await _fetchJsonWithTimeout(target.trim(), HEALTH_TIMEOUT_MS);
            if (Array.isArray(data.piped)) _mergeInstanceList('piped', data.piped);
            if (Array.isArray(data.invidious)) _mergeInstanceList('invidious', data.invidious);
            return true;
        } catch (_) {
            return false;
        }
    }

    async function _probeSingleInstance(type, entry) {
        const endpoint = type === 'piped'
            ? `${entry.url}/trending?region=US`
            : `${entry.url}/api/v1/stats`;
        const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        try {
            const data = await _fetchJsonWithTimeout(endpoint, HEALTH_TIMEOUT_MS);
            const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
            const valid = type === 'piped'
                ? Array.isArray(data)
                : Boolean(data && (data.software || data.usage || data.version));
            if (!valid) throw new Error('Unexpected health response');
            entry.healthy = true;
            entry.latency = Math.max(1, Math.round(t1 - t0));
            entry.cooldownUntil = 0;
            entry.failCount = 0;
            entry.lastChecked = Date.now();
            return true;
        } catch (_) {
            entry.healthy = false;
            entry.latency = 99999;
            entry.lastChecked = Date.now();
            return false;
        }
    }

    async function checkHealth(options) {
        const opts = options || {};
        if (_state.healthPromise && !opts.force) {
            return _state.healthPromise;
        }
        _state.healthPromise = (async () => {
            if (opts.configUrl || root.CLIENT_AUDIO_CONFIG_URL) {
                await refreshInstanceList(opts.configUrl);
            }
            const tasks = [
                ..._state.piped.map((e) => _probeSingleInstance('piped', e)),
                ..._state.invidious.map((e) => _probeSingleInstance('invidious', e))
            ];
            await Promise.allSettled(tasks);
            _sortPool('piped');
            _sortPool('invidious');
            _savePoolToStorage();
            return getPoolStatus();
        })();
        try {
            return await _state.healthPromise;
        } finally {
            _state.healthPromise = null;
        }
    }

    function getOrderedInstances(type, excludeSet) {
        const list = _state[type] || [];
        const now = Date.now();
        const excluded = excludeSet || new Set();
        const primary = [];
        const fallback = [];
        for (const item of list) {
            if (excluded.has(item.url)) continue;
            if (item.healthy && item.cooldownUntil <= now) {
                primary.push(item.url);
            } else {
                fallback.push(item.url);
            }
        }
        // Only try non-primary instances if no primary ones remain
        return primary.length > 0 ? primary.concat(fallback) : fallback;
    }

    function _formatDuration(seconds) {
        const s = Math.max(0, Math.floor(Number(seconds) || 0));
        if (!s) return '--:--';
        const mins = Math.floor(s / 60);
        const secs = s % 60;
        return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
    }

    function _extractPipedVideoId(urlPath) {
        if (!urlPath || typeof urlPath !== 'string') return '';
        const match = urlPath.match(/[?&]v=([a-zA-Z0-9_-]{6,})/);
        if (match) return match[1];
        const parts = urlPath.split('/').filter(Boolean);
        const last = parts[parts.length - 1] || '';
        return /^[a-zA-Z0-9_-]{11}$/.test(last) ? last : '';
    }

    function _normalizePipedSearchItems(data) {
        const raw = Array.isArray(data && data.items) ? data.items : (Array.isArray(data) ? data : []);
        const out = [];
        for (const item of raw) {
            if (!item || (item.type && item.type !== 'stream')) continue;
            const vid = _extractPipedVideoId(item.url || '');
            if (!vid) continue;
            const durSec = Math.max(0, Math.floor(Number(item.duration) || 0));
            out.push({
                title: String(item.title || '').trim(),
                artist: String(item.uploaderName || '').trim(),
                album: '',
                duration: _formatDuration(durSec),
                duration_sec: durSec,
                cover_url: String(item.thumbnail || '').trim(),
                video_id: vid,
                source: 'piped'
            });
        }
        return out;
    }

    function _normalizeInvidiousSearchItems(data) {
        const raw = Array.isArray(data) ? data : [];
        const out = [];
        for (const item of raw) {
            if (!item || (item.type && item.type !== 'video')) continue;
            const vid = String(item.videoId || '').trim();
            if (!vid) continue;
            const durSec = Math.max(0, Math.floor(Number(item.lengthSeconds) || 0));
            const thumbs = Array.isArray(item.videoThumbnails) ? item.videoThumbnails : [];
            const bestThumb = thumbs.find((t) => t && t.quality === 'medium') || thumbs[0];
            out.push({
                title: String(item.title || '').trim(),
                artist: String(item.author || '').trim(),
                album: '',
                duration: _formatDuration(durSec),
                duration_sec: durSec,
                cover_url: bestThumb && bestThumb.url ? String(bestThumb.url).trim() : '',
                video_id: vid,
                source: 'invidious'
            });
        }
        return out;
    }

    async function _requestWithFailover(type, buildPath, validateAndMap, options) {
        const opts = options || {};
        const instances = getOrderedInstances(type, opts.excludeInstances);
        const timeoutMs = opts.timeoutMs || REQUEST_TIMEOUT_MS;

        for (const baseUrl of instances) {
            if (opts.signal && opts.signal.aborted) {
                const abortErr = new Error('Aborted');
                abortErr.name = 'AbortError';
                throw abortErr;
            }
            const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
            try {
                const data = await _fetchJsonWithTimeout(`${baseUrl}${buildPath}`, timeoutMs);
                const result = validateAndMap(data, baseUrl);
                if (result !== null && result !== undefined) {
                    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
                    _markInstanceSuccess(type, baseUrl, t1 - t0);
                    return { result, instance: baseUrl, type };
                }
                _markInstanceFailed(type, baseUrl);
            } catch (err) {
                if (opts.signal && opts.signal.aborted) throw err;
                _markInstanceFailed(type, baseUrl);
            }
        }
        return null;
    }

    async function searchPiped(query, options) {
        const q = String(query || '').trim();
        if (!q) return [];
        const path = `/search?q=${encodeURIComponent(q)}&filter=music_songs`;
        const res = await _requestWithFailover('piped', path, (data) => {
            const items = _normalizePipedSearchItems(data);
            return items.length > 0 ? items : null;
        }, options);
        return res ? res.result : [];
    }

    async function searchInvidious(query, options) {
        const q = String(query || '').trim();
        if (!q) return [];
        const path = `/api/v1/search?q=${encodeURIComponent(q)}&type=video`;
        const res = await _requestWithFailover('invidious', path, (data) => {
            const items = _normalizeInvidiousSearchItems(data);
            return items.length > 0 ? items : null;
        }, options);
        return res ? res.result : [];
    }

    async function search(query, options) {
        const opts = options || {};
        const q = String(query || '').trim();
        if (!q) return { online: [], source: 'none' };

        try {
            const pipedItems = await searchPiped(q, opts);
            if (pipedItems.length > 0) {
                return { online: pipedItems, source: 'piped' };
            }
        } catch (err) {
            if (err && err.name === 'AbortError') throw err;
        }

        try {
            const invItems = await searchInvidious(q, opts);
            if (invItems.length > 0) {
                return { online: invItems, source: 'invidious' };
            }
        } catch (err) {
            if (err && err.name === 'AbortError') throw err;
        }

        if (opts.allowBackendFallback !== false && typeof root.fetch === 'function') {
            const res = await root.fetch('/api/search?q=' + encodeURIComponent(q), {
                signal: opts.signal
            });
            if (!res.ok) throw new Error('Search HTTP ' + res.status);
            const data = await res.json();
            const list = (data && (data.online || data.results || data.tracks)) || [];
            return { online: list, source: 'backend', raw: data };
        }

        return { online: [], source: 'none' };
    }

    function _loadStreamCache() {
        try {
            if (typeof localStorage === 'undefined') return {};
            const raw = localStorage.getItem(STORAGE_STREAM_CACHE_KEY);
            if (!raw) return {};
            const parsed = _safeJsonParse(raw, {});
            return (parsed && typeof parsed === 'object') ? parsed : {};
        } catch (_) {
            return {};
        }
    }

    function _saveStreamCache(cache) {
        try {
            if (typeof localStorage === 'undefined') return;
            const now = Date.now();
            const entries = Object.entries(cache).filter(([, v]) => v && v.url && (now - Number(v.ts || 0)) < STREAM_CACHE_TTL_MS);
            if (entries.length > MAX_STREAM_CACHE_ENTRIES) {
                entries.sort((a, b) => Number(b[1].ts || 0) - Number(a[1].ts || 0));
                entries.length = MAX_STREAM_CACHE_ENTRIES;
            }
            const pruned = {};
            for (const [k, v] of entries) pruned[k] = v;
            localStorage.setItem(STORAGE_STREAM_CACHE_KEY, JSON.stringify(pruned));
        } catch (_) {}
    }

    function _getTrackCacheKey(trackOrId) {
        if (!trackOrId) return '';
        if (typeof trackOrId === 'string') return 'vid:' + trackOrId.trim();
        const vid = String(trackOrId.video_id || trackOrId.youtube_id || '').trim();
        if (vid) return 'vid:' + vid;
        if (trackOrId.id != null) return 'tid:' + String(trackOrId.id);
        const title = String(trackOrId.title || '').trim().toLowerCase();
        const artist = String(trackOrId.artist || '').trim().toLowerCase();
        return title ? `ta:${title}|${artist}` : '';
    }

    function getCachedStream(trackOrId) {
        const key = _getTrackCacheKey(trackOrId);
        if (!key) return null;
        const cache = _loadStreamCache();
        const hit = cache[key];
        if (!hit || !hit.url) return null;
        if ((Date.now() - Number(hit.ts || 0)) >= STREAM_CACHE_TTL_MS) {
            delete cache[key];
            _saveStreamCache(cache);
            return null;
        }
        return hit;
    }

    function clearCachedStream(trackOrId) {
        const cache = _loadStreamCache();
        let changed = false;
        if (!trackOrId) {
            _saveStreamCache({});
            return;
        }
        const key = _getTrackCacheKey(trackOrId);
        if (key && cache[key]) {
            delete cache[key];
            changed = true;
        }
        if (typeof trackOrId === 'object' && trackOrId.id != null) {
            const tidKey = 'tid:' + String(trackOrId.id);
            if (cache[tidKey]) {
                delete cache[tidKey];
                changed = true;
            }
        }
        if (changed) _saveStreamCache(cache);
    }

    function _scoreAudioFormat(mimeType, bitrate) {
        const mime = String(mimeType || '').toLowerCase();
        const bps = Number(bitrate) || 0;
        if (bps <= 0) return -1;
        let codecBonus = 0;
        if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('mp4a')) {
            codecBonus = 2000;
        } else if (mime.includes('opus') || mime.includes('webm')) {
            codecBonus = 1500;
        }
        // Prefer stable high bitrates (128k-320k), cap extreme outliers so codec stays meaningful
        const cappedBps = Math.min(bps, 320000);
        return codecBonus * 1000 + cappedBps;
    }

    function _upgradeHttpsIfNeeded(url) {
        let u = String(url || '').trim();
        if (!u || !/^https?:\/\//i.test(u)) return '';
        if (typeof root.location !== 'undefined' && root.location.protocol === 'https:' &&
            u.startsWith('http://') && !u.includes('127.0.0.1') && !u.includes('localhost')) {
            u = u.replace(/^http:\/\//i, 'https://');
        }
        return u;
    }

    function _pickBestPipedAudio(data) {
        const streams = Array.isArray(data && data.audioStreams) ? data.audioStreams : [];
        let best = null;
        let bestScore = -1;
        for (const s of streams) {
            if (!s || s.videoOnly) continue;
            const url = _upgradeHttpsIfNeeded(s.url);
            if (!url) continue;
            const mime = String(s.mimeType || s.format || '').toLowerCase();
            const bitrate = Number(s.bitrate) || 0;
            const score = _scoreAudioFormat(mime, bitrate);
            if (score > bestScore) {
                bestScore = score;
                best = { url, mimeType: mime, bitrate };
            }
        }
        return best;
    }

    function _pickBestInvidiousAudio(data) {
        const formats = Array.isArray(data && data.adaptiveFormats) ? data.adaptiveFormats : [];
        let best = null;
        let bestScore = -1;
        for (const f of formats) {
            if (!f) continue;
            const mime = String(f.type || '').toLowerCase();
            if (!mime.startsWith('audio/')) continue;
            const url = _upgradeHttpsIfNeeded(f.url);
            if (!url) continue;
            const bitrate = Number(f.bitrate) || 0;
            const score = _scoreAudioFormat(mime, bitrate);
            if (score > bestScore) {
                bestScore = score;
                best = { url, mimeType: mime, bitrate };
            }
        }
        return best;
    }

    async function _resolveVideoIdForTrack(track, options) {
        if (!track || typeof track !== 'object') return '';
        const direct = String(track.video_id || track.youtube_id || '').trim();
        if (direct) return direct;
        const q = `${track.title || ''} ${track.artist || ''}`.trim();
        if (!q) return '';
        try {
            const res = await search(q, Object.assign({}, options, { allowBackendFallback: false }));
            const list = res && Array.isArray(res.online) ? res.online : [];
            if (list.length === 0) return '';
            const targetTitle = String(track.title || '').trim().toLowerCase();
            const exact = list.find((item) => item && item.video_id && String(item.title || '').toLowerCase().includes(targetTitle));
            const chosen = exact || list[0];
            if (chosen && chosen.video_id) {
                track.video_id = chosen.video_id;
                return chosen.video_id;
            }
        } catch (_) {}
        return '';
    }

    async function resolveAudioStream(trackOrVideoId, options) {
        const opts = options || {};
        const isObj = trackOrVideoId && typeof trackOrVideoId === 'object';
        const track = isObj ? trackOrVideoId : null;

        if (!opts.bypassCache) {
            const cached = getCachedStream(trackOrVideoId);
            if (cached && cached.url) {
                if (track) {
                    track._lastClientInstance = cached.instance || '';
                    track._lastClientType = cached.source || '';
                }
                return cached;
            }
        }

        const videoId = isObj
            ? await _resolveVideoIdForTrack(track, opts)
            : String(trackOrVideoId || '').trim();

        if (!videoId) return null;

        const trackKey = _getTrackCacheKey(trackOrVideoId) || ('vid:' + videoId);
        const failedSet = opts.excludeInstances || _state.failedInstancesByTrack.get(trackKey) || new Set();

        const reqOpts = Object.assign({}, opts, { excludeInstances: failedSet });

        let resolved = await _requestWithFailover('piped', `/streams/${encodeURIComponent(videoId)}`, (data) => {
            return _pickBestPipedAudio(data);
        }, reqOpts);

        if (!resolved) {
            resolved = await _requestWithFailover('invidious', `/api/v1/videos/${encodeURIComponent(videoId)}`, (data) => {
                return _pickBestInvidiousAudio(data);
            }, reqOpts);
        }

        if (!resolved || !resolved.result || !resolved.result.url) {
            return null;
        }

        const entry = {
            url: resolved.result.url,
            mimeType: resolved.result.mimeType,
            bitrate: resolved.result.bitrate,
            videoId,
            source: resolved.type,
            instance: resolved.instance,
            ts: Date.now()
        };

        if (track) {
            track.video_id = videoId;
            track._lastClientInstance = resolved.instance;
            track._lastClientType = resolved.type;
        }

        const cache = _loadStreamCache();
        cache['vid:' + videoId] = entry;
        if (track && track.id != null) {
            cache['tid:' + String(track.id)] = entry;
        }
        _saveStreamCache(cache);

        return entry;
    }

    function reportStreamError(trackOrVideoId) {
        if (!trackOrVideoId) return;
        const isObj = typeof trackOrVideoId === 'object';
        const trackKey = _getTrackCacheKey(trackOrVideoId);
        const cached = getCachedStream(trackOrVideoId);
        const badInstance = (isObj && trackOrVideoId._lastClientInstance) || (cached && cached.instance) || '';
        const badType = (isObj && trackOrVideoId._lastClientType) || (cached && cached.source) || '';

        if (badInstance && badType) {
            _markInstanceFailed(badType, badInstance);
            if (trackKey) {
                let set = _state.failedInstancesByTrack.get(trackKey);
                if (!set) {
                    set = new Set();
                    _state.failedInstancesByTrack.set(trackKey, set);
                }
                set.add(badInstance);
            }
        }
        clearCachedStream(trackOrVideoId);
    }

    function clearTrackFailures(trackOrVideoId) {
        const trackKey = _getTrackCacheKey(trackOrVideoId);
        if (trackKey) _state.failedInstancesByTrack.delete(trackKey);
    }

    function hasHealthyFallback(trackOrVideoId) {
        const trackKey = _getTrackCacheKey(trackOrVideoId);
        const failed = (trackKey && _state.failedInstancesByTrack.get(trackKey)) || new Set();
        const now = Date.now();
        const hasPiped = _state.piped.some((x) => !failed.has(x.url) && x.healthy && x.cooldownUntil <= now);
        const hasInv = _state.invidious.some((x) => !failed.has(x.url) && x.healthy && x.cooldownUntil <= now);
        return hasPiped || hasInv;
    }

    function getPoolStatus() {
        return {
            piped: _state.piped.map((x) => Object.assign({}, x)),
            invidious: _state.invidious.map((x) => Object.assign({}, x))
        };
    }

    const PLATFORM_LABELS = {
        spotify: 'Spotify',
        youtube: 'YouTube / YT Music',
        jiosaavn: 'JioSaavn',
        amazon_music: 'Amazon Music',
        apple_music: 'Apple Music',
        gaana: 'Gaana',
        wynk: 'Wynk Music',
        soundcloud: 'SoundCloud',
        tidal: 'Tidal',
        deezer: 'Deezer',
        pandora: 'Pandora',
        napster: 'Napster'
    };

    const SUPPORTED_IMPORT_PLATFORMS = new Set(['spotify', 'youtube', 'jiosaavn']);

    function getPlatformDisplayName(kind) {
        return PLATFORM_LABELS[kind] || 'this music service';
    }

    function isSupportedImportPlatform(kind) {
        return SUPPORTED_IMPORT_PLATFORMS.has(kind);
    }

    function detectUrlType(rawUrl) {
        const s = String(rawUrl || '').trim();
        if (!s) return 'unknown';
        try {
            const u = new URL(s);
            if (!/^https?:$/i.test(u.protocol)) return 'unknown';
            const host = (u.hostname || '').toLowerCase();
            if (host === 'open.spotify.com' || host === 'spotify.com' || host.endsWith('.spotify.com')) {
                return 'spotify';
            }
            if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'music.youtube.com' || host === 'youtu.be' || host.endsWith('.youtube.com')) {
                return 'youtube';
            }
            if (host === 'jiosaavn.com' || host === 'www.jiosaavn.com' || host === 'saavn.com' || host.endsWith('.jiosaavn.com')) {
                return 'jiosaavn';
            }
            if (host.startsWith('music.amazon.') || host === 'amazon.com' || host.endsWith('.amazon.com')) {
                return 'amazon_music';
            }
            if (host === 'music.apple.com' || host.endsWith('.music.apple.com')) {
                return 'apple_music';
            }
            if (host === 'gaana.com' || host.endsWith('.gaana.com')) {
                return 'gaana';
            }
            if (host === 'wynk.in' || host.endsWith('.wynk.in')) {
                return 'wynk';
            }
            if (host === 'soundcloud.com' || host.endsWith('.soundcloud.com') || host === 'on.soundcloud.com') {
                return 'soundcloud';
            }
            if (host === 'tidal.com' || host.endsWith('.tidal.com')) {
                return 'tidal';
            }
            if (host === 'deezer.com' || host.endsWith('.deezer.com') || host === 'deezer.page.link') {
                return 'deezer';
            }
            if (host === 'pandora.com' || host.endsWith('.pandora.com')) {
                return 'pandora';
            }
            if (host === 'napster.com' || host.endsWith('.napster.com')) {
                return 'napster';
            }
        } catch (_) {}
        return 'unknown';
    }

    function formatImportError(err, statusCode, context) {
        const ctx = context || {};
        const code = String(ctx.errorCode || (err && err.error_code) || '').toLowerCase();
        const status = Number(statusCode || (err && err.status) || 0);
        const rawMsg = String((err && err.message) || err || '').toLowerCase();

        if (code === 'unsupported_platform' || ctx.unsupportedPlatform) {
            const pName = getPlatformDisplayName(ctx.platform || ctx.unsupportedPlatform);
            return `Direct link import for ${pName} isn't supported yet. You can still import this playlist by exporting it as a CSV or track list and using the 'From Text / CSV' tab.`;
        }
        if (code === 'invalid_url') {
            return 'Please paste a valid playlist link from Spotify, YouTube / YouTube Music, or JioSaavn.';
        }
        if (code === 'empty_text_input') {
            return 'Paste at least one song (e.g., Song Name - Artist) or upload a .csv / .txt file.';
        }
        if (code === 'invalid_file_type') {
            return 'Unsupported file format. Please upload a .csv or .txt file.';
        }
        if (code === 'no_tracks_parsed') {
            return "Couldn't read any songs from that file. Make sure each line has a song name (or standard CSV headers like Title, Artist).";
        }
        if (status === 401 || code === 'unauthorized') {
            return 'Please sign in to import playlists.';
        }
        if (code === 'private_or_unavailable' || /private|unavailable|deleted|region|geo|not found|does not exist/.test(rawMsg)) {
            return 'This playlist is private or unavailable. Make sure the playlist is set to Public and try again.';
        }
        if (code === 'empty_playlist' || /no songs|0 tracks|no tracks|empty playlist/.test(rawMsg)) {
            return 'No songs were found in this playlist. Check the link and try again.';
        }
        if (code === 'network_timeout' || (err && err.name === 'AbortError') ||
            /timeout|timed out|failed to fetch|networkerror|network error|load failed|offline|err_internet/.test(rawMsg) ||
            (typeof navigator !== 'undefined' && navigator.onLine === false)) {
            return 'Connection timed out. Please check your internet connection and try again.';
        }
        if (code === 'rate_limited' || code === 'service_busy' || status === 429 || status === 403 || status >= 500 ||
            /rate limit|too many|busy|temporarily/.test(rawMsg)) {
            return 'The music service is temporarily busy. Please wait a moment and try again.';
        }
        if (status === 400 || code === 'bad_request') {
            return 'Please paste a valid playlist link from Spotify, YouTube / YouTube Music, or JioSaavn.';
        }
        return "Couldn't import right now. Please check the link or try again in a moment.";
    }

    function _extractPlaylistIdFromUrl(rawUrl) {
        try {
            const u = new URL(String(rawUrl || '').trim());
            const listId = u.searchParams.get('list');
            if (listId) return listId.trim();
        } catch (_) {}
        return '';
    }

    async function extractYouTubePlaylist(rawUrl, options) {
        const playlistId = _extractPlaylistIdFromUrl(rawUrl);
        if (!playlistId) return null;
        const opts = options || {};

        let res = await _requestWithFailover('piped', `/playlists/${encodeURIComponent(playlistId)}`, (data) => {
            const list = Array.isArray(data && data.relatedStreams) ? data.relatedStreams : [];
            if (list.length === 0) return null;
            const tracks = [];
            for (const item of list) {
                if (!item) continue;
                const vid = _extractPipedVideoId(item.url || '');
                const title = String(item.title || '').trim();
                if (!title) continue;
                const durSec = Math.max(0, Math.floor(Number(item.duration) || 0));
                tracks.push({
                    title,
                    artist: String(item.uploaderName || '').trim(),
                    album: '',
                    duration: _formatDuration(durSec),
                    duration_sec: durSec,
                    cover_url: String(item.thumbnail || '').trim(),
                    video_id: vid,
                    source: 'piped'
                });
            }
            return tracks.length > 0 ? { playlistName: String(data.name || '').trim(), tracks } : null;
        }, opts);

        if (res && res.result) {
            return Object.assign({ source: 'piped' }, res.result);
        }

        res = await _requestWithFailover('invidious', `/api/v1/playlists/${encodeURIComponent(playlistId)}`, (data) => {
            const list = Array.isArray(data && data.videos) ? data.videos : [];
            if (list.length === 0) return null;
            const tracks = [];
            for (const item of list) {
                if (!item) continue;
                const vid = String(item.videoId || '').trim();
                const title = String(item.title || '').trim();
                if (!title) continue;
                const durSec = Math.max(0, Math.floor(Number(item.lengthSeconds) || 0));
                const thumbs = Array.isArray(item.videoThumbnails) ? item.videoThumbnails : [];
                const bestThumb = thumbs.find((t) => t && t.quality === 'medium') || thumbs[0];
                tracks.push({
                    title,
                    artist: String(item.author || '').trim(),
                    album: '',
                    duration: _formatDuration(durSec),
                    duration_sec: durSec,
                    cover_url: bestThumb && bestThumb.url ? String(bestThumb.url).trim() : '',
                    video_id: vid,
                    source: 'invidious'
                });
            }
            return tracks.length > 0 ? { playlistName: String(data.title || '').trim(), tracks } : null;
        }, opts);

        if (res && res.result) {
            return Object.assign({ source: 'invidious' }, res.result);
        }
        return null;
    }

    function cleanTrackQueryText(raw) {
        return String(raw || '')
            .replace(/[\(\[]\s*(official\s*(music\s*)?video|official\s*audio|lyric\s*video|lyrics?|audio|hd|4k|visualizer|full\s*song|remastered)\s*[\)\]]/gi, '')
            .replace(/^["']+|["']+$/g, '')
            .replace(/\s{2,}/g, ' ')
            .trim();
    }

    function _parseDelimitedRow(line, delimiter) {
        const sep = delimiter || ',';
        const cols = [];
        let cur = '';
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (ch === '"') {
                if (inQuotes && line[i + 1] === '"') {
                    cur += '"';
                    i++;
                } else {
                    inQuotes = !inQuotes;
                }
            } else if (ch === sep && !inQuotes) {
                cols.push(cur.trim());
                cur = '';
            } else {
                cur += ch;
            }
        }
        cols.push(cur.trim());
        return cols;
    }

    function parseTextOrCsv(rawText) {
        const stripped = String(rawText || '').replace(/^\uFEFF/, '');
        const lines = stripped.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
        if (lines.length === 0) return [];

        const firstLine = lines[0];
        const delimiter = (!firstLine.includes(',') && firstLine.includes('\t'))
            ? '\t'
            : ((!firstLine.includes(',') && (firstLine.match(/;/g) || []).length >= 1) ? ';' : ',');

        const firstCols = _parseDelimitedRow(firstLine, delimiter);
        const normHeader = (h) => h.replace(/^\uFEFF/, '').replace(/^["']|["']$/g, '').trim().toLowerCase();
        const titleHeaderRe = /^(track\s*name|track\s*title|title|song(\s*name|\s*title)?|name|track)$/;
        const artistHeaderRe = /^(artist(\s*name(\(s\))?|\(s\)|s)?|performer|channel)$/;
        const otherHeaderRe = /^(album(\s*name)?|duration|isrc|spotify\s*id|uri|track\s*uri|added\s*at|playlist)$/;

        const looksLikeCsvHeader = firstCols.length >= 2 && firstCols.some((c) => {
            const nh = normHeader(c);
            return titleHeaderRe.test(nh) || artistHeaderRe.test(nh) || otherHeaderRe.test(nh);
        });

        const items = [];
        if (looksLikeCsvHeader) {
            const lowerHeaders = firstCols.map(normHeader);
            let titleIdx = lowerHeaders.findIndex((h) => titleHeaderRe.test(h));
            let artistIdx = lowerHeaders.findIndex((h) => artistHeaderRe.test(h));
            if (titleIdx === -1) titleIdx = 0;
            if (artistIdx === -1) artistIdx = lowerHeaders.length > 1 && titleIdx !== 1 ? 1 : -1;

            for (let i = 1; i < lines.length; i++) {
                const cols = _parseDelimitedRow(lines[i], delimiter);
                const title = cleanTrackQueryText(cols[titleIdx] || '');
                const artist = artistIdx >= 0 ? cleanTrackQueryText(cols[artistIdx] || '') : '';
                if (!title) continue;
                items.push({
                    title,
                    artist,
                    rawQuery: artist ? `${title} ${artist}` : title
                });
            }
            return items;
        }

        for (const line of lines) {
            // Also support headerless 2-column CSV if line has delimiter and no " - " separator
            if (line.includes(delimiter) && !/\s[-–—]\s/.test(line)) {
                const cols = _parseDelimitedRow(line, delimiter);
                if (cols.length >= 2 && cols[0] && cols[1]) {
                    const title = cleanTrackQueryText(cols[0]);
                    const artist = cleanTrackQueryText(cols[1]);
                    if (title) {
                        items.push({ title, artist, rawQuery: artist ? `${title} ${artist}` : title });
                        continue;
                    }
                }
            }
            const sepMatch = line.match(/^(.+?)\s+[-–—]\s+(.+)$/);
            if (sepMatch) {
                const title = cleanTrackQueryText(sepMatch[1]);
                const artist = cleanTrackQueryText(sepMatch[2]);
                if (title) {
                    items.push({ title, artist, rawQuery: artist ? `${title} ${artist}` : title });
                }
            } else {
                const title = cleanTrackQueryText(line);
                if (title) {
                    items.push({ title, artist: '', rawQuery: title });
                }
            }
        }
        return items;
    }

    async function batchResolveTracks(items, options) {
        const list = Array.isArray(items) ? items : [];
        const opts = options || {};
        const concurrency = Math.max(1, Math.min(5, Number(opts.concurrency) || 3));
        const total = list.length;
        const results = new Array(total);
        let nextIndex = 0;
        let completed = 0;

        async function worker() {
            while (nextIndex < total) {
                if (opts.signal && opts.signal.aborted) return;
                const idx = nextIndex++;
                const item = list[idx];
                const q = item && (item.rawQuery || `${item.title || ''} ${item.artist || ''}`.trim());
                let resolved = {
                    title: item ? item.title : '',
                    artist: item ? (item.artist || '') : '',
                    album: '',
                    duration: '--:--',
                    duration_sec: 0,
                    cover_url: '',
                    video_id: '',
                    _matched: false
                };
                if (q) {
                    try {
                        const res = await search(q, { allowBackendFallback: true, signal: opts.signal });
                        const hit = res && Array.isArray(res.online) && res.online[0];
                        if (hit) {
                            resolved = {
                                title: item.title || hit.title || '',
                                artist: item.artist || hit.artist || '',
                                album: hit.album || '',
                                duration: hit.duration || '--:--',
                                duration_sec: hit.duration_sec || 0,
                                cover_url: hit.cover_url || '',
                                video_id: hit.video_id || '',
                                _matched: true
                            };
                        }
                    } catch (_) {}
                }
                results[idx] = resolved;
                completed++;
                if (typeof opts.onProgress === 'function') {
                    try { opts.onProgress({ completed, total, resolved, index: idx }); } catch (_) {}
                }
            }
        }

        const workers = [];
        for (let w = 0; w < Math.min(concurrency, total); w++) {
            workers.push(worker());
        }
        await Promise.all(workers);
        return results.filter(Boolean);
    }

    function init(options) {
        const opts = options || {};
        if (opts.configUrl) _state.configUrl = opts.configUrl;
        if (Array.isArray(opts.piped)) _mergeInstanceList('piped', opts.piped);
        if (Array.isArray(opts.invidious)) _mergeInstanceList('invidious', opts.invidious);

        const fresh = _loadPoolFromStorage();
        _state.initialized = true;

        // Run parallel health check on startup (always refresh if cache is stale or none healthy)
        const anyHealthy = _state.piped.some((x) => x.healthy) || _state.invidious.some((x) => x.healthy);
        if (!fresh || !anyHealthy || opts.forceHealthCheck) {
            checkHealth({ force: true, configUrl: opts.configUrl }).catch(() => {});
        }
    }

    const api = {
        init,
        checkHealth,
        refreshInstanceList,
        search,
        searchPiped,
        searchInvidious,
        resolveAudioStream,
        getCachedStream,
        clearCachedStream,
        reportStreamError,
        clearTrackFailures,
        hasHealthyFallback,
        getPoolStatus,
        detectUrlType,
        getPlatformDisplayName,
        isSupportedImportPlatform,
        formatImportError,
        extractYouTubePlaylist,
        cleanTrackQueryText,
        parseTextOrCsv,
        batchResolveTracks,
        DEFAULT_PIPED_INSTANCES: DEFAULT_PIPED_INSTANCES.slice(),
        DEFAULT_INVIDIOUS_INSTANCES: DEFAULT_INVIDIOUS_INSTANCES.slice()
    };

    root.ClientAudioEngine = api;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }

    // Auto-initialize on startup when running in browser
    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => init(), { once: true });
        } else {
            setTimeout(() => init(), 0);
        }
    }
})(typeof window !== 'undefined' ? window : globalThis);
