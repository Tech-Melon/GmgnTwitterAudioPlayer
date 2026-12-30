(function () {
    if (window.__GMGN_AUDIO_INJECT_ACTIVE === true) return;
    window.__GMGN_AUDIO_INJECT_ACTIVE = true;
    const injectionGeneration = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    window.__GMGN_AUDIO_INJECT_GENERATION = injectionGeneration;
    window.__GMGN_DEBUG_LOGGING = false;
    const debugLog = (...args) => {
        if (window.__GMGN_DEBUG_LOGGING === true) console.log(...args);
    };

    debugLog(`🚀 [GMGN 盯盘伴侣] Inject.js 已启动 (轻量过滤版)`);

    // 🛡️ 幂等保护：扩展热更新时 inject.js 会被多次注入
    // 必须始终使用真正的原生 WebSocket，而不是上一次注入留下的代理
    if (!window.__GMGN_ORIGINAL_WS) {
        window.__GMGN_ORIGINAL_WS = window.WebSocket;
    }
    const OriginalWebSocket = window.__GMGN_ORIGINAL_WS;

    const TWITTER_CHANNEL = 'twitter_user_monitor_basic';
    const WALLET_CHANNEL = 'following_wallet_activity';
    const PROTECTED_CHANNELS = new Set([TWITTER_CHANNEL, WALLET_CHANNEL]);

    // ════════════════════════════════════════════════════════
    // 🫀 WSS 保活与健康监测
    // 后台标签页定时器被 Chrome 强节流（1 次/分钟），GMGN 页面自身的
    // 心跳会失效导致服务端断线（推特/钱包推送时断时续直至全停）。
    // 扩展消息不受节流：SW 每 ~10s 触发 GMGN_WS_KEEPALIVE。
    // 仅当该连接超过 KEEPALIVE_IDLE_MS 无页面出站时才代发心跳，
    // 避免与 GMGN 自带心跳撞车、抬高右下角延迟检测。
    // ════════════════════════════════════════════════════════
    const monitoredSockets = new Set();
    const WS_DISCONNECT_ALERT_MS = 60000;  // 无存活推送连接超过 1 分钟判定异常
    const WS_SILENT_ALERT_MS = 90000;      // 连接看似存活但 90s 无任何帧判定僵死
    const KEEPALIVE_IDLE_MS = 12000;       // 覆盖主通道 5s / 账号通道 10s 心跳
    // 健康监测只看「监控路由」连接（承载推特/钱包订阅的那条，目前是 v2/ws）。
    // trs_ws 等行情连接每秒上百帧，若计入会掩盖 v2/ws 已僵死的情况。
    const wsHealth = {
        everRoute: false,
        lastRouteOpenAt: 0,
        lastFrameAt: 0,
        unhealthy: false
    };

    /** 标记该 socket 需要代发心跳（页面在上面发过协议帧，或收到过心跳回包） */
    function markSocketKeepaliveEligible(ws) {
        ws.__gmgnKeepaliveEligible = true;
    }

    /** 标记该 socket 为监控路由：页面在上面订阅了推特/钱包频道，或收到过这两个频道的帧 */
    function markSocketMonitorRoute(ws) {
        if (ws.__gmgnMonitorRoute) return;
        ws.__gmgnMonitorRoute = true;
        ws.__gmgnKeepaliveEligible = true;
        const now = Date.now();
        wsHealth.everRoute = true;
        if (!wsHealth.lastRouteOpenAt) wsHealth.lastRouteOpenAt = now;
        if (!wsHealth.lastFrameAt) wsHealth.lastFrameAt = now;
        debugLog('🧭 [GMGN 盯盘伴侣 - Inject] 推特/钱包推送走这条连接:', String(ws.url || '').split('?')[0]);
    }

    // 与 GMGN 页面当前心跳同格式（2026-12 实测 v2/ws、rrs_ws）：
    // ↑ {"action":"heartbeat","client_ts":..,"srv_ts":..}  ↓ {"channel":"heartbeat",...}
    // 旧格式 {channel:'ping',data:{client_ts}} 服务端仍回包但 client_ts=0，不再使用。
    function buildKeepaliveFrame() {
        const now = Date.now();
        return JSON.stringify({ action: 'heartbeat', client_ts: now, srv_ts: now });
    }

    function isHeartbeatReplyFrame(frameChannel, raw) {
        if (frameChannel !== null) return frameChannel === 'heartbeat' || frameChannel === 'pong';
        return raw.indexOf('"channel":"heartbeat"') !== -1 || raw.indexOf('"channel":"pong"') !== -1;
    }

    window.addEventListener('GMGN_WS_KEEPALIVE', function () {
        if (window.__GMGN_AUDIO_INJECT_GENERATION !== injectionGeneration) return;
        const now = Date.now();
        let openRoute = 0;
        monitoredSockets.forEach(function (ws) {
            if (ws.readyState === 1 && ws.__gmgnKeepaliveEligible) {
                if (ws.__gmgnMonitorRoute) openRoute += 1;
                const lastPageSendAt = ws.__gmgnLastPageSendAt || 0;
                if (lastPageSendAt && (now - lastPageSendAt) < KEEPALIVE_IDLE_MS) return;
                try {
                    if (ws.__gmgnOriginalSend) ws.__gmgnOriginalSend(buildKeepaliveFrame());
                } catch (e) {
                    // 心跳失败不影响页面自身逻辑
                }
            } else if (ws.readyState === 3) {
                monitoredSockets.delete(ws);
            }
        });
        if (openRoute > 0) wsHealth.lastRouteOpenAt = now;

        const disconnectedTooLong = openRoute === 0
            && wsHealth.lastRouteOpenAt > 0
            && (now - wsHealth.lastRouteOpenAt) > WS_DISCONNECT_ALERT_MS;
        const silentTooLong = openRoute > 0
            && wsHealth.lastFrameAt > 0
            && (now - wsHealth.lastFrameAt) > WS_SILENT_ALERT_MS;
        // 推特/钱包改由 SharedWorker 送达时（GMGN 新版 / 主线程↔Worker 切换），页面连接断开不算异常；
        // Worker 内的连接由 GMGN 自己重连，这里无法也无需判定
        const workerRouteActive = transportStats.lastWorkerMonitorAt > 0
            && (now - transportStats.lastWorkerMonitorAt) < WS_SILENT_ALERT_MS * 10;
        const unhealthy = wsHealth.everRoute && !workerRouteActive && (disconnectedTooLong || silentTooLong);
        if (unhealthy !== wsHealth.unhealthy) {
            wsHealth.unhealthy = unhealthy;
            window.dispatchEvent(new CustomEvent('GMGN_WS_STATUS', {
                detail: { healthy: !unhealthy }
            }));
            debugLog(`🩺 [GMGN 盯盘伴侣 - Inject] 推送连接状态: ${unhealthy ? '异常' : '恢复'}`);
        }
    });

    // 钱包播报必需字段：丢弃头像/URL/无关数值，降低 CustomEvent 克隆成本
    const WALLET_KEEP_KEYS = [
        's', 'n', 'cnt', 'm', 'h', 'bs', 'ba', 'a',
        'cu', 'au', 'pu', 'bts', 'bct', 'ts', 'ooc',
        'id', 'si', 'nm'
    ];

    function hashWsPayload(value) {
        let hash = 2166136261;
        for (let i = 0; i < value.length; i++) {
            hash ^= value.charCodeAt(i);
            hash = Math.imul(hash, 16777619);
        }
        return (hash >>> 0).toString(36);
    }

    window.__GMGN_AUDIO_ENABLED = true;
    window.__GMGN_ENABLE_TWITTER = true;
    window.__GMGN_ENABLE_WALLET = true;
    window.__GMGN_ENABLE_GMGN = true;
    window.__GMGN_WS_BLOCKLIST = window.__GMGN_WS_BLOCKLIST instanceof Set
        ? window.__GMGN_WS_BLOCKLIST
        : new Set();

    // 轻量过滤状态（由 content 同步）。ready=false 时不做字典/链过滤，避免启动窗口漏报。
    window.__GMGN_FILTER = {
        ready: false,
        roleKnown: false,
        isProcessor: false,
        master: true,
        twitter: true,
        wallet: true,
        walletChains: null,
        blockedTokens: new Set(),
        walletAddrs: null
    };

    window.addEventListener('GMGN_AUDIO_TOGGLE', function (e) {
        window.__GMGN_AUDIO_ENABLED = !!(e.detail && e.detail.enabled);
    });

    window.addEventListener('GMGN_DEBUG_TOGGLE', function (e) {
        window.__GMGN_DEBUG_LOGGING = !!(e.detail && e.detail.enabled);
    });

    window.addEventListener('GMGN_CHANNEL_TOGGLE', function (e) {
        const d = e.detail || {};
        if (typeof d.master === 'boolean') window.__GMGN_AUDIO_ENABLED = d.master;
        if (typeof d.twitter === 'boolean') window.__GMGN_ENABLE_TWITTER = d.twitter;
        if (typeof d.wallet === 'boolean') window.__GMGN_ENABLE_WALLET = d.wallet;
        if (typeof d.gmgn === 'boolean') window.__GMGN_ENABLE_GMGN = d.gmgn;
        const filter = window.__GMGN_FILTER;
        if (filter) {
            if (typeof d.master === 'boolean') filter.master = d.master;
            if (typeof d.twitter === 'boolean') filter.twitter = d.twitter;
            if (typeof d.wallet === 'boolean') filter.wallet = d.wallet;
            if (typeof d.gmgn === 'boolean') filter.gmgn = d.gmgn;
        }
        debugLog('🎚️ [GMGN 盯盘伴侣 - Inject] 通道开关:', {
            master: window.__GMGN_AUDIO_ENABLED,
            twitter: window.__GMGN_ENABLE_TWITTER,
            wallet: window.__GMGN_ENABLE_WALLET
        });
    });

    window.addEventListener('GMGN_WS_BLOCKLIST', function (e) {
        const channels = (e.detail && Array.isArray(e.detail.channels)) ? e.detail.channels : [];
        const next = new Set();
        channels.forEach((ch) => {
            if (typeof ch !== 'string') return;
            const name = ch.trim();
            if (!name || PROTECTED_CHANNELS.has(name)) return;
            next.add(name);
        });
        window.__GMGN_WS_BLOCKLIST = next;
        debugLog(`🛡️ [GMGN 盯盘伴侣 - Inject] WSS 屏蔽列表已更新 (${next.size}):`, Array.from(next));
    });

    window.addEventListener('GMGN_FILTER_SYNC', function (e) {
        const d = e.detail || {};
        const nextChains = Array.isArray(d.walletChains)
            ? new Set(d.walletChains.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean))
            : null;
        const nextBlocked = new Set(
            (Array.isArray(d.blockedTokens) ? d.blockedTokens : [])
                .map((t) => String(t || '').trim().toLowerCase())
                .filter(Boolean)
        );
        const nextAddrs = Array.isArray(d.walletAddrs)
            ? new Set(d.walletAddrs.map((a) => String(a || '').trim().toLowerCase()).filter(Boolean))
            : null;
        window.__GMGN_FILTER = {
            ready: d.ready !== false,
            roleKnown: d.roleKnown === true,
            isProcessor: d.isProcessor === true,
            master: d.master !== false,
            twitter: d.twitter !== false,
            wallet: d.wallet !== false,
            gmgn: d.gmgn !== false,
            debot: d.debot === true,
            walletChains: nextChains && nextChains.size > 0 ? nextChains : null,
            blockedTokens: nextBlocked,
            walletAddrs: nextAddrs && nextAddrs.size > 0 ? nextAddrs : null
        };
        if (typeof d.master === 'boolean') window.__GMGN_AUDIO_ENABLED = d.master;
        if (typeof d.twitter === 'boolean') window.__GMGN_ENABLE_TWITTER = d.twitter;
        if (typeof d.wallet === 'boolean') window.__GMGN_ENABLE_WALLET = d.wallet;
        if (typeof d.gmgn === 'boolean') window.__GMGN_ENABLE_GMGN = d.gmgn;
        debugLog('🎛️ [GMGN 盯盘伴侣 - Inject] 过滤状态同步:', {
            isProcessor: window.__GMGN_FILTER.isProcessor,
            chains: window.__GMGN_FILTER.walletChains ? window.__GMGN_FILTER.walletChains.size : 0,
            blocked: window.__GMGN_FILTER.blockedTokens.size,
            wallets: window.__GMGN_FILTER.walletAddrs ? window.__GMGN_FILTER.walletAddrs.size : 0
        });
    });

    function isGmgnMonitorWsUrl(url) {
        if (!url || typeof url !== 'string') return false;
        try {
            const parsed = new URL(url);
            if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return false;
            const host = String(parsed.hostname || '').toLowerCase();
            return host === 'ws.gmgn.ai'
                || host === 'gmgn.ai'
                || host.endsWith('.gmgn.ai');
        } catch (error) {
            const lower = url.toLowerCase();
            return lower.includes('gmgn.ai') && (lower.includes('/ws') || lower.includes('ws.'));
        }
    }

    function slimWalletItem(item) {
        if (!item || typeof item !== 'object') return null;
        const slim = {};
        for (let i = 0; i < WALLET_KEEP_KEYS.length; i++) {
            const key = WALLET_KEEP_KEYS[i];
            const value = item[key];
            if (value === undefined || value === null || value === '') continue;
            slim[key] = value;
        }
        return slim.s ? slim : null;
    }

    function normalizeChainId(chain) {
        const normalized = String(chain || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
        if (normalized === 'solana') return 'sol';
        if (normalized === 'ethereum') return 'eth';
        if (normalized === 'binance' || normalized === 'binancesmartchain') return 'bsc';
        return normalized;
    }

    function shouldDropWalletItem(item) {
        if (!item || (item.s !== 'buy' && item.s !== 'sell')) return true;
        const filter = window.__GMGN_FILTER;
        if (!filter || filter.ready !== true) return false;

        if (filter.walletChains) {
            const chain = normalizeChainId(item.n);
            if (!chain || !filter.walletChains.has(chain)) return true;
        }
        if (filter.blockedTokens && filter.blockedTokens.size > 0) {
            const token = String(item.bs || '').trim().toLowerCase();
            if (token && filter.blockedTokens.has(token)) return true;
        }
        if (filter.walletAddrs) {
            const maker = String(item.m || '').trim().toLowerCase();
            if (!maker || !filter.walletAddrs.has(maker)) return true;
        }
        return false;
    }

    /**
     * 解析 subscribe 消息中的 channel 名
     * 兼容：纯 JSON / 前缀数字帧 / Socket.IO 风格
     */
    function extractSubscribeChannel(raw) {
        if (typeof raw !== 'string' || raw.length === 0) return null;
        if (raw.indexOf('subscribe') === -1) return null;

        try {
            let payloadStr = raw.replace(/^\d+/, '');
            if (!payloadStr) return null;
            let parsed = JSON.parse(payloadStr);
            if (Array.isArray(parsed) && parsed.length >= 2) parsed = parsed[1];
            if (typeof parsed === 'string') parsed = JSON.parse(parsed);
            if (parsed && parsed.action === 'subscribe' && typeof parsed.channel === 'string') {
                return parsed.channel;
            }
        } catch (e) {
            // 非 JSON 或解析失败：不拦截
        }
        return null;
    }

    const FRAME_CHANNEL_PREFIX = '{"channel":"';

    /**
     * GMGN rrs_ws 帧固定以 {"channel":"xxx" 开头（实测 100%）。
     * 命中前缀时 O(1) 读出频道名，避免对 ~100KB 的 gmgn_go_hot_searches_update 帧做全文 includes。
     * 返回 null 表示非标准格式，调用方回退到全文匹配。
     */
    function readFrameChannel(raw) {
        if (raw.charCodeAt(0) !== 123 || !raw.startsWith(FRAME_CHANNEL_PREFIX)) return null;
        const end = raw.indexOf('"', FRAME_CHANNEL_PREFIX.length);
        if (end === -1 || end - FRAME_CHANNEL_PREFIX.length > 96) return null;
        return raw.slice(FRAME_CHANNEL_PREFIX.length, end);
    }

    // 同一条推文 GMGN 会连推两帧（精简帧 + 带 si/su/sc 的补全帧，间隔 ~2-700ms，事件 UUID i 相同）。
    // Tab 内按 i 去重，补全帧不再进入 content / 协调链。
    const TWITTER_SEEN_TTL_MS = 2 * 60 * 1000;
    const TWITTER_SEEN_MAX = 1000;
    const recentTwitterKeys = new Map();

    function readTwitterItemKey(item) {
        if (!item || typeof item !== 'object') return '';
        const api = window.GmgnTwitterEvent;
        if (api && typeof api.readStableId === 'function') return api.readStableId(item);
        const value = item.i || item.ti || item.id;
        return value === undefined || value === null ? '' : String(value);
    }

    function claimTwitterItem(item, now) {
        const key = readTwitterItemKey(item);
        if (!key) return true;
        const seenAt = recentTwitterKeys.get(key);
        if (seenAt !== undefined && now - seenAt < TWITTER_SEEN_TTL_MS) return false;
        recentTwitterKeys.set(key, now);
        if (recentTwitterKeys.size > TWITTER_SEEN_MAX) {
            for (const [oldKey, ts] of recentTwitterKeys) {
                if (recentTwitterKeys.size <= TWITTER_SEEN_MAX && now - ts < TWITTER_SEEN_TTL_MS) break;
                recentTwitterKeys.delete(oldKey);
            }
        }
        return true;
    }

    function looksLikeWalletTrade(raw) {
        // 快速路径：未出现 buy/sell 字面量则无需 JSON.parse
        return raw.indexOf('"s":"buy"') !== -1
            || raw.indexOf('"s":"sell"') !== -1
            || raw.indexOf('"s": "buy"') !== -1
            || raw.indexOf('"s": "sell"') !== -1
            || raw.indexOf('"side":"buy"') !== -1
            || raw.indexOf('"side":"sell"') !== -1;
    }

    function sniffMonitorChannel(raw) {
        if (raw.includes(TWITTER_CHANNEL)) return TWITTER_CHANNEL;
        if (raw.includes(WALLET_CHANNEL)) return WALLET_CHANNEL;
        return null;
    }

    function isMonitorChannelEnabled(channel) {
        if (!window.__GMGN_AUDIO_ENABLED || window.__GMGN_ENABLE_GMGN === false) return false;
        if (channel === TWITTER_CHANNEL) return window.__GMGN_ENABLE_TWITTER !== false;
        if (channel === WALLET_CHANNEL) return window.__GMGN_ENABLE_WALLET !== false;
        return false;
    }

    /** 解析监控频道帧，返回 data 数组；兼容纯 JSON / 数字前缀帧 / Socket.IO 数组帧 */
    function parseFrameData(raw, prefixed, channel) {
        try {
            const payloadStr = prefixed ? raw : raw.replace(/^\d+/, '');
            if (!payloadStr) return null;
            let parsed = JSON.parse(payloadStr);
            if (Array.isArray(parsed) && parsed.length >= 2) parsed = parsed[1];
            if (typeof parsed === 'string') parsed = JSON.parse(parsed);
            if (parsed && parsed.channel === channel && Array.isArray(parsed.data)) return parsed.data;
        } catch (error) {
            console.error('❌ [GMGN 盯盘伴侣 - Inject] 数据解析异常:', error);
        }
        return null;
    }

    function dispatchTwitterItems(items, receivedAt) {
        const freshItems = items.filter((tweetData) => (
            tweetData && claimTwitterItem(tweetData, receivedAt)
        ));
        if (freshItems.length === 0) return;
        const api = window.GmgnTwitterEvent;
        const triggersMap = new Map();
        freshItems.forEach((tweetData) => {
            if (!tweetData.u || !tweetData.u.s) return;
            const twitterId = api && typeof api.normalizeHandle === 'function'
                ? api.normalizeHandle(tweetData.u.s)
                : String(tweetData.u.s).trim().replace(/^@+/, '').toLowerCase();
            if (!twitterId) return;
            triggersMap.set(twitterId, {
                actionType: tweetData.tw || 'unknown',
                displayName: tweetData.u.n || twitterId
            });
        });
        if (triggersMap.size === 0) return;
        const triggersArray = Array.from(triggersMap).map(([id, data]) => ({
            id,
            tw: data.actionType,
            name: data.displayName
        }));
        window.dispatchEvent(new CustomEvent('TWITTER_WS_MSG_RECEIVED', {
            detail: {
                triggers: triggersArray,
                eventId: api
                    ? api.buildEventId(freshItems)
                    : `twitter_${hashWsPayload(JSON.stringify(freshItems))}`,
                semanticKey: api
                    ? api.buildSemanticKey(triggersArray)
                    : `twitter_semantic_${hashWsPayload(JSON.stringify(triggersArray))}`
            }
        }));
    }

    function dispatchWalletItems(items, receivedAt) {
        items.forEach((rawItem) => {
            const item = normalizeWalletItem(rawItem);
            if (shouldDropWalletItem(item)) return;
            const slim = slimWalletItem(item);
            if (!slim) return;
            window.dispatchEvent(new CustomEvent('GMGN_WALLET_MSG', {
                detail: {
                    __gmgnWalletEnvelope: true,
                    item: slim,
                    wssReceivedAt: receivedAt
                }
            }));
        });
    }

    /**
     * 推特/钱包数据统一入口：WebSocket 帧与 SharedWorker 端口消息都走这里。
     * 每个 Tab 都上报（规则过滤后的少量事件），由 SW 协调器按 eventId 去重，
     * 播放 Tab 卡住/冻结/订阅的链不同也不会整体漏播。
     */
    function processMonitorData(channel, data, receivedAt, transport) {
        const counter = transport === 'worker' ? transportStats.workerFrames : transportStats.wsFrames;
        const key = channel === TWITTER_CHANNEL ? 'twitter' : 'wallet';
        counter[key] += 1;
        transportStats.lastMonitorFrameAt = receivedAt;
        if (transport === 'worker') transportStats.lastWorkerMonitorAt = receivedAt;
        if (channel === TWITTER_CHANNEL) dispatchTwitterItems(data, receivedAt);
        else if (channel === WALLET_CHANNEL) dispatchWalletItems(data, receivedAt);
    }

    // 用户排障：GMGN 页面 Console 执行 __GMGN_AUDIO_DIAG() 查看推送走哪条路由、各收到多少帧
    const transportStats = {
        wsFrames: { twitter: 0, wallet: 0 },
        workerFrames: { twitter: 0, wallet: 0 },
        workerChannels: {},
        workerSamples: {},
        tappedWorkers: [],
        lastMonitorFrameAt: 0,
        lastWorkerMonitorAt: 0
    };
    window.__GMGN_AUDIO_DIAG = function () {
        const sockets = [];
        monitoredSockets.forEach((ws) => {
            sockets.push({
                url: String(ws.url || '').split('?')[0],
                readyState: ws.readyState,
                monitorRoute: ws.__gmgnMonitorRoute === true,
                keepalive: ws.__gmgnKeepaliveEligible === true
            });
        });
        const now = Date.now();
        return {
            generation: injectionGeneration,
            sockets,
            wsFrames: { ...transportStats.wsFrames },
            workerFrames: { ...transportStats.workerFrames },
            workerChannels: { ...transportStats.workerChannels },
            workerSamples: { ...transportStats.workerSamples },
            tappedWorkers: transportStats.tappedWorkers.slice(),
            lastMonitorFrameAgoMs: transportStats.lastMonitorFrameAt ? now - transportStats.lastMonitorFrameAt : null,
            lastRouteFrameAgoMs: wsHealth.lastFrameAt ? now - wsHealth.lastFrameAt : null,
            pushHealthy: !wsHealth.unhealthy,
            enabled: {
                master: window.__GMGN_AUDIO_ENABLED,
                gmgn: window.__GMGN_ENABLE_GMGN,
                twitter: window.__GMGN_ENABLE_TWITTER,
                wallet: window.__GMGN_ENABLE_WALLET
            },
            filterReady: !!(window.__GMGN_FILTER && window.__GMGN_FILTER.ready),
            isProcessor: !!(window.__GMGN_FILTER && window.__GMGN_FILTER.isProcessor)
        };
    };

    window.WebSocket = function (url, protocols) {
        const monitorThisSocket = isGmgnMonitorWsUrl(url);
        if (monitorThisSocket) {
            debugLog(`🔗 [GMGN 盯盘伴侣 - Inject] 捕获 GMGN WebSocket:`, url);
        }
        const ws = protocols !== undefined
            ? new OriginalWebSocket(url, protocols)
            : new OriginalWebSocket(url);

        // 非 GMGN 业务 WS（Intercom 等）：不挂监听、不改 send
        if (!monitorThisSocket) return ws;

        const originalSend = ws.send.bind(ws);
        ws.__gmgnOriginalSend = originalSend;
        monitoredSockets.add(ws);
        ws.addEventListener('close', function () {
            monitoredSockets.delete(ws);
        });
        ws.send = function (data) {
            const channel = extractSubscribeChannel(data);
            if (channel && window.__GMGN_WS_BLOCKLIST && window.__GMGN_WS_BLOCKLIST.has(channel)) {
                debugLog(`🚫 [GMGN 盯盘伴侣 - Inject] 已拦截 WSS 订阅: ${channel}`);
                return;
            }
            // 页面在这条连接上订阅推特/钱包 → 记为监控路由
            if (channel && PROTECTED_CHANNELS.has(channel)) markSocketMonitorRoute(ws);
            // 页面发出 subscribe/heartbeat 协议帧 → 该 socket 需要代发心跳。
            // lastPageSendAt 只记页面出站（本包装器），代发走 originalSend 不会更新。
            if (typeof data === 'string' && data.indexOf('"action":') !== -1) {
                ws.__gmgnLastPageSendAt = Date.now();
                markSocketKeepaliveEligible(ws);
            }
            return originalSend(data);
        };

        ws.addEventListener('message', function (event) {
            if (window.__GMGN_AUDIO_INJECT_GENERATION !== injectionGeneration) return;
            const raw = event.data;
            if (typeof raw !== 'string') return;
            const receivedAt = Date.now();
            // 前缀命中时 O(1) 读出频道名；非标准帧才回退全文匹配
            const frameChannel = readFrameChannel(raw);
            const channel = frameChannel !== null ? frameChannel : sniffMonitorChannel(raw);
            const monitored = channel !== null && PROTECTED_CHANNELS.has(channel);
            // 健康记录须先于任何开关过滤：即便播报被关闭也要维持保活监测
            if (monitored) markSocketMonitorRoute(ws);
            else if (!ws.__gmgnKeepaliveEligible && isHeartbeatReplyFrame(frameChannel, raw)) {
                markSocketKeepaliveEligible(ws);
            }
            if (ws.__gmgnMonitorRoute) wsHealth.lastFrameAt = receivedAt;
            // 其它频道（行情/翻译/热搜，占绝大多数）到此为止，不做任何解析
            if (!monitored || !isMonitorChannelEnabled(channel)) return;
            if (channel === WALLET_CHANNEL && !looksLikeWalletTrade(raw)) return;
            const data = parseFrameData(raw, frameChannel !== null, channel);
            if (data) processMonitorData(channel, data, receivedAt, 'ws');
        });

        return ws;
    };
    window.WebSocket.prototype = OriginalWebSocket.prototype;
    ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach((k) => {
        try {
            window.WebSocket[k] = OriginalWebSocket[k];
        } catch (e) { /* ignore */ }
    });

    // ════════════════════════════════════════════════════════
    // 🧩 SharedWorker 兼容（只读旁听，不改 GMGN 行为）
    // GMGN 默认把部分 WS 放进 SharedWorker（行情/公共频道在 domain-workers，
    // 战壕在 workers/gmgn.*.js），降级时又回到页面主线程。2026-12 实测推特/钱包
    // 仍在页面 v2/ws；这里预先旁听 GMGN Worker 的 port，若以后这两个频道
    // 挪进 Worker 也能照常播报（两条路由同时到达时由 Tab 内 + SW 去重）。
    // 只在 port 上额外挂一个 message 监听：不调 start()、不改 postMessage、
    // 不碰 MessagePort / Object 原型。
    // ════════════════════════════════════════════════════════
    function isGmgnWorkerUrl(scriptURL) {
        try {
            const parsed = new URL(String(scriptURL), location.href);
            const host = String(parsed.hostname || '').toLowerCase();
            if (host !== 'gmgn.ai' && !host.endsWith('.gmgn.ai')) return false;
            return parsed.pathname.indexOf('/workers/') !== -1
                || parsed.pathname.indexOf('/domain-workers/') !== -1;
        } catch (error) {
            return false;
        }
    }

    /**
     * Worker → 页面消息里取出推特/钱包数据：
     * - domain-workers：{ k:'app', m:{ type:'ws.data', channel, payload:[...] } }
     * - gmgn 插件 Worker：{ type:'message', pluginName, res:{ channel, data:[...] } }
     */
    function readWorkerFrame(message) {
        if (!message || typeof message !== 'object') return null;
        let channel = null;
        let data = null;
        const m = message.m;
        if (message.k === 'app' && m && m.type === 'ws.data') {
            channel = m.channel;
            data = m.payload;
        } else if (message.k === 'app' && m && m.type === 'xm.panelDelta') {
            channel = TWITTER_CHANNEL;
            data = readXMonitorPanelEvents(m.delta);
        } else if (message.type === 'message' && message.res && typeof message.res === 'object') {
            channel = message.res.channel;
            data = message.res.data;
        }
        if (!PROTECTED_CHANNELS.has(channel) || !Array.isArray(data) || data.length === 0) return null;
        return { channel, data };
    }

    // domain-worker（user-service）下发的是解码后的长字段名，映射回 v2/ws 原始短字段，
    // 后续过滤、事件 ID、播报逻辑与主线程模式完全一致（多 Tab 混用两种模式也能互相去重）
    const WALLET_LONG_TO_SHORT = {
        side: 's',
        chain: 'n',
        commitment: 'cnt',
        maker: 'm',
        transaction_hash: 'h',
        base_symbol: 'bs',
        base_address: 'ba',
        token_address: 'a',
        cost_usd: 'cu',
        amount_usd: 'au',
        price_usd: 'pu',
        base_total_supply: 'bts',
        token_create_time: 'bct',
        timestamp: 'ts',
        is_open_or_close: 'ooc',
        nick_name: 'nm',
        seq_index: 'si'
    };
    const WALLET_LONG_KEYS = Object.keys(WALLET_LONG_TO_SHORT);

    function normalizeWalletItem(item) {
        if (!item || typeof item !== 'object' || item.s !== undefined || item.side === undefined) return item;
        const short = {};
        for (let i = 0; i < WALLET_LONG_KEYS.length; i++) {
            const longKey = WALLET_LONG_KEYS[i];
            if (item[longKey] !== undefined) short[WALLET_LONG_TO_SHORT[longKey]] = item[longKey];
        }
        if (item.id !== undefined) short.id = item.id;
        if (item.si !== undefined) short.si = item.si;
        return short;
    }

    // x-monitor-service 在 Worker 里消化推特推送，只把面板增量（xm.panelDelta）发给页面。
    // full=true 是面板首屏/重连快照（含历史），不播；只取「我的」(user_tags 含 user) 且
    // 足够新的条目，避免条目后续更新（补全/翻译）在 SW 去重窗口过后被重播。
    const X_MONITOR_FRESH_MS = 90 * 1000;

    function readXMonitorPanelEvents(delta) {
        if (!delta || typeof delta !== 'object' || delta.full === true || !Array.isArray(delta.upserts)) return null;
        const now = Date.now();
        const items = [];
        for (let i = 0; i < delta.upserts.length; i++) {
            const upsert = delta.upserts[i];
            const event = upsert && upsert.event;
            if (!event || typeof event !== 'object') continue;
            if (!Array.isArray(event.user_tags) || event.user_tags.indexOf('user') === -1) continue;
            // 实测为毫秒字符串；万一改成秒级也按秒换算，避免全部被当成过期
            let ts = Number(event.tw_timestamp);
            if (Number.isFinite(ts) && ts > 0 && ts < 1e12) ts *= 1000;
            if (Number.isFinite(ts) && ts > 0 && now - ts > X_MONITOR_FRESH_MS) continue;
            const user = event.user && typeof event.user === 'object' ? event.user : {};
            if (!user.screen_name) continue;
            items.push({
                i: event.id,
                ti: event.tweet_id,
                tw: event.tw_type,
                ts: event.tw_timestamp,
                u: { s: user.screen_name, n: user.name }
            });
        }
        return items;
    }

    /** 排障用：记录 Worker 消息里出现过的频道名（最多 60 种），GMGN 改名/换频道时一眼可见 */
    function countWorkerChannel(message) {
        if (!message || typeof message !== 'object') return;
        const m = message.m;
        let name = null;
        if (m && typeof m === 'object' && typeof m.channel === 'string') name = m.channel;
        else if (m && typeof m === 'object' && typeof m.type === 'string') name = `type:${m.type}`;
        else if (message.res && typeof message.res === 'object' && typeof message.res.channel === 'string') name = message.res.channel;
        else if (typeof message.type === 'string') name = `type:${message.type}`;
        if (!name) return;
        const stats = transportStats.workerChannels;
        if (stats[name] !== undefined) stats[name] += 1;
        else if (Object.keys(stats).length < 60) stats[name] = 1;
        if ((PROTECTED_CHANNELS.has(name) || name.startsWith('type:xm.')) && !transportStats.workerSamples[name]) {
            try {
                transportStats.workerSamples[name] = JSON.stringify(message).slice(0, 4000);
            } catch (error) {
                transportStats.workerSamples[name] = 'unserializable';
            }
        }
    }

    (function installSharedWorkerTap() {
        if (!window.__GMGN_ORIGINAL_SHARED_WORKER && typeof window.SharedWorker === 'function') {
            window.__GMGN_ORIGINAL_SHARED_WORKER = window.SharedWorker;
        }
        const NativeSharedWorker = window.__GMGN_ORIGINAL_SHARED_WORKER;
        if (typeof NativeSharedWorker !== 'function') return;
        const nativeAddListener = EventTarget.prototype.addEventListener;
        const tappedPorts = new WeakSet();

        function tapPort(port) {
            if (!port || tappedPorts.has(port)) return;
            tappedPorts.add(port);
            nativeAddListener.call(port, 'message', function (event) {
                if (window.__GMGN_AUDIO_INJECT_GENERATION !== injectionGeneration) return;
                countWorkerChannel(event.data);
                const frame = readWorkerFrame(event.data);
                if (!frame || !isMonitorChannelEnabled(frame.channel)) return;
                processMonitorData(frame.channel, frame.data, Date.now(), 'worker');
            });
        }

        const TappedSharedWorker = function SharedWorker(scriptURL, options) {
            const worker = options !== undefined
                ? new NativeSharedWorker(scriptURL, options)
                : new NativeSharedWorker(scriptURL);
            try {
                if (isGmgnWorkerUrl(scriptURL)) {
                    tapPort(worker.port);
                    transportStats.tappedWorkers.push(String(scriptURL).split('?')[0].split('/').pop());
                    if (transportStats.tappedWorkers.length > 20) transportStats.tappedWorkers.shift();
                }
            } catch (error) {
                // 旁听失败不影响 GMGN 自己的 Worker
            }
            return worker;
        };
        TappedSharedWorker.prototype = NativeSharedWorker.prototype;
        try {
            Object.setPrototypeOf(TappedSharedWorker, NativeSharedWorker);
        } catch (error) { /* ignore */ }
        window.SharedWorker = TappedSharedWorker;
    })();

    // ════════════════════════════════════════════════════════
    // 📝 GMGN 备注被动嗅探（推特备注 / 钱包备注）
    // 只旁听 GMGN 页面自己发出的备注接口（页面加载 + 用户编辑时才会有），
    // 插件不额外发请求、不轮询。open 阶段仅一次 indexOf 粗筛，
    // 命中备注接口才挂 load 监听，把原始请求/响应交给 content.js
    // （lib/gmgn-remarks.js 在 content 世界解析并落表；同一文件无法同时注入两个世界）。
    // ════════════════════════════════════════════════════════
    const REMARK_API_PATH_RE = /^\/(?:vas\/api\/v1\/twitter\/user\/remark(?:\/operate|\/import)?|api\/v1\/(?:remark_wallets_multi_chain|remark_wallet_v2|batch_remark_wallets|delete_all_remark_wallets\/[^/?#]+|follow\/(?:business_group_multi_chain\/list|follow_wallet_page_multi_chain|follow_wallet|unfollow_wallet)))\/?$/;

    function isRemarkApiUrl(url) {
        const text = String(url == null ? '' : url);
        if (text.indexOf('remark') === -1 && text.indexOf('follow') === -1) return false;
        let path = text.split(/[?#]/)[0];
        try {
            path = new URL(text, location.href).pathname;
        } catch (e) { /* 相对路径解析失败时用截断后的原文 */ }
        return REMARK_API_PATH_RE.test(path);
    }

    (function installRemarkSniffer() {
        const Xhr = window.XMLHttpRequest;
        if (typeof Xhr !== 'function' || !Xhr.prototype) return;
        const proto = Xhr.prototype;
        // 幂等：重复注入时始终包装原生方法，避免层层嵌套
        if (!window.__GMGN_ORIGINAL_XHR) {
            window.__GMGN_ORIGINAL_XHR = { open: proto.open, send: proto.send };
        }
        const originalXhr = window.__GMGN_ORIGINAL_XHR;

        function onRemarkXhrLoad() {
            const meta = this.__gmgnRemarkMeta;
            this.__gmgnRemarkMeta = null;
            if (!meta || this.status < 200 || this.status >= 300) return;
            if (window.__GMGN_AUDIO_INJECT_GENERATION !== injectionGeneration) return;
            let response = null;
            try {
                if (this.responseType === 'json') response = this.response;
                else if (!this.responseType || this.responseType === 'text') response = this.responseText;
            } catch (e) {
                return;
            }
            if (response === null || response === undefined || response === '') return;
            debugLog('📝 [GMGN 盯盘伴侣 - Inject] 捕获 GMGN 备注接口:', meta.url.split('?')[0]);
            window.dispatchEvent(new CustomEvent('GMGN_REMARKS_TRAFFIC', {
                detail: { url: meta.url, requestBody: meta.requestBody, response }
            }));
        }

        proto.open = function (method, url) {
            try {
                this.__gmgnRemarkMeta = isRemarkApiUrl(url)
                    ? { url: String(url), requestBody: null }
                    : null;
            } catch (e) {
                this.__gmgnRemarkMeta = null;
            }
            return originalXhr.open.apply(this, arguments);
        };
        proto.send = function (body) {
            const meta = this.__gmgnRemarkMeta;
            if (meta) {
                meta.requestBody = typeof body === 'string' ? body : null;
                try {
                    this.addEventListener('load', onRemarkXhrLoad);
                } catch (e) { /* 嗅探失败不影响页面请求 */ }
            }
            return originalXhr.send.apply(this, arguments);
        };
    })();
})();
