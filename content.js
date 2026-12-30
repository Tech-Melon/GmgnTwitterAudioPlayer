let configCache = {
    isMasterEnabled: true,
    enableTwitter: true,
    enableWallet: true,
    enableGmgn: true,
    enableDebot: false,
    enableOkx: false,
    playDefaultUnmapped: true,
    playMappedGeneric: true,
    enableTTS: true,
    debugLoggingEnabled: false,
    // GMGN 专属：推特念 GMGN 备注（默认关）；钱包改用 GMGN 关注列表 + GMGN 备注（默认关，关时沿用插件钱包字典）
    gmgnTwitterRemark: false,
    gmgnWalletRemark: false,
    // GMGN 钱包开关开启时只播这些 GMGN 分组（group_id）；空数组 = 不限分组
    gmgnWalletGroups: [],
    // Debot / OKX 同款：直接用网站关注列表 + 备注 + 分组（默认关，关时沿用插件钱包字典）
    debotWalletRemark: false,
    debotWalletGroups: [],
    debotRespectSound: true,   // 遵守 Debot 上每个钱包的「声音」开关（默认遵守）
    okxWalletRemark: false,
    okxWalletGroups: [],
    // Debot 推特念 Debot 备注（默认关，与 GMGN 推特备注同款）
    debotTwitterRemark: false
};

/** 从 storage 结果读取 GMGN 备注开关（缺省：两个都关，沿用插件名单 / 钱包字典） */
function applyGmgnRemarkToggles(result) {
    if (!result) return;
    if ('gmgnTwitterRemark' in result) configCache.gmgnTwitterRemark = result.gmgnTwitterRemark === true;
    if ('gmgnWalletRemark' in result) configCache.gmgnWalletRemark = result.gmgnWalletRemark === true;
    if ('gmgnWalletGroups' in result) {
        configCache.gmgnWalletGroups = Array.isArray(result.gmgnWalletGroups) ? result.gmgnWalletGroups : [];
    }
    if ('debotWalletRemark' in result) configCache.debotWalletRemark = result.debotWalletRemark === true;
    if ('debotWalletGroups' in result) {
        configCache.debotWalletGroups = Array.isArray(result.debotWalletGroups) ? result.debotWalletGroups : [];
    }
    if ('debotRespectSound' in result) configCache.debotRespectSound = result.debotRespectSound !== false;
    if ('okxWalletRemark' in result) configCache.okxWalletRemark = result.okxWalletRemark === true;
    if ('debotTwitterRemark' in result) configCache.debotTwitterRemark = result.debotTwitterRemark === true;
    if ('okxWalletGroups' in result) {
        configCache.okxWalletGroups = Array.isArray(result.okxWalletGroups) ? result.okxWalletGroups : [];
    }
}

const SITE_WALLET_CONFIG_KEYS = ['debotWalletRemark', 'debotWalletGroups', 'debotRespectSound', 'okxWalletRemark', 'okxWalletGroups', 'debotTwitterRemark'];
let isCacheReady = false;
let pendingWsMessages = [];
let pendingWalletMessages = [];
let audioSyncChannel = new BroadcastChannel('gmgn_audio_sync_channel');
let sharedAudioCtx = null; // 🌟 全局共享 AudioContext（必须在 _unlockAutoplay 之前声明）
let currentProcessorEpoch = null;
/** 仅 Processor Tab 全量上报事件；其它 Tab 静默 + 心跳 */
let isLocalProcessor = false;
/** 是否已从协调器拿到过角色（避免启动窗口 ready=true 却 isProcessor=false 导致 MAIN 层误丢事件） */
let processorRoleKnown = false;
let monitorHeartbeatTimer = null;
const MONITOR_HEARTBEAT_MS = 8000;
const LEGACY_TAB_LEADER_ENABLED = false;
const LEGACY_CROSS_TAB_DEDUP_ENABLED = false;
const coordinatorScheduledEventIds = new Set();
const TWITTER_EVENT_TTL_MS = 2 * 60 * 1000;
/** 钱包新鲜度：过短会在 TTS 排队时误杀；15s 兼顾实时性与抗洪峰 */
const WALLET_EVENT_TTL_MS = 15 * 1000;
let staleProcessorStreak = 0;
let contextInvalidBannerEl = null;
const hashMonitorPayload = GmgnWalletEvent.hashPayload;
const buildWalletEventId = GmgnWalletEvent.buildEventId;
const buildWalletTransactionKey = GmgnWalletEvent.buildTransactionKey;
const isWalletTokenBlocked = GmgnWalletEvent.isTokenBlocked;
const isWalletChainEnabled = GmgnWalletEvent.isChainEnabled;
const normalizeWalletChain = GmgnWalletEvent.normalizeChain;
const resolveWalletChainSpeakAs = GmgnWalletEvent.resolveChainSpeakAs;
const collectWalletSpeakAsTexts = GmgnWalletEvent.collectEnabledSpeakAsTexts;
const buildWalletSingleSpeechParts = GmgnWalletEvent.buildSingleSpeechParts;
const formatCompactWalletSpeechGroups = GmgnWalletEvent.formatCompactSpeechGroups;
const splitFreshWalletItems = GmgnWalletEvent.splitFreshItems;
const playWalletSegmentGroups = GmgnWalletEvent.playProgressiveSegmentGroups;
const mergePendingWalletSellConfirm = GmgnWalletEvent.mergePendingSellConfirm;
const normalizeWalletAnnounceGapMs = GmgnWalletEvent.normalizeAnnounceGapMs;
const normalizeMultiBuyConfig = GmgnMultiWalletBuy.normalizeConfig;
const renderMultiBuyTemplate = GmgnMultiWalletBuy.renderTemplate;
const stitchTtsBlobs = (typeof GmgnTtsSeam !== 'undefined' && GmgnTtsSeam.stitchBlobs)
    ? GmgnTtsSeam.stitchBlobs.bind(GmgnTtsSeam)
    : async (blobs) => (Array.isArray(blobs) && blobs.length === 1 ? blobs[0] : null);
let diagnosticSequence = 0;

function debugLog(...args) {
    if (configCache.debugLoggingEnabled === true) console.log(...args);
}

let extensionContextActive = true;
const EXPECTED_EXTENSION_ERRORS = [
    'extension context invalidated',
    'receiving end does not exist',
    'could not establish connection',
    'message channel closed',
    'no_runtime',
    'stale_processor',
    'no_available_processor'
];

function getExtensionErrorMessage(error) {
    if (!error) return '';
    return String(error.message || error.error || error).trim();
}

function isExpectedExtensionError(error) {
    const message = getExtensionErrorMessage(error).toLowerCase();
    return EXPECTED_EXTENSION_ERRORS.some((part) => message.includes(part));
}

function hasLiveExtensionContext() {
    return extensionContextActive
        && typeof chrome !== 'undefined'
        && !!chrome.runtime
        && !!chrome.runtime.id;
}

function showContextInvalidBanner() {
    if (contextInvalidBannerEl && contextInvalidBannerEl.isConnected) return;
    try {
        const banner = document.createElement('div');
        banner.id = 'gmgn-audio-context-invalid-banner';
        banner.textContent = '技术瓜盯盘伴侣：扩展已更新或失效，请刷新本页以恢复播报';
        banner.style.cssText = [
            'position:fixed',
            'top:12px',
            'left:50%',
            'transform:translateX(-50%)',
            'z-index:2147483647',
            'padding:10px 16px',
            'border-radius:10px',
            'background:rgba(180,40,40,0.94)',
            'color:#fff',
            'font:600 13px/1.4 system-ui,sans-serif',
            'box-shadow:0 8px 24px rgba(0,0,0,0.28)',
            'cursor:pointer',
            'max-width:min(92vw,520px)',
            'text-align:center'
        ].join(';');
        banner.title = '点击刷新页面';
        banner.addEventListener('click', () => {
            try { location.reload(); } catch (reloadError) { /* ignore */ }
        });
        (document.documentElement || document.body).appendChild(banner);
        contextInvalidBannerEl = banner;
    } catch (domError) {
        // DOM 不可用时仅依赖 console 提示
    }
}

function deactivateInvalidExtensionContext(error) {
    const message = getExtensionErrorMessage(error).toLowerCase();
    if (!message || (
        !message.includes('extension context invalidated')
        && !message.includes('receiving end does not exist')
        && !message.includes('could not establish connection')
        && !message.includes('message channel closed')
        && !message.includes('no_runtime')
    )) return;
    extensionContextActive = false;
    currentProcessorEpoch = null;
    isLocalProcessor = false;
    processorRoleKnown = false;
    if (monitorHeartbeatTimer) {
        clearInterval(monitorHeartbeatTimer);
        monitorHeartbeatTimer = null;
    }
    window.removeEventListener('TWITTER_WS_MSG_RECEIVED', handleTwitterMsg);
    window.removeEventListener('GMGN_WALLET_MSG', handleWalletMsg);
    try {
        audioSyncChannel.close();
    } catch (closeError) {
        // Context teardown is best-effort.
    }
    syncInjectFilters();
    showContextInvalidBanner();
    console.warn('🔄 [GMGN 盯盘伴侣] 插件上下文已失效，请刷新页面以恢复监控！');
}

// ════════════════════════════════════════════════════════════
// 🔌 推送连接断开提示（inject 层健康监测 → GMGN_WS_STATUS）
// ════════════════════════════════════════════════════════════
let wssDownBannerEl = null;

function showWssDownBanner() {
    if (wssDownBannerEl && wssDownBannerEl.isConnected) return;
    try {
        const banner = document.createElement('div');
        banner.id = 'gmgn-audio-wss-down-banner';
        banner.textContent = '技术瓜盯盘伴侣：行情推送连接已中断，点击刷新恢复播报';
        banner.style.cssText = [
            'position:fixed',
            'top:12px',
            'left:50%',
            'transform:translateX(-50%)',
            'z-index:2147483646',
            'padding:10px 16px',
            'border-radius:10px',
            'background:rgba(206,120,20,0.94)',
            'color:#fff',
            'font:600 13px/1.4 system-ui,sans-serif',
            'box-shadow:0 8px 24px rgba(0,0,0,0.28)',
            'cursor:pointer',
            'max-width:min(92vw,520px)',
            'text-align:center'
        ].join(';');
        banner.title = '点击刷新页面';
        banner.addEventListener('click', () => {
            try { location.reload(); } catch (reloadError) { /* ignore */ }
        });
        (document.documentElement || document.body).appendChild(banner);
        wssDownBannerEl = banner;
    } catch (domError) {
        // DOM 不可用时仅依赖 console 提示
    }
    console.warn('🔌 [GMGN 盯盘伴侣] GMGN 推送连接已断开且未自动恢复，请刷新页面');
}

function hideWssDownBanner() {
    if (!wssDownBannerEl) return;
    try {
        wssDownBannerEl.remove();
    } catch (removeError) { /* ignore */ }
    wssDownBannerEl = null;
}

window.addEventListener('GMGN_WS_STATUS', (e) => {
    const healthy = !e || !e.detail || e.detail.healthy !== false;
    if (healthy) hideWssDownBanner();
    else showWssDownBanner();
});

/** 连续 stale_processor 时主动弃权并重新争抢，避免静音到刷新 */
function handleStaleProcessorSignal(reason) {
    staleProcessorStreak += 1;
    debugLog('⚠️ [GMGN 盯盘伴侣] stale_processor:', reason, 'streak=', staleProcessorStreak);
    if (staleProcessorStreak < 2) return;
    staleProcessorStreak = 0;
    applyProcessorRole(false, null);
    if (!hasLiveExtensionContext()) return;
    registerWithCoordinator({
        preferProcessor: isPageVisibleNow(),
        visible: isPageVisibleNow()
    }).then((response) => {
        if (response && response.isProcessor) {
            requestOffscreenWarmup().catch(() => {});
        }
    });
}

function reportExtensionMessageFailure(label, error) {
    if (isExpectedExtensionError(error)) {
        debugLog(`[GMGN 盯盘伴侣] ${label}:`, getExtensionErrorMessage(error));
        deactivateInvalidExtensionContext(error);
        return;
    }
    console.warn(`[GMGN 盯盘伴侣] ${label}:`, getExtensionErrorMessage(error));
}

function diagnosticLog(stage, details = {}) {
    if (configCache.debugLoggingEnabled !== true) return;
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) return;
    const entry = {
        ts: Date.now(),
        context: 'content',
        stage,
        pageHost: typeof location !== 'undefined' ? location.host : '',
        visibility: typeof document !== 'undefined' ? document.visibilityState : '',
        ...details
    };
    try {
        chrome.runtime.sendMessage({ type: 'GMGN_DIAGNOSTIC_LOG', entry }, () => {
            void chrome.runtime.lastError;
        });
    } catch (error) {
        // 扩展重载时旧 content context 会失效，诊断不能影响正常播报。
    }
}

function createDiagnosticTrace(source) {
    diagnosticSequence += 1;
    return `${source}_${Date.now()}_${diagnosticSequence}`;
}

function normalizeWalletEnvelope(detail) {
    if (detail && detail.__gmgnWalletEnvelope === true) {
        return {
            item: detail.item,
            wssReceivedAt: Number(detail.wssReceivedAt) || Date.now()
        };
    }
    return { item: detail, wssReceivedAt: Date.now() };
}

function isPageVisibleNow() {
    try {
        return typeof document === 'undefined' || document.visibilityState !== 'hidden';
    } catch (error) {
        return true;
    }
}

function applyProcessorRole(isProcessor, epoch) {
    const nextIsProcessor = isProcessor === true;
    const changed = isLocalProcessor !== nextIsProcessor;
    const prevEpoch = currentProcessorEpoch;
    const firstRole = processorRoleKnown !== true;
    processorRoleKnown = true;
    const demoted = isLocalProcessor === true && !nextIsProcessor;
    isLocalProcessor = nextIsProcessor;
    if (demoted) dropLocalPendingPlayback();
    if (isLocalProcessor) {
        if (Number.isFinite(Number(epoch))) currentProcessorEpoch = Number(epoch);
        staleProcessorStreak = 0;
    } else {
        currentProcessorEpoch = null;
    }
    if (changed || firstRole || prevEpoch !== currentProcessorEpoch) {
        debugLog(`🎛️ [GMGN 盯盘伴侣] 上报角色 → ${isLocalProcessor ? 'ACTIVE(播放/全量上报)' : 'SILENT(仅心跳)'}`, {
            epoch: currentProcessorEpoch
        });
        syncInjectFilters();
    }
}

/**
 * 失去播放权：丢弃本地尚未送入 Offscreen 的排队项。
 * 这些事件在协调器仍为 pending，会被重放给新 Processor；本地再播只会被拒或造成重复。
 * 已送入 Offscreen 的当前播报不受影响（协调器按 dispatchedBy 允许其播完）。
 */
function dropLocalPendingPlayback() {
    try {
        TwitterBatch.lockedBatches = [];
        TwitterBatch.clear();
        WalletBatch.clear();
        pendingWalletSellConfirms.forEach((record) => clearTimeout(record.timer));
        pendingWalletSellConfirms.clear();
        coordinatorScheduledEventIds.clear();
    } catch (error) {
        // 初始化完成前不会有排队项
    }
}

function getPagePlatform() {
    try {
        const host = String(location.hostname || '').toLowerCase();
        if (host === 'gmgn.ai' || host.endsWith('.gmgn.ai')) return 'gmgn';
        if (host === 'debot.ai' || host.endsWith('.debot.ai')) return 'debot';
        if (host === 'web3.okx.com') return 'okx';
    } catch (error) {
        /* ignore */
    }
    return '';
}

/** 三选一互斥：优先级 GMGN > Debot > OKX，同时开启时只保留优先级最高的一个 */
function applyPlatformFlags(enableGmgn, enableDebot, enableOkx) {
    configCache.enableGmgn = enableGmgn !== false;
    configCache.enableDebot = enableDebot === true && !configCache.enableGmgn;
    configCache.enableOkx = enableOkx === true && !configCache.enableGmgn && !configCache.enableDebot;
}

function isCurrentPlatformEnabled() {
    const platform = getPagePlatform();
    if (platform === 'gmgn') return configCache.enableGmgn !== false;
    if (platform === 'debot') return configCache.enableDebot === true;
    if (platform === 'okx') return configCache.enableOkx === true;
    return false;
}

/**
 * 所有存活 Tab 都上报（事件已在 inject / 上报前过滤成用户关注的少量条目），
 * SW 按 eventId 去重后交给播放 Tab。只让播放 Tab 上报时，它一旦卡顿/被冻结，
 * 或各 Tab 订阅的链不同，其它 Tab 收到的推送会被全部丢掉（多开漏播）。
 */
function canSubmitMonitorEvents() {
    return hasLiveExtensionContext() && isCurrentPlatformEnabled();
}

/**
 * 注册/刷新协调器角色。
 * preferProcessor：前台切回时请求接管播报权。
 */
function registerWithCoordinator(options = {}) {
    return new Promise((resolve) => {
        if (!hasLiveExtensionContext()) {
            resolve(null);
            return;
        }
        const eligible = isCurrentPlatformEnabled();
        const payload = {
            type: options.heartbeat ? 'GMGN_MONITOR_HEARTBEAT' : 'GMGN_REGISTER_MONITOR',
            preferProcessor: options.preferProcessor === true && eligible,
            visible: options.visible === undefined ? isPageVisibleNow() : options.visible === true,
            processorEligible: eligible
        };
        try {
            chrome.runtime.sendMessage(payload, (response) => {
                if (chrome.runtime.lastError) {
                    reportExtensionMessageFailure(
                        options.heartbeat ? '监控心跳失败' : '注册监控 Tab 失败',
                        chrome.runtime.lastError
                    );
                    resolve(null);
                    return;
                }
                if (response && response.ok) {
                    applyProcessorRole(
                        response.isProcessor,
                        response.processor && response.processor.epoch
                    );
                }
                resolve(response || null);
            });
        } catch (error) {
            reportExtensionMessageFailure(
                options.heartbeat ? '监控心跳失败' : '注册监控 Tab 失败',
                error
            );
            resolve(null);
        }
    });
}

function sendMonitorHeartbeat() {
    registerWithCoordinator({
        heartbeat: true,
        preferProcessor: false,
        visible: isPageVisibleNow()
    });
}

function startMonitorHeartbeat() {
    if (monitorHeartbeatTimer) clearInterval(monitorHeartbeatTimer);
    monitorHeartbeatTimer = setInterval(sendMonitorHeartbeat, MONITOR_HEARTBEAT_MS);
}

function submitMonitorEvent(kind, eventId, payload) {
    if (!canSubmitMonitorEvents()) return;
    try {
        chrome.runtime.sendMessage({
            type: 'GMGN_INGEST_EVENT',
            kind,
            eventId,
            payload,
            processorEpoch: currentProcessorEpoch
        }, (response) => {
            if (chrome.runtime.lastError) {
                reportExtensionMessageFailure('事件上报失败', chrome.runtime.lastError);
                return;
            }
            if (!response || !response.ok) {
                const err = response && response.error;
                if (err === 'stale_processor') {
                    handleStaleProcessorSignal('ingest');
                    return;
                }
                reportExtensionMessageFailure('事件未被协调器接收', err);
                return;
            }
            if (response.not_processor === true || response.isProcessor === false) {
                // 协调器已切换角色时，立刻收敛本地状态；比本地更旧的 epoch 回包（投递期间本 Tab 已接手）不降级
                const responseEpoch = Number(response.processorEpoch);
                const staleResponse = isLocalProcessor
                    && Number.isFinite(responseEpoch)
                    && Number.isFinite(currentProcessorEpoch)
                    && responseEpoch < currentProcessorEpoch;
                if (!staleResponse) applyProcessorRole(false, null);
            } else if (response.isProcessor === true && Number.isFinite(Number(response.processorEpoch))) {
                applyProcessorRole(true, response.processorEpoch);
            }
        });
    } catch (error) {
        reportExtensionMessageFailure('事件上报失败', error);
    }
}

function serializeCoordinatorMap(map) {
    return Array.from(map.entries());
}

function restoreCoordinatorMap(map, entries) {
    if (!Array.isArray(entries)) return;
    map.clear();
    entries.forEach((entry) => {
        if (Array.isArray(entry) && entry.length === 2) map.set(entry[0], entry[1]);
    });
}

function snapshotCoordinatorRuntimeState() {
    return {
        walletLastPlayed: serializeCoordinatorMap(walletLastPlayed),
        userTokenCooldown: serializeCoordinatorMap(userTokenCooldown),
        userAddrCooldown: serializeCoordinatorMap(userAddrCooldown),
        multiWalletBuy: multiWalletBuyTracker.serialize()
    };
}

// 冷却状态只用于切换播放 Tab 时交接：高峰期每条事件都序列化 3 张表 + 多钱包计数，
// 再经 SW 克隆两次，是协调链变慢的主要来源。按 1s 节流，交接时最多丢失 1s 内的冷却记录。
const RUNTIME_STATE_SNAPSHOT_INTERVAL_MS = 1000;
let lastRuntimeStateSnapshotAt = 0;
let runtimeStateTrailingTimer = null;
let runtimeStateAppliedEpoch = null;

function snapshotCoordinatorRuntimeStateThrottled() {
    const now = Date.now();
    const wait = RUNTIME_STATE_SNAPSHOT_INTERVAL_MS - (now - lastRuntimeStateSnapshotAt);
    if (wait > 0) {
        // 节流期内的变化由尾部补发，突发结束后协调器仍能拿到最新冷却（交接时不丢）
        if (!runtimeStateTrailingTimer) {
            runtimeStateTrailingTimer = setTimeout(pushRuntimeStateTrailing, wait);
        }
        return undefined;
    }
    lastRuntimeStateSnapshotAt = now;
    return snapshotCoordinatorRuntimeState();
}

function pushRuntimeStateTrailing() {
    runtimeStateTrailingTimer = null;
    if (!isLocalProcessor || !Number.isFinite(currentProcessorEpoch) || !hasLiveExtensionContext()) return;
    lastRuntimeStateSnapshotAt = Date.now();
    try {
        chrome.runtime.sendMessage({
            type: 'GMGN_RUNTIME_STATE',
            processorEpoch: currentProcessorEpoch,
            runtimeState: snapshotCoordinatorRuntimeState()
        }, () => {
            // 读取 lastError 避免未处理告警；失败无需处理，下次事件会再带上
            void chrome.runtime.lastError;
        });
    } catch (error) {
        reportExtensionMessageFailure('冷却状态同步失败', error);
    }
}

function applyCoordinatorRuntimeState(state) {
    if (!state || typeof state !== 'object') return;
    restoreCoordinatorMap(walletLastPlayed, state.walletLastPlayed);
    restoreCoordinatorMap(userTokenCooldown, state.userTokenCooldown);
    restoreCoordinatorMap(userAddrCooldown, state.userAddrCooldown);
    multiWalletBuyTracker.restore(state.multiWalletBuy);
}

function markCoordinatorEventScheduled(eventId) {
    if (eventId) coordinatorScheduledEventIds.add(eventId);
}

function notifyCoordinatorComplete(eventIds) {
    const ids = (Array.isArray(eventIds) ? eventIds : [eventIds]).filter(Boolean);
    ids.forEach((eventId) => coordinatorScheduledEventIds.delete(eventId));
    if (ids.length === 0) return;
    if (!hasLiveExtensionContext()) return;
    // 已被降级的旧 Processor 仍要回报「切换前已送入 Offscreen」的事件，协调器按 dispatchedBy 放行
    const sentAsProcessor = isLocalProcessor && Number.isFinite(currentProcessorEpoch);
    try {
        chrome.runtime.sendMessage({
            type: 'GMGN_EVENT_COMPLETE',
            eventIds: ids,
            processorEpoch: sentAsProcessor ? currentProcessorEpoch : null,
            runtimeState: sentAsProcessor ? snapshotCoordinatorRuntimeStateThrottled() : undefined
        }, (response) => {
            if (chrome.runtime.lastError) {
                reportExtensionMessageFailure('事件完成回报失败', chrome.runtime.lastError);
            } else if (response && response.ok === false) {
                if (!sentAsProcessor) {
                    debugLog('[GMGN 盯盘伴侣] 降级后完成回报未被接收:', response.error);
                } else if (response.error === 'stale_processor') {
                    handleStaleProcessorSignal('event_complete');
                } else {
                    reportExtensionMessageFailure('事件完成回报被拒绝', response.error);
                }
            } else if (response && response.ok === true) {
                staleProcessorStreak = 0;
            }
        });
    } catch (error) {
        reportExtensionMessageFailure('事件完成回报失败', error);
    }
}

function requestCoordinatorRetry(eventIds, error) {
    const ids = (Array.isArray(eventIds) ? eventIds : [eventIds]).filter(Boolean);
    ids.forEach((eventId) => coordinatorScheduledEventIds.delete(eventId));
    if (ids.length === 0 || !Number.isFinite(currentProcessorEpoch)) return;
    if (!hasLiveExtensionContext()) return;
    try {
        chrome.runtime.sendMessage({
            type: 'GMGN_EVENT_RETRY',
            eventIds: ids,
            processorEpoch: currentProcessorEpoch,
            error: String(error || 'playback_failed'),
            runtimeState: snapshotCoordinatorRuntimeState()
        }, (response) => {
            if (chrome.runtime.lastError) {
                reportExtensionMessageFailure('事件重试回报失败', chrome.runtime.lastError);
            } else if (response && response.ok === false) {
                reportExtensionMessageFailure('事件重试回报被拒绝', response.error);
            }
        });
    } catch (sendError) {
        reportExtensionMessageFailure('事件重试回报失败', sendError);
    }
}

// ════════════════════════════════════════════════════════════
// 👑 Tab Leader Election — 多 Tab 单例播报引擎
// 只有 Leader Tab 执行音频播报，其他 Tab 保持静默
// 优先级：前台已解锁 > 后台已解锁 > tabId 字典序
// 后台 Leader 主动让位 / NotAllowed 弃权，避免「后台占权 → 全静音」
// ════════════════════════════════════════════════════════════
const TabLeader = {
    _tabId: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    _leaderId: null,           // 当前 Leader 的 tabId
    _heartbeatTimer: null,     // Leader 心跳定时器
    _electionTimer: null,      // Follower 竞选超时器 / 竞选等待
    _initialized: false,
    _audioReady: false,        // 本 Tab 是否已解锁 autoplay
    _seenCandidates: null,     // Map<tabId, {audioReady, visible}>
    HEARTBEAT_INTERVAL: 2000,  // 心跳间隔 2s
    ELECTION_TIMEOUT: 5000,    // 无心跳 5s 后发起竞选
    CLAIM_WAIT: 900,           // 竞选收集窗口（等齐同批 CLAIM）

    /** 页面是否前台可见（后台 Chrome 常拦 autoplay / 挂起 AudioContext） */
    _isPageActive() {
        try {
            return typeof document === 'undefined' || document.visibilityState !== 'hidden';
        } catch (e) {
            return true;
        }
    },

    /** tabId 字典序更小 = 更强（同批打开时时间戳更早者优先） */
    _isStronger(a, b) {
        if (!a) return false;
        if (!b) return true;
        return String(a) < String(b);
    },

    /**
     * 候选评分：前台已解锁(3) > 后台已解锁(2) > 前台未解锁(1) > 后台未解锁(0)
     * 同分再比 tabId
     */
    _scoreCandidate(meta) {
        const ready = !!(meta && meta.audioReady);
        const visible = !!(meta && meta.visible);
        if (ready && visible) return 3;
        if (ready) return 2;
        if (visible) return 1;
        return 0;
    },

    /** 在候选 Map 中选出最优 tabId */
    _pickWinner(candidates) {
        if (!candidates || candidates.size === 0) return this._tabId;
        let winner = null;
        let bestScore = -1;
        for (const [id, meta] of candidates) {
            const score = this._scoreCandidate(meta || {});
            if (
                winner === null ||
                score > bestScore ||
                (score === bestScore && this._isStronger(id, winner))
            ) {
                winner = id;
                bestScore = score;
            }
        }
        return winner || this._tabId;
    },

    _selfMeta() {
        return { audioReady: this._audioReady, visible: this._isPageActive() };
    },

    _heartbeatPayload() {
        return {
            type: 'LEADER_HEARTBEAT',
            tabId: this._tabId,
            audioReady: this._audioReady,
            visible: this._isPageActive()
        };
    },

    init() {
        if (this._initialized) return;
        this._initialized = true;
        this._startClaimRound();
        debugLog(`🏁 [GMGN 盯盘伴侣 - TabLeader] 本 Tab 已加入选举 | tabId: ${this._tabId.slice(0, 12)}...`);
    },

    /** 当前 Tab 是否为 Leader */
    isLeader() {
        return this._leaderId === this._tabId;
    },

    /** 用户已解锁 autoplay：前台优先接管播报权 */
    markAudioReady() {
        this._audioReady = true;
        if (this.isLeader()) {
            this._broadcastMsg(this._heartbeatPayload());
            return;
        }
        // 已解锁且前台：主动接管；后台仅宣告存在，不强抢
        if (this._isPageActive()) {
            this._broadcastMsg({
                type: 'LEADER_TAKEOVER',
                tabId: this._tabId,
                audioReady: true,
                visible: true
            });
            this._becomeLeader('用户解锁后前台接管');
        } else {
            this._broadcastMsg({
                type: 'LEADER_CLAIM',
                tabId: this._tabId,
                audioReady: true,
                visible: false
            });
        }
    },

    /**
     * Leader 无法播报时弃权
     * - 后台 NotAllowed：必须弃权（Chrome 后台常禁声）
     * - 前台已解锁 NotAllowed：短暂保留，避免无其它 Tab 时空窗
     */
    abdicate(reason) {
        if (!this.isLeader()) return;
        const active = this._isPageActive();
        if (this._audioReady && reason === 'NotAllowedError' && active) {
            console.warn(`⚠️ [GMGN 盯盘伴侣 - TabLeader] 前台已解锁仍 NotAllowed，保持 Leader | ${reason}`);
            return;
        }
        console.warn(`🏳️ [GMGN 盯盘伴侣 - TabLeader] Leader 弃权: ${reason || 'unknown'} | visible=${active} audioReady=${this._audioReady}`);
        this._stopHeartbeat();
        const prev = this._tabId;
        this._leaderId = null;
        this._broadcastMsg({ type: 'LEADER_ABDICATE', tabId: prev, reason: reason || '' });
        this._resetElectionTimer();
    },

    /** 切到后台：若仍是 Leader，主动让位给其它已解锁前台 Tab */
    onVisibilityHidden() {
        if (!this.isLeader()) return;
        debugLog('👁️ [GMGN 盯盘伴侣 - TabLeader] Leader 进入后台，广播让位');
        this._broadcastMsg({
            type: 'LEADER_BACKGROUND_YIELD',
            tabId: this._tabId,
            audioReady: this._audioReady,
            visible: false
        });
        // 不立刻清空 _leaderId：若无其它 Tab，自己仍可在后台尽量播；
        // 有人 TAKEOVER / 前台心跳时再让出。同步发一轮心跳标明 visible=false。
        this._broadcastMsg(this._heartbeatPayload());
    },

    /** 回到前台且已解锁：立刻接管，避免后台 Leader 继续占权 */
    onVisibilityVisible() {
        if (!this._audioReady) return;
        if (this.isLeader()) {
            this._broadcastMsg(this._heartbeatPayload());
            return;
        }
        debugLog('👁️ [GMGN 盯盘伴侣 - TabLeader] 前台已解锁，请求接管播报权');
        this._broadcastMsg({
            type: 'LEADER_TAKEOVER',
            tabId: this._tabId,
            audioReady: true,
            visible: true
        });
        this._becomeLeader('回到前台接管');
    },

    /** 发起一轮 CLAIM 竞选 */
    _startClaimRound() {
        this._seenCandidates = new Map();
        this._seenCandidates.set(this._tabId, this._selfMeta());
        this._broadcastMsg({
            type: 'LEADER_CLAIM',
            tabId: this._tabId,
            audioReady: this._audioReady,
            visible: this._isPageActive()
        });
        if (this._electionTimer) clearTimeout(this._electionTimer);
        this._electionTimer = setTimeout(() => {
            this._electionTimer = null;
            this._tryBecomeLeaderAfterClaim();
        }, this.CLAIM_WAIT);
    },

    /** 竞选窗口结束：仅最优候选自封 */
    _tryBecomeLeaderAfterClaim() {
        if (this._leaderId && this._leaderId !== this._tabId) return;
        if (this.isLeader()) return;

        const candidates = this._seenCandidates || new Map([[this._tabId, this._selfMeta()]]);
        const winner = this._pickWinner(candidates);
        if (winner === this._tabId) {
            this._becomeLeader('竞选胜出');
        } else {
        debugLog(`🤝 [GMGN 盯盘伴侣 - TabLeader] 认让更优候选 | winner: ${String(winner).slice(0, 12)}...`);
            this._becomeFollower(winner, '竞选认让');
        }
    },

    /** 自封为 Leader，启动心跳 */
    _becomeLeader(reason) {
        this._leaderId = this._tabId;
        if (this._electionTimer) { clearTimeout(this._electionTimer); this._electionTimer = null; }
        this._startHeartbeat();
        debugLog(`👑 [GMGN 盯盘伴侣 - TabLeader] 本 Tab 已成为 Leader | tabId: ${this._tabId.slice(0, 12)}... | ${reason || ''} | visible=${this._isPageActive()}`);
    },

    /**
     * 降级为 Follower
     * @param {string} leaderId
     * @param {string} reason
     */
    _becomeFollower(leaderId, reason) {
        if (!leaderId || leaderId === this._tabId) return;
        const changed = this._leaderId !== leaderId;
        const wasLeader = this.isLeader();
        this._leaderId = leaderId;
        this._stopHeartbeat();
        this._resetElectionTimer();
        if (changed || wasLeader) {
        debugLog(`🔇 [GMGN 盯盘伴侣 - TabLeader] 本 Tab 为 Follower | Leader: ${String(leaderId).slice(0, 12)}... | ${reason || ''}`);
        }
    },

    _stopHeartbeat() {
        if (this._heartbeatTimer) {
            clearInterval(this._heartbeatTimer);
            this._heartbeatTimer = null;
        }
    },

    /** Leader 定期心跳广播（含 visible，便于后台让位） */
    _startHeartbeat() {
        this._stopHeartbeat();
        const beat = () => {
            this._broadcastMsg(this._heartbeatPayload());
        };
        this._heartbeatTimer = setInterval(beat, this.HEARTBEAT_INTERVAL);
        beat();
    },

    /** Follower 重置竞选超时计时器 */
    _resetElectionTimer() {
        if (this._electionTimer) clearTimeout(this._electionTimer);
        this._electionTimer = setTimeout(() => {
        debugLog(`⏰ [GMGN 盯盘伴侣 - TabLeader] Leader 心跳超时，发起新一轮竞选...`);
            this._leaderId = null;
            this._startClaimRound();
        }, this.ELECTION_TIMEOUT);
    },

    /**
     * 自己作为 Leader 是否应让位给对方
     * 对方前台已解锁 且（自己后台 或 对方评分更高）→ 让
     */
    _shouldYieldTo(data) {
        if (!data || !data.tabId) return false;
        const peer = {
            audioReady: !!data.audioReady,
            visible: data.visible !== false // 旧版消息无 visible 字段时按可见处理
        };
        const self = this._selfMeta();
        const peerScore = this._scoreCandidate(peer);
        const selfScore = this._scoreCandidate(self);
        if (peerScore > selfScore) return true;
        if (peerScore < selfScore) return false;
        // 同分：后台必须让给对方；前台比 tabId
        if (!self.visible && peer.visible) return true;
        if (self.visible && !peer.visible) return false;
        return this._isStronger(data.tabId, this._tabId);
    },

    /** 处理来自其他 Tab 的 Leader 消息 */
    handleMessage(data) {
        if (!data || typeof data.type !== 'string') return;
        if (data.tabId && data.tabId === this._tabId) return;

        switch (data.type) {
            case 'LEADER_HEARTBEAT': {
                if (this.isLeader()) {
                    // 自己在后台、对方前台已解锁 → 让位（核心修复）
                    if (this._shouldYieldTo(data)) {
                        this._becomeFollower(data.tabId, '心跳评分更优/后台让前台');
                    } else {
                        this._broadcastMsg({
                            type: 'LEADER_EXISTS',
                            tabId: this._tabId,
                            audioReady: this._audioReady,
                            visible: this._isPageActive()
                        });
                    }
                } else {
                    this._becomeFollower(data.tabId, '跟随心跳');
                }
                break;
            }

            case 'LEADER_CLAIM': {
                if (this._seenCandidates instanceof Map) {
                    this._seenCandidates.set(data.tabId, {
                        audioReady: !!data.audioReady,
                        visible: data.visible !== false
                    });
                }
                if (this.isLeader()) {
                    this._broadcastMsg({
                        type: 'LEADER_EXISTS',
                        tabId: this._tabId,
                        audioReady: this._audioReady,
                        visible: this._isPageActive()
                    });
                }
                break;
            }

            case 'LEADER_EXISTS': {
                if (this.isLeader()) {
                    if (this._shouldYieldTo(data)) {
                        this._becomeFollower(data.tabId, 'EXISTS 对方更优');
                    } else {
                        this._broadcastMsg({
                            type: 'LEADER_EXISTS',
                            tabId: this._tabId,
                            audioReady: this._audioReady,
                            visible: this._isPageActive()
                        });
                    }
                } else {
                    this._becomeFollower(data.tabId, '确认存在 Leader');
                }
                break;
            }

            case 'LEADER_TAKEOVER': {
                // 前台已解锁请求接管：后台 Leader 必须让；前台比评分/tabId
                if (this.isLeader()) {
                    if (this._shouldYieldTo(data) || !this._isPageActive()) {
                        this._becomeFollower(data.tabId, '让位给前台已解锁 Tab');
                    } else if (this._audioReady && this._isStronger(this._tabId, data.tabId)) {
                        this._broadcastMsg({
                            type: 'LEADER_EXISTS',
                            tabId: this._tabId,
                            audioReady: true,
                            visible: true
                        });
                    } else {
                        this._becomeFollower(data.tabId, '让位给已解锁 Tab');
                    }
                } else {
                    this._becomeFollower(data.tabId, '跟随已解锁 Leader');
                }
                break;
            }

            case 'LEADER_BACKGROUND_YIELD': {
                // 原 Leader 进后台：前台已解锁立刻接管
                if (this._audioReady && this._isPageActive()) {
                    this._broadcastMsg({
                        type: 'LEADER_TAKEOVER',
                        tabId: this._tabId,
                        audioReady: true,
                        visible: true
                    });
                    this._becomeLeader('接管后台 Leader');
                }
                break;
            }

            case 'LEADER_ABDICATE': {
                if (this._leaderId && this._leaderId !== data.tabId && this.isLeader()) break;
                if (this._leaderId === data.tabId || !this._leaderId) {
                    this._leaderId = null;
                    this._stopHeartbeat();
                    // 优先：前台已解锁接管
                    if (this._audioReady && this._isPageActive()) {
                        this._broadcastMsg({
                            type: 'LEADER_TAKEOVER',
                            tabId: this._tabId,
                            audioReady: true,
                            visible: true
                        });
                        this._becomeLeader('接管弃权 Leader');
                    } else if (this._audioReady) {
                        // 仅后台已解锁：参与竞选，不强抢
                        this._startClaimRound();
                    } else {
                        this._startClaimRound();
                    }
                }
                break;
            }
        }
    },

    /** 安全广播消息（扩展热更新后 channel 可能已关闭） */
    _broadcastMsg(msg) {
        try {
            audioSyncChannel.postMessage(msg);
        } catch (e) {
            // BroadcastChannel 已关闭，静默忽略
        }
    },

    /** 页面卸载时清理（让其他 Tab 快速接管） */
    destroy() {
        const wasLeader = this.isLeader();
        this._stopHeartbeat();
        if (this._electionTimer) clearTimeout(this._electionTimer);
        this._heartbeatTimer = null;
        this._electionTimer = null;
        if (wasLeader) {
            this._broadcastMsg({ type: 'LEADER_ABDICATE', tabId: this._tabId, reason: 'unload' });
        }
        this._leaderId = null;
    }
};

// 🛡️ 页面卸载时清理 Leader 资源，让其他 Tab 快速故障转移
window.addEventListener('beforeunload', () => TabLeader.destroy());

// ════════════════════════════════════════════════════════════
// 🔒 跨 Tab 事件指纹去重引擎（降级为兜底安全网，Leader Election 从源头解决）
// 原理：用事件内容本身（trigger IDs / txHash）作为指纹，只抑制相同事件
// BroadcastChannel 传递延迟 <1ms，天然利用多 WS 连接间的到达时差避免竞态
// ════════════════════════════════════════════════════════════
const otherTabPlayedEvents = new Map(); // fingerprint -> timestamp

/** 检查此事件是否已被其他 Tab 播放（5 秒 TTL） */
function wasPlayedByOtherTab(fingerprint) {
    if (!LEGACY_CROSS_TAB_DEDUP_ENABLED) return false;
    const ts = otherTabPlayedEvents.get(fingerprint);
    if (!ts) return false;
    if (Date.now() - ts > 5000) {
        otherTabPlayedEvents.delete(fingerprint);
        return false;
    }
    return true;
}

/** 标记事件已播放并广播给其他 Tab */
function markEventPlayed(fingerprint) {
    if (!LEGACY_CROSS_TAB_DEDUP_ENABLED) return;
    try {
        audioSyncChannel.postMessage({ type: 'EVENT_PLAYED', key: fingerprint });
    } catch (e) {
        // 扩展热更新后 BroadcastChannel 已关闭，静默忽略
    }
    // 懒清理：超过 200 条时删除最老的一半
    if (otherTabPlayedEvents.size > 200) {
        const iter = otherTabPlayedEvents.keys();
        for (let i = 0; i < 100; i++) otherTabPlayedEvents.delete(iter.next().value);
    }
}

// 注入移交至 manifest.json 中的 world: "MAIN" 保证绝对的同步执行

// Offscreen 扩展文档不依赖 GMGN 页面上的用户手势；仅页内播放模式需要解锁提示。
const OFFSCREEN_AUDIO_ONLY = true;
let _autoplayUnlocked = OFFSCREEN_AUDIO_ONLY;
const _unlockAutoplay = () => {
    if (_autoplayUnlocked) return;
    _autoplayUnlocked = true;

    if (!OFFSCREEN_AUDIO_ONLY) {
        // 仅页内播放模式需要解锁 Audio.play() 和 AudioContext。
        const silent = AudioPool.acquire();
        if (silent) {
            silent.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";
            silent.volume = 0;
            silent.play().then(() => {
                debugLog("🔓 [GMGN 盯盘伴侣] Audio.play() 已解锁");
                AudioPool.release(silent);
            }).catch(() => { AudioPool.release(silent); });
        }

        try {
            if (!sharedAudioCtx) {
                sharedAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
            }
            if (sharedAudioCtx.state === 'suspended') {
                sharedAudioCtx.resume().then(() => {
                    debugLog("🔓 [GMGN 盯盘伴侣] AudioContext 已解锁, state:", sharedAudioCtx.state);
                });
            }
        } catch (e) {
            console.warn("⚠️ [GMGN 盯盘伴侣] AudioContext 解锁失败:", e);
        }
    }

    // 3️⃣ 移除提示条（如果存在）
    const banner = document.getElementById('gmgn-audio-unlock-banner');
    if (banner) banner.remove();

    // 4️⃣ 已解锁 Tab 接管播报权（避免 Leader 在未点击的后台页导致全静音）
    try {
        if (LEGACY_TAB_LEADER_ENABLED && typeof TabLeader !== 'undefined' && TabLeader.markAudioReady) {
            TabLeader.markAudioReady();
        }
    } catch (e) {
        console.warn('⚠️ [GMGN 盯盘伴侣] 解锁后 Leader 接管失败:', e);
    }

    // 5️⃣ 用户手势当帧预热 Offscreen：后台页切走后仍可播（单开/全后台）
    try {
        requestOffscreenWarmup().then((r) => {
            if (r && r.ok) debugLog('🔈 [GMGN 盯盘伴侣] Offscreen 后台播报已预热');
            else if (r && r.error && !isExpectedExtensionError(r.error)) {
                console.warn('⚠️ [GMGN 盯盘伴侣] Offscreen 预热未完成', r.error);
            } else {
                debugLog('[GMGN 盯盘伴侣] Offscreen 预热未完成', r && r.error);
            }
        });
    } catch (e) {
        reportExtensionMessageFailure('Offscreen 预热调用失败', e);
    }

    ['click', 'keydown', 'touchstart'].forEach(evt =>
        document.removeEventListener(evt, _unlockAutoplay, true)
    );
};
if (!OFFSCREEN_AUDIO_ONLY) {
    ['click', 'keydown', 'touchstart'].forEach(evt =>
        document.addEventListener(evt, _unlockAutoplay, { once: false, capture: true })
    );

    // 延迟检测：3 秒后若用户仍未交互，注入视觉提示条引导点击。
    setTimeout(() => {
        if (_autoplayUnlocked) return;
        const banner = document.createElement('div');
        banner.id = 'gmgn-audio-unlock-banner';
        banner.textContent = '🔊 点击页面任意位置，解锁技术瓜盯盘伴侣音频播报';
        banner.style.cssText = `
            position: fixed; top: 0; left: 0; right: 0; z-index: 999999;
            background: linear-gradient(135deg, #ff9500, #ff6b00);
            color: #fff; text-align: center; padding: 10px 16px;
            font-size: 14px; font-weight: 600; cursor: pointer;
            box-shadow: 0 2px 12px rgba(255,149,0,0.4);
            animation: gmgn-banner-pulse 2s ease-in-out infinite;
        `;
        const style = document.createElement('style');
        style.textContent = `
            @keyframes gmgn-banner-pulse {
                0%, 100% { opacity: 1; }
                50% { opacity: 0.85; }
            }
        `;
        document.head.appendChild(style);
        banner.addEventListener('click', _unlockAutoplay);
        document.body.appendChild(banner);
        debugLog("🔔 [GMGN 盯盘伴侣] 音频未解锁，已显示提示条");
    }, 3000);
}
    chrome.storage.local.get(null, (result) => {
        configCache.isMasterEnabled = result.isMasterEnabled !== false;
        configCache.enableTwitter = result.enableTwitter !== false;
        configCache.enableWallet = result.enableWallet !== false;
        applyPlatformFlags(result.enableGmgn, result.enableDebot, result.enableOkx);
        configCache.globalVolume = result.globalVolume !== undefined ? result.globalVolume : 1.0;
        configCache.twitterVolume = result.twitterVolume !== undefined ? result.twitterVolume : (configCache.globalVolume || 1.0);
        configCache.walletVolume = result.walletVolume !== undefined ? result.walletVolume : (configCache.globalVolume || 1.0);
        configCache.mappings = result.twitterAudioMappings || {};
        configCache.customAudios = result.customAudios || {};
        configCache.eventFilters = result.eventFilters || { tweet: true, repost: true, reply: true, quote: true, other: true };
        configCache.playDefaultUnmapped = result.playDefaultUnmapped !== false;
        configCache.playMappedGeneric = result.playMappedGeneric !== false;
        configCache.enableTTS = result.enableTTS !== false;
        configCache.twitterTts = normalizeTtsConfig(result.twitterTts, result);
        configCache.walletTts = normalizeTtsConfig(result.walletTts, result);
        configCache.walletFilters = result.walletFilters || { buy: true, sellReduce: true, sellClear: true, minAmount: 0 };
        configCache.walletDictionary = result.walletDictionary || {};
        configCache.defaultAudio = result.defaultAudio || 'sounds/default.MP3';
        configCache.blockedWsChannels = Array.isArray(result.blockedWsChannels) ? result.blockedWsChannels : [];
        configCache.debugLoggingEnabled = result.debugLoggingEnabled === true;
        applyGmgnRemarkToggles(result);
        syncChannelToggles();
        syncDebugToggle();
    });

// 🌟 新增：配置你的 Cloudflare Worker TTS API 节点
// 部署教程参考：https://github.com/DIYgod/cloudflare-edge-tts
const CF_TTS_API = "https://cloudflare-edge-tts.tech-melon.workers.dev";
// 语速三档：较快 / 极快 / 闪电
const TTS_RATE_OPTIONS = ['+15%', '+50%', '+75%'];
const TTS_RATE_DEFAULT = '+75%'; // 闪电

/** 将任意旧档位映射到三档之一 */
function normalizeRate(rate) {
    if (TTS_RATE_OPTIONS.includes(rate)) return rate;
    const legacyMap = {
        '+0%': '+15%',
        '+15%': '+15%',
        '+30%': '+50%',
        '+40%': '+50%',
        '+45%': '+50%',
        '+50%': '+50%',
        '+75%': '+75%'
    };
    return legacyMap[rate] || TTS_RATE_DEFAULT;
}

/** 规范化 TTS 配置（语速限制在三档内） */
function normalizeTtsConfig(tts, legacyResult) {
    const base = tts || {
        voice: (legacyResult && legacyResult.ttsVoice) || 'zh-CN-XiaoxiaoNeural',
        rate: normalizeRate((legacyResult && legacyResult.ttsRate) || TTS_RATE_DEFAULT),
        pitch: (legacyResult && legacyResult.ttsPitch) || '+0%'
    };
    return {
        voice: base.voice || 'zh-CN-XiaoxiaoNeural',
        rate: normalizeRate(base.rate),
        pitch: base.pitch || '+0%'
    };
}

/** 向 inject 同步总开关 + 推特/钱包通道（双端拦截，避免关不掉） */
function syncChannelToggles() {
    const master = configCache.isMasterEnabled !== false;
    const twitter = configCache.enableTwitter !== false;
    const wallet = configCache.enableWallet !== false;
    const gmgn = configCache.enableGmgn !== false;
    const debot = configCache.enableDebot === true;
    const okx = configCache.enableOkx === true;
    window.dispatchEvent(new CustomEvent('GMGN_AUDIO_TOGGLE', { detail: { enabled: master } }));
    window.dispatchEvent(new CustomEvent('GMGN_CHANNEL_TOGGLE', {
        detail: { master, twitter, wallet, gmgn, debot, okx }
    }));
    syncInjectFilters();
}

/**
 * 向 MAIN world 同步轻量过滤配置：
 * - 非 Processor 直接不派发
 * - 链/屏蔽币/字典地址在 inject 层丢弃，避免进入 content 与协调链
 */
function syncInjectFilters() {
    const dict = configCache.walletDictionary && typeof configCache.walletDictionary === 'object'
        ? configCache.walletDictionary
        : {};
    // GMGN 页面以 GMGN 关注列表为准（WS 只推关注钱包），不再按插件钱包字典过滤；
    // 选了 GMGN 分组时只放行分组内地址（空列表 = inject 层不过滤，交给 content 兜底）
    const walletAddrs = isSiteWalletModeOn()
        ? getSiteGroupWalletAddrs()
        : Object.keys(dict)
            .map((addr) => String(addr || '').trim().toLowerCase())
            .filter(Boolean);
    const wf = configCache.walletFilters || {};
    const walletChains = Array.isArray(wf.walletChains) ? wf.walletChains : null;
    const blockedTokens = Array.isArray(wf.blockedTokenSymbols) ? wf.blockedTokenSymbols : [];
    // OKX 推荐流是全站内容，inject 层只放行已配置铃声的账号 + OKX 关注账号
    const twitterIds = Object.keys(configCache.mappings && typeof configCache.mappings === 'object' ? configCache.mappings : {})
        .map((id) => String(id || '').trim().replace(/^@+/, '').toLowerCase())
        .filter(Boolean);
    window.dispatchEvent(new CustomEvent('GMGN_FILTER_SYNC', {
        detail: {
            ready: isCacheReady === true,
            roleKnown: processorRoleKnown === true,
            isProcessor: isLocalProcessor === true,
            master: configCache.isMasterEnabled !== false,
            twitter: configCache.enableTwitter !== false,
            wallet: configCache.enableWallet !== false,
            gmgn: configCache.enableGmgn !== false,
            debot: configCache.enableDebot === true,
            okx: configCache.enableOkx === true,
            walletChains,
            blockedTokens,
            walletAddrs,
            twitterIds
        }
    }));
}

// 🌟 极速双缓存引擎：IndexedDB 本地持久化（带连接健康检查 + 超时保护 + 自动清理）
const idb = {
    db: null,
    _setCount: 0,            // set 调用计数器
    MAX_ENTRIES: 3000,       // 最大缓存条目数（~90MB，电脑轻松应对）
    CLEANUP_TARGET: 2000,    // 清理后保留条目数（一次清理 1000 条）
    CHECK_INTERVAL: 100,     // 每 100 次 set 检查一次容量

    async init() {
        if (this.db) {
            try {
                // 健康检查：尝试发起空事务，如果底层连接已断会立刻抛异常
                this.db.transaction('audio', 'readonly');
                return this.db;
            } catch (e) {
                console.warn("⚠️ [GMGN 盯盘伴侣 - IDB] 连接已失效，重连中...");
                this.db = null;
            }
        }
        return new Promise((resolve, reject) => {
            const req = indexedDB.open('GMGNTTSCache', 2); // v2: 添加 ts 索引用于 LRU 清理
            req.onupgradeneeded = (e) => {
                const db = e.target.result;
                let store;
                if (!db.objectStoreNames.contains('audio')) {
                    store = db.createObjectStore('audio', { keyPath: 'text' });
                } else {
                    store = e.target.transaction.objectStore('audio');
                }
                if (!store.indexNames.contains('ts')) {
                    store.createIndex('ts', 'ts', { unique: false });
                }
            };
            req.onsuccess = (e) => { this.db = e.target.result; resolve(this.db); };
            req.onerror = () => reject(req.error);
        });
    },
    async get(text) {
        try {
            await this.init();
            return await Promise.race([
                new Promise((resolve, reject) => {
                    const req = this.db.transaction('audio', 'readonly').objectStore('audio').get(text);
                    req.onsuccess = () => resolve(req.result ? req.result.blob : null);
                    req.onerror = () => reject(req.error);
                }),
                new Promise((_, reject) => setTimeout(() => reject(new Error('IDB get timeout')), 3000))
            ]);
        } catch (e) {
            console.debug("⚠️ [GMGN 盯盘伴侣 - IDB] 读取失败，跳过缓存:", e.message);
            this.db = null; // 标记连接失效，下次强制重连
            return null;    // 返回 null 让调用方走网络请求
        }
    },
    async set(text, blob) {
        try {
            await this.init();
            await Promise.race([
                new Promise((resolve, reject) => {
                    const req = this.db.transaction('audio', 'readwrite').objectStore('audio').put({ text, blob, ts: Date.now() });
                    req.onsuccess = () => resolve();
                    req.onerror = () => reject(req.error);
                }),
                new Promise((_, reject) => setTimeout(() => reject(new Error('IDB set timeout')), 3000))
            ]);
        } catch (e) {
            console.debug("⚠️ [GMGN 盯盘伴侣 - IDB] 写入失败，跳过缓存:", e.message);
            this.db = null;
        }
        // 🧹 定期检查容量并批量清理最旧缓存
        this._setCount++;
        if (this._setCount % this.CHECK_INTERVAL === 0) {
            this._maybeCleanup();
        }
    },
    /** 🧹 检查缓存条目数，超过上限则批量清理最旧的 */
    async _maybeCleanup() {
        try {
            await this.init();
            const count = await new Promise((resolve, reject) => {
                const req = this.db.transaction('audio', 'readonly').objectStore('audio').count();
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            });
            if (count > this.MAX_ENTRIES) {
                const deleteCount = count - this.CLEANUP_TARGET;
                debugLog(`🧹 [GMGN 盯盘伴侣 - IDB] 缓存超限 (${count}/${this.MAX_ENTRIES})，清理 ${deleteCount} 条最旧缓存`);
                await this._doCleanup(deleteCount);
            }
        } catch (e) {
            console.warn("⚠️ [GMGN 盯盘伴侣 - IDB] 容量检查失败:", e.message);
        }
    },
    /** 🧹 按 ts 索引升序（最旧优先）删除 deleteCount 条缓存 */
    async _doCleanup(deleteCount) {
        try {
            await this.init();
            return new Promise((resolve) => {
                const tx = this.db.transaction('audio', 'readwrite');
                const store = tx.objectStore('audio');
                const index = store.index('ts');
                let deleted = 0;
                const cursorReq = index.openCursor();
                cursorReq.onsuccess = (e) => {
                    const cursor = e.target.result;
                    if (cursor && deleted < deleteCount) {
                        cursor.delete();
                        deleted++;
                        cursor.continue();
                    } else {
                    debugLog(`🧹 [GMGN 盯盘伴侣 - IDB] 已清理 ${deleted} 条旧缓存`);
                        resolve();
                    }
                };
                cursorReq.onerror = () => resolve();
            });
        } catch (e) {
            console.warn("⚠️ [GMGN 盯盘伴侣 - IDB] 缓存清理失败:", e.message);
        }
    }
};

// 🌟 新增核心：极速内存预热引擎
// ════════════════════════════════════════════════════════════
// 🏊 Audio 固定对象池 — 彻底消灭 WebMediaPlayer 泄漏
// 核心原则：启动时创建 20 个 Audio 实例，永不增减
// 播放时并发借用，全部占满才排队，播完归还
// ════════════════════════════════════════════════════════════
const AudioPool = {
    _pool: [],       // 所有 Audio 实例（固定 20 个）
    _idle: [],       // 空闲实例索引（FIFO 队列）
    _queue: [],      // 待播放任务队列（仅当池满时排队）
    SIZE: 20,

    init() {
        for (let i = 0; i < this.SIZE; i++) {
            const audio = new Audio();
            audio.__poolIdx = i;
            audio.__inUse = false;
            this._pool.push(audio);
            this._idle.push(i);
        }
        debugLog(`🏊 [GMGN 盯盘伴侣] Audio 对象池已初始化, 容量: ${this.SIZE}`);
    },

    /** 尝试获取空闲 Audio，无空闲返回 null */
    acquire() {
        if (this._idle.length === 0) return null;
        const idx = this._idle.shift();
        const audio = this._pool[idx];
        audio.__inUse = true;
        return audio;
    },

    /** 归还 Audio 到空闲池 + 触发队列消费 */
    release(audio) {
        if (!audio || audio.__poolIdx === undefined || !audio.__inUse) return;
        try {
            clearAudioTailFade(audio);
            audio.pause();
            audio.onended = null;
            audio.onerror = null;
            audio.removeAttribute('src');
            audio.load(); // 释放底层解码器，但不影响 sourceNode/gainNode 绑定
        } catch (e) { /* 忽略清理异常 */ }
        audio.__inUse = false;
        this._idle.push(audio.__poolIdx);
        this._drain();
    },

    /**
     * 请求播放：有空闲实例直接并发执行，否则排队等待
     * @param {Function} taskFn - 接收 (audio) 参数的播放回调
     */
    play(taskFn) {
        const audio = this.acquire();
        if (audio) {
            taskFn(audio);
        } else {
            if (this._queue.length >= 30) {
                this._queue.shift();
                console.warn("⚠️ [GMGN 盯盘伴侣] 播放队列已满，丢弃最旧任务");
            }
            this._queue.push(taskFn);
        }
    },

    /** 消费等待队列 */
    _drain() {
        while (this._queue.length > 0 && this._idle.length > 0) {
            const task = this._queue.shift();
            const audio = this.acquire();
            if (audio) task(audio);
        }
    },

    /** 获取状态信息（调试用） */
    status() {
        return { total: this.SIZE, idle: this._idle.length, queued: this._queue.length };
    }
};

// 🏊 立即初始化对象池（Audio 元素创建不需要用户交互）
AudioPool.init();

// ════════════════════════════════════════════════════════════
// 🎧 双通道播放引擎 (Exclusive 专属铃 ↔ TTS 人声互不打断)
//    - ExclusiveChannel：绑定的专属/自定义铃声，同通道最新打断
//    - TtsChannel：AI 念名 / 默认 ding / 钱包播报，同通道最新打断
//    两通道可叠播，互不 interrupt
// ════════════════════════════════════════════════════════════
const TwitterPlayPriority = globalThis.GmgnTwitterPlayPriority;
const GENERIC_SOUND_IDS = (TwitterPlayPriority && TwitterPlayPriority.GENERIC_SOUND_IDS)
    ? TwitterPlayPriority.GENERIC_SOUND_IDS
    : ['default.MP3', 'preset1.MP3'];

let exclusiveActivePlayer = null;
let ttsActivePlayer = null;
/** 短淡出后释放池中 Audio（通道无关） */
function _fadeOutAndReleasePlayer(player, logLabel) {
    if (!player) return;
    try {
        debugLog(`🛑 [GMGN 盯盘伴侣] ${logLabel}`);
        clearAudioTailFade(player);
        fadeOutGain(player, AUDIO_INTERRUPT_FADE_SEC);
        player.onended = null;
        player.onerror = null;

        const urls = player.__blobUrls;
        player.__blobUrls = null;
        const gen = (player.__interruptGen = (player.__interruptGen || 0) + 1);

        setTimeout(() => {
            if (player.__interruptGen !== gen) return;
            try {
                player.pause();
                if (urls) urls.forEach(u => URL.revokeObjectURL(u));
                AudioPool.release(player);
            } catch (e) {
                try { AudioPool.release(player); } catch (e2) { /* ignore */ }
            }
        }, Math.ceil(AUDIO_INTERRUPT_FADE_SEC * 1000) + 8);
    } catch (e) {
        console.warn("⚠️ [GMGN 盯盘伴侣] 打断音频异常:", e);
        try { AudioPool.release(player); } catch (e2) { /* ignore */ }
    }
}

function interruptExclusiveAudio() {
    if (!exclusiveActivePlayer) return;
    const player = exclusiveActivePlayer;
    exclusiveActivePlayer = null;
    _fadeOutAndReleasePlayer(player, '专属铃通道：打断旧铃声');
}

function interruptTtsAudio() {
    if (!ttsActivePlayer) return;
    const player = ttsActivePlayer;
    ttsActivePlayer = null;
    _fadeOutAndReleasePlayer(player, 'TTS 通道：打断旧播报');
}

function getChannelActivePlayer(channel) {
    return channel === 'exclusive' ? exclusiveActivePlayer : ttsActivePlayer;
}

function setChannelActivePlayer(channel, player) {
    if (channel === 'exclusive') exclusiveActivePlayer = player;
    else ttsActivePlayer = player;
}

function isGenericSoundId(audioId) {
    if (TwitterPlayPriority) return TwitterPlayPriority.isGenericSoundId(audioId);
    return !!audioId && GENERIC_SOUND_IDS.includes(audioId);
}

/**
 * OKX 推荐流是全站内容：只有 OKX「我的关注」账号（trigger.okxFollowed）
 * 才按 GMGN 关注流遵循「未绑定也播」开关；其余未绑定账号一律不播。
 */
function allowUnmappedTwitterDefault(trigger) {
    if (configCache.playDefaultUnmapped === false) return false;
    if (getPagePlatform() !== 'okx') return true;
    return !!(trigger && trigger.okxFollowed === true);
}
// ════════════════════════════════════════════════════════════
// 📝 GMGN 备注表（仅 GMGN 页面）：推特备注 + 钱包备注
// inject.js 被动嗅探 GMGN 自己的备注接口 → GMGN_REMARKS_TRAFFIC → 这里解析并合并进内存表，
// 有变化才防抖写入 chrome.storage.local；播报时只做内存 O(1) 查表。
// Debot / OKX 页面不启用，沿用插件原有备注 / 钱包字典逻辑。
// ════════════════════════════════════════════════════════════
const GmgnRemarksApi = typeof GmgnRemarks !== 'undefined' ? GmgnRemarks : null;
const GMGN_REMARK_STORAGE_KEY = GmgnRemarksApi ? GmgnRemarksApi.STORAGE_KEY : 'gmgnRemarkCache';
const GMGN_REMARK_SAVE_DELAY_MS = 2000;
const gmgnRemarkState = {
    cache: GmgnRemarksApi ? GmgnRemarksApi.createEmptyCache() : { twitter: {}, wallet: {} },
    loaded: false,
    pendingUpdates: [],   // storage 读完之前到达的更新
    unsavedUpdates: [],   // 已生效但尚未落盘的更新（其他 Tab 写入时在其结果上重放，避免互相覆盖）
    saveTimer: null
};

/**
 * GMGN 页面是否维护备注表（嗅探 + 落表）。与两个开关无关：开关关闭时也保持同步，
 * 打开开关立即可用；嗅探只在 GMGN 自己加载 / 编辑备注时发生，开销可忽略。
 * 只依赖函数声明与全局，避免在上方代码中调用时触发 const 暂时性死区。
 */
function isGmgnRemarkEnabled() {
    return typeof GmgnRemarks !== 'undefined' && getPagePlatform() === 'gmgn';
}

/** 推特念名使用 GMGN 备注（默认关；关时与 Debot/OKX 一样只用插件备注） */
function isGmgnTwitterRemarkOn() {
    return isGmgnRemarkEnabled() && configCache.gmgnTwitterRemark === true;
}

/** 钱包改用 GMGN 关注列表 + GMGN 备注（默认关；关时 GMGN 与 Debot/OKX 一样走插件钱包字典） */
function isGmgnWalletRemarkOn() {
    return isGmgnRemarkEnabled() && configCache.gmgnWalletRemark === true;
}

function scheduleGmgnRemarkSave() {
    if (gmgnRemarkState.saveTimer) return;
    gmgnRemarkState.saveTimer = setTimeout(() => {
        gmgnRemarkState.saveTimer = null;
        gmgnRemarkState.unsavedUpdates = [];
        if (!hasLiveExtensionContext()) return;
        const cache = gmgnRemarkState.cache;
        try {
            chrome.storage.local.set({
                [GMGN_REMARK_STORAGE_KEY]: {
                    twitter: cache.twitter,
                    wallet: cache.wallet,
                    groups: cache.groups,
                    walletGroups: cache.walletGroups,
                    updatedAt: Date.now()
                }
            }, () => { void chrome.runtime.lastError; });
            debugLog(`📝 [GMGN 盯盘伴侣] GMGN 备注表已保存: 推特 ${Object.keys(cache.twitter).length} / 钱包 ${Object.keys(cache.wallet).length}`);
        } catch (error) {
            // 扩展重载导致上下文失效时忽略，下次页面加载会重新同步
        }
    }, GMGN_REMARK_SAVE_DELAY_MS);
}

function applyGmgnRemarkUpdate(update) {
    if (!update) return;
    if (!gmgnRemarkState.loaded) {
        gmgnRemarkState.pendingUpdates.push(update);
        return;
    }
    if (GmgnRemarksApi.applyRemarkUpdate(gmgnRemarkState.cache, update)) {
        gmgnRemarkState.unsavedUpdates.push(update);
        scheduleGmgnRemarkSave();
        if (update.kind === 'walletGroups') refreshGmgnGroupFilter();
    }
}

function hasSelectedGmgnWalletGroups() {
    return Array.isArray(configCache.gmgnWalletGroups) && configCache.gmgnWalletGroups.length > 0;
}

/** 分组成员变化时，按需刷新 inject 层的地址白名单（未启用分组过滤时不做任何事） */
function refreshGmgnGroupFilter() {
    if (isGmgnWalletRemarkOn() && hasSelectedGmgnWalletGroups()) syncInjectFilters();
}

/** inject 层白名单：所选分组内地址；未选分组 / 尚未就绪返回空数组（= 不过滤） */
function getGmgnGroupWalletAddrs() {
    try {
        if (!hasSelectedGmgnWalletGroups() || !gmgnRemarkState.loaded) return [];
        return GmgnRemarksApi.listWalletsInGroups(gmgnRemarkState.cache, configCache.gmgnWalletGroups);
    } catch (error) {
        // syncInjectFilters 早于本段 const 初始化被调用时（暂时性死区）按不过滤处理
        return [];
    }
}

/** GMGN 钱包开关开启且选了分组时，钱包必须在所选分组内 */
function isWalletInSelectedGmgnGroups(maker) {
    if (!isGmgnWalletRemarkOn() || !hasSelectedGmgnWalletGroups()) return true;
    return GmgnRemarksApi.isWalletInGroups(gmgnRemarkState.cache, maker, configCache.gmgnWalletGroups);
}

/** 其他 Tab（或本 Tab）写入后：以最新存储为基准，重放本 Tab 尚未落盘的更新 */
function onGmgnRemarkStorageChanged(newValue) {
    if (!isGmgnRemarkEnabled() || !gmgnRemarkState.loaded) return;
    const cache = GmgnRemarksApi.normalizeCache(newValue);
    gmgnRemarkState.unsavedUpdates.forEach((update) => {
        GmgnRemarksApi.applyRemarkUpdate(cache, update);
    });
    gmgnRemarkState.cache = cache;
    refreshGmgnGroupFilter();
}

/** storage 读完（或读失败）后启用内存表，并补上期间到达的更新 */
function finishGmgnRemarkLoad(cache, changedByColdStart) {
    let changed = changedByColdStart === true;
    gmgnRemarkState.cache = cache;
    gmgnRemarkState.loaded = true;
    gmgnRemarkState.pendingUpdates.splice(0).forEach((update) => {
        if (GmgnRemarksApi.applyRemarkUpdate(cache, update)) {
            gmgnRemarkState.unsavedUpdates.push(update);
            changed = true;
        }
    });
    if (changed) scheduleGmgnRemarkSave();
    refreshGmgnGroupFilter();
}

function initGmgnRemarkCache() {
    if (!isGmgnRemarkEnabled()) return;
    // inject.js 只转发命中备注接口的原始请求/响应（页面加载 + 用户编辑时才有），解析在这里做
    window.addEventListener('GMGN_REMARKS_TRAFFIC', (e) => {
        const update = GmgnRemarksApi.interpretRemarkTraffic(e && e.detail);
        if (update) {
            debugLog(`📝 [GMGN 盯盘伴侣] GMGN 备注更新: ${update.kind}/${update.mode}`,
                update.entries ? Object.keys(update.entries).length : 0);
        }
        applyGmgnRemarkUpdate(update);
    });
    try {
        chrome.storage.local.get([GMGN_REMARK_STORAGE_KEY], (result) => {
            // 读取失败也要启用内存表，否则后续更新会一直堆在 pendingUpdates 里
            const stored = chrome.runtime.lastError ? null : (result && result[GMGN_REMARK_STORAGE_KEY]);
            const cache = GmgnRemarksApi.normalizeCache(stored);
            let changed = false;
            // 首次使用（插件表为空）时，用 GMGN 页面自己的 localStorage 缓存兜底（最多 100 条）
            if (Object.keys(cache.twitter).length === 0) {
                let pageStorage = null;
                try { pageStorage = window.localStorage; } catch (error) { pageStorage = null; }
                changed = GmgnRemarksApi.applyRemarkUpdate(cache, GmgnRemarksApi.readPageTwitterRemarkCache(pageStorage));
            }
            finishGmgnRemarkLoad(cache, changed);
        });
    } catch (error) {
        finishGmgnRemarkLoad(GmgnRemarksApi.createEmptyCache(), false);
    }
}

/**
 * Debot 推特备注：Debot 页面把 GET /api/user/twitter/remark 的结果 {handle小写: 备注}
 * 写在页面 localStorage「twitter_remarks」（编辑后即时更新）；content 与页面共享 localStorage，直接读取。
 * 仅在原始字符串变化时重新解析。
 */
const debotTwitterRemarkMemo = { raw: null, table: {} };
function readDebotTwitterRemarks() {
    let raw = null;
    try { raw = window.localStorage.getItem('twitter_remarks'); } catch (error) { raw = null; }
    if (raw === debotTwitterRemarkMemo.raw) return debotTwitterRemarkMemo.table;
    let table = {};
    try {
        const parsed = raw ? JSON.parse(raw) : {};
        if (parsed && typeof parsed === 'object') {
            for (const [handle, value] of Object.entries(parsed)) {
                const remark = String((value && typeof value === 'object' ? value.remark : value) || '').trim().slice(0, 64);
                const key = String(handle || '').trim().replace(/^@+/, '').toLowerCase();
                if (key && remark) table[key] = remark;
            }
        }
    } catch (error) {
        table = {};
    }
    debotTwitterRemarkMemo.raw = raw;
    debotTwitterRemarkMemo.table = table;
    return table;
}

/** 当前页面推特是否念网站备注：GMGN / Debot 各自开关，OKX 无推特备注 */
function isSiteTwitterRemarkOn() {
    const platform = getPagePlatform();
    if (platform === 'gmgn') return isGmgnTwitterRemarkOn();
    if (platform === 'debot') return configCache.debotTwitterRemark === true;
    return false;
}

/** 网站推特备注（handle 小写）；开关关闭时恒为空 */
function lookupSiteTwitterRemark(handle) {
    const platform = getPagePlatform();
    if (platform === 'debot') {
        if (configCache.debotTwitterRemark !== true) return '';
        return readDebotTwitterRemarks()[handle] || '';
    }
    return lookupGmgnTwitterRemark(handle);
}

/** GMGN 推特备注（handle 小写）；非 GMGN 页面或开关关闭时恒为空 */
function lookupGmgnTwitterRemark(handle) {
    if (!isGmgnTwitterRemarkOn()) return '';
    return gmgnRemarkState.cache.twitter[handle] || '';
}

/**
 * 钱包播报名：
 * - GMGN 页面且开启「使用 GMGN 钱包备注」：GMGN 备注 > GMGN 实名推特昵称（WS nm）> 地址前 4 位，不依赖插件钱包字典
 * - 其余情况（开关关闭 / Debot / OKX）：沿用插件钱包字典 rename，不在字典内返回空串（跳过播报）
 */
function resolveWalletSpeakerName(item, maker) {
    if (isSiteWalletModeOn()) {
        // GMGN 备注来自嗅探表；Debot / OKX 备注由推送自带（item.rk）
        const entry = getPagePlatform() === 'gmgn' ? gmgnRemarkState.cache.wallet[maker] : null;
        return GmgnRemarksApi.resolveWalletName({
            remark: (entry && entry.n) || (item && item.rk),
            nickname: item && item.nm,
            address: item && item.m
        });
    }
    const dict = configCache.walletDictionary;
    const walletInfo = dict ? dict[maker] : null;
    if (!walletInfo || !walletInfo.rename) return '';
    return String(walletInfo.rename).trim();
}

initGmgnRemarkCache();

// ════════════════════════════════════════════════════════════
// 🌐 Debot / OKX「直接用网站关注列表、备注和分组」（与 GMGN 同款，三平台互不影响）
// 备注、Debot 分组、Debot 声音开关都由推送自带；分组列表 / OKX 分组成员靠被动嗅探落表
// ════════════════════════════════════════════════════════════
const SiteWalletApi = typeof GmgnSiteWallet !== 'undefined' ? GmgnSiteWallet : null;
const SITE_WALLET_STORAGE_KEY = SiteWalletApi ? SiteWalletApi.STORAGE_KEY : 'siteWalletCache';
const siteWalletState = {
    cache: SiteWalletApi ? SiteWalletApi.createEmptyCache() : null,
    loaded: false,
    pendingUpdates: [],
    saveTimer: null
};

/** 当前页面是否启用「直接用网站关注列表和备注」；只依赖函数声明与全局，可在 const 初始化前调用 */
function isSiteWalletModeOn() {
    const platform = getPagePlatform();
    if (platform === 'gmgn') return isGmgnWalletRemarkOn();
    if (typeof GmgnRemarks === 'undefined') return false;
    if (platform === 'debot') return configCache.debotWalletRemark === true;
    if (platform === 'okx') return configCache.okxWalletRemark === true;
    return false;
}

function getSiteSelectedGroups(platform) {
    const list = platform === 'debot' ? configCache.debotWalletGroups : configCache.okxWalletGroups;
    return Array.isArray(list) ? list : [];
}

/** 网站模式下的跳过原因（分组 / Debot 声音开关）；不跳过返回 null */
function getSiteWalletSkip(item, maker) {
    if (!isSiteWalletModeOn()) return null;
    const platform = getPagePlatform();
    if (platform === 'gmgn') {
        return isWalletInSelectedGmgnGroups(maker)
            ? null
            : { reason: '不在所选 GMGN 分组', details: { maker } };
    }
    // 网站模式只播用户自己关注的地址：OKX 聪明钱频道、Debot 非追踪钱包（跨平台关注等）一律跳过
    if (platform === 'okx' && item && item.sm === 1) {
        return { reason: '非 OKX 关注地址（聪明钱频道）', details: { maker } };
    }
    if (platform === 'debot' && item && item.fw === 0) {
        return { reason: '非 Debot 追踪钱包', details: { maker } };
    }
    if (platform === 'debot' && configCache.debotRespectSound !== false && item && item.sd === 0) {
        return { reason: 'Debot 已关闭该钱包声音', details: { maker } };
    }
    if (!SiteWalletApi) return null;
    const cache = siteWalletState.cache;
    if (!SiteWalletApi.isWalletInSelectedGroups(platform, item, cache, getSiteSelectedGroups(platform))) {
        return { reason: platform === 'debot' ? '不在所选 Debot 分组' : '不在所选 OKX 分组', details: { maker } };
    }
    return null;
}

/** inject 层地址白名单：GMGN / OKX 按分组成员；Debot 分组在推送里，inject 层不过滤 */
function getSiteGroupWalletAddrs() {
    const platform = getPagePlatform();
    if (platform === 'gmgn') return getGmgnGroupWalletAddrs();
    try {
        if (platform !== 'okx' || !SiteWalletApi || !siteWalletState.loaded) return [];
        return SiteWalletApi.listOkxGroupWallets(siteWalletState.cache, configCache.okxWalletGroups);
    } catch (error) {
        return [];
    }
}

function scheduleSiteWalletSave() {
    if (siteWalletState.saveTimer) return;
    siteWalletState.saveTimer = setTimeout(() => {
        siteWalletState.saveTimer = null;
        if (!hasLiveExtensionContext()) return;
        try {
            chrome.storage.local.set({ [SITE_WALLET_STORAGE_KEY]: siteWalletState.cache }, () => {
                void chrome.runtime.lastError;
            });
        } catch (error) {
            // 扩展重载导致上下文失效时忽略
        }
    }, GMGN_REMARK_SAVE_DELAY_MS);
}

function applySiteWalletUpdate(update) {
    if (!update) return;
    if (!siteWalletState.loaded) {
        siteWalletState.pendingUpdates.push(update);
        return;
    }
    if (!SiteWalletApi.applySiteWalletUpdate(siteWalletState.cache, update)) return;
    scheduleSiteWalletSave();
    if (update.kind === 'members' && isSiteWalletModeOn()) syncInjectFilters();
}

function onSiteWalletStorageChanged(newValue) {
    // 本 Tab 还有未落盘的改动时不覆盖；单平台单页面场景下足够
    if (!SiteWalletApi || !siteWalletState.loaded || siteWalletState.saveTimer) return;
    siteWalletState.cache = SiteWalletApi.normalizeCache(newValue);
    if (isSiteWalletModeOn()) syncInjectFilters();
}

function initSiteWalletCache() {
    const platform = getPagePlatform();
    if (!SiteWalletApi || (platform !== 'debot' && platform !== 'okx')) return;
    window.addEventListener('GMGN_SITE_WALLET_TRAFFIC', (e) => {
        const detail = e && e.detail;
        if (!detail || detail.platform !== platform) return;
        const update = SiteWalletApi.interpretSiteWalletTraffic(detail);
        if (update) debugLog(`📂 [GMGN 盯盘伴侣] ${platform} 钱包分组更新: ${update.kind}`);
        applySiteWalletUpdate(update);
    });
    const finish = (stored) => {
        siteWalletState.cache = SiteWalletApi.normalizeCache(stored);
        siteWalletState.loaded = true;
        let changed = false;
        siteWalletState.pendingUpdates.splice(0).forEach((update) => {
            changed = SiteWalletApi.applySiteWalletUpdate(siteWalletState.cache, update) || changed;
        });
        if (changed) scheduleSiteWalletSave();
        if (isSiteWalletModeOn()) syncInjectFilters();
    };
    try {
        chrome.storage.local.get([SITE_WALLET_STORAGE_KEY], (result) => {
            finish(chrome.runtime.lastError ? null : (result && result[SITE_WALLET_STORAGE_KEY]));
        });
    } catch (error) {
        finish(null);
    }
}

initSiteWalletCache();

function classifyTwitterPlay(trigger) {
    if (TwitterPlayPriority) {
        return TwitterPlayPriority.classifyTwitterTrigger(trigger, {
            mappings: configCache.mappings || {},
            customAudios: configCache.customAudios || {},
            playMappedGeneric: configCache.playMappedGeneric,
            playDefaultUnmapped: allowUnmappedTwitterDefault(trigger),
            resolveExternalRemark: isSiteTwitterRemarkOn() ? lookupSiteTwitterRemark : null,
            resolveBuiltinSrc: (audioId) => chrome.runtime.getURL(`sounds/${audioId}`)
        });
    }
    const twitterId = (trigger && trigger.id ? String(trigger.id) : '').trim().toLowerCase();
    const rule = (configCache.mappings || {})[twitterId] || null;
    const mappedAudioId = (typeof rule === 'object' && rule !== null) ? rule.id : rule;
    const playExclusive = !!resolveExclusiveAudioSrc(mappedAudioId);
    const playTts = playExclusive
        ? false
        : (mappedAudioId
            ? configCache.playMappedGeneric !== false
            : allowUnmappedTwitterDefault(trigger));
    return {
        playExclusive,
        playTts,
        mappedAudioId: mappedAudioId || '',
        speakerName: getTwitterSpeakerName(trigger, rule),
        twitterId,
        rule
    };
}

/** 解析专属铃声 src；通用音 / 丢失自定义 / 无绑定 → null */
function resolveExclusiveAudioSrc(mappedAudioId) {
    if (TwitterPlayPriority) {
        return TwitterPlayPriority.resolveExclusiveAudioSrc(
            mappedAudioId,
            configCache.customAudios || {},
            (audioId) => chrome.runtime.getURL(`sounds/${audioId}`)
        );
    }
    if (!mappedAudioId || isGenericSoundId(mappedAudioId)) return null;
    if (configCache.customAudios && configCache.customAudios[mappedAudioId]) {
        const customObj = configCache.customAudios[mappedAudioId];
        return typeof customObj === 'string' ? customObj : customObj.data;
    }
    if (String(mappedAudioId).startsWith('custom_')) return null;
    return chrome.runtime.getURL(`sounds/${mappedAudioId}`);
}

function getTwitterSpeakerName(trigger, rule) {
    if (TwitterPlayPriority) {
        const handle = TwitterPlayPriority.normalizeTwitterId(trigger && trigger.id);
        return TwitterPlayPriority.getTwitterSpeakerName(trigger, rule, '', lookupSiteTwitterRemark(handle));
    }
    const twitterId = (trigger && trigger.id ? String(trigger.id) : '').trim().replace(/^@+/, '').toLowerCase();
    const displayName = (trigger && trigger.name) ? trigger.name : twitterId;
    if (typeof rule === 'object' && rule !== null && rule.remark) return rule.remark;
    const gmgnRemark = lookupSiteTwitterRemark(twitterId);
    if (gmgnRemark) return gmgnRemark;
    return displayName || twitterId;
}

function getTwitterActionType(trigger) {
    const raw = trigger && trigger.tw;
    const knownTypes = ['tweet', 'repost', 'reply', 'quote'];
    return knownTypes.includes(raw) ? raw : 'other';
}

function isTwitterEventAllowed(trigger) {
    const actionType = getTwitterActionType(trigger);
    if (configCache.eventFilters && configCache.eventFilters[actionType] === false) return false;
    return true;
}

/**
 * 立即播放本批中的专属铃（最新一条），不占用 TTS 调度锁
 * @returns {boolean} 是否实际触发了专属铃
 */
function fireTwitterExclusiveIfAny(triggers, onComplete = null, eventIds = null) {
    if (!Array.isArray(triggers) || triggers.length === 0) return false;
    let latestSrc = null;

    triggers.forEach(trigger => {
        if (!trigger || typeof trigger.id !== 'string') return;
        if (!isTwitterEventAllowed(trigger)) return;

        const decision = classifyTwitterPlay(trigger);
        if (!decision.playExclusive) return;
        const src = resolveExclusiveAudioSrc(decision.mappedAudioId);
        if (!src) return;

        latestSrc = src;
    });

    if (!latestSrc) return false;
    debugLog(`✅ [GMGN 盯盘伴侣 - 专属铃] ${String(latestSrc).split('/').pop()}`);
    // 仅「只有专属铃」的事件才登记 eventIds：带 TTS 的事件以 TTS 段登记，避免切 Tab 时漏掉 TTS
    playExclusiveAudio(latestSrc, onComplete, Array.isArray(eventIds) ? { eventIds } : {});
    return true;
}

/** 筛出需要走 TTS 通道的 triggers（专属铃能响的账号排除；没铃则念备注） */
function filterTwitterTtsTriggers(triggers) {
    if (!Array.isArray(triggers)) return [];
    return triggers.filter(trigger => {
        if (!trigger || typeof trigger.id !== 'string') return false;
        if (!isTwitterEventAllowed(trigger)) return false;
        return classifyTwitterPlay(trigger).playTts === true;
    });
}

// ════════════════════════════════════════════════════════════
// 🔥 TTS 异步预热引擎 — 入队即预请求，播放时 IDB 直接命中
// ════════════════════════════════════════════════════════════
const ttsBlobRequests = new Map();

function getTtsRuntimeConfig(source) {
    const ttsConfig = source === 'wallet' ? (configCache.walletTts || {}) : (configCache.twitterTts || {});
    return {
        voice: ttsConfig.voice || 'zh-CN-XiaoxiaoNeural',
        rate: normalizeRate(ttsConfig.rate),
        pitch: ttsConfig.pitch || '+0%'
    };
}

const TtsLang = typeof GmgnTtsLang !== 'undefined' ? GmgnTtsLang : null;

/** 名字 / 代币名等插槽值：含韩文或假名时加不可见边界标记，纯中英文原样返回 */
function markSpeechSlot(value) {
    if (TtsLang) return TtsLang.markSlot(value);
    return String(value == null ? '' : value);
}

async function fetchRemoteTtsBlob(text, voice, rate, pitch) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    try {
        const res = await fetch(`${CF_TTS_API}/tts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text, voice, rate, pitch }),
            signal: controller.signal
        });
        if (!res.ok) throw new Error(`CF Worker 返回错误: ${res.status}`);
        return await res.blob();
    } finally {
        clearTimeout(timeoutId);
    }
}

async function loadTtsAudioBlob(text, source = 'twitter') {
    const textChunk = String(text || '').trim();
    if (!textChunk) throw new Error('empty_tts_text');
    const { voice, rate, pitch } = getTtsRuntimeConfig(source);
    // 含韩文/日文时按语种分段换微软对应音色；纯中英文保持原单次请求与原缓存键
    const langSplit = !!(TtsLang && TtsLang.needsLanguageSplit(textChunk, voice));
    const cacheKey = `${textChunk}_${voice}_${rate}_${pitch}${langSplit ? '_lang1' : ''}`;
    const cached = await idb.get(cacheKey);
    if (cached) return { blob: cached, cacheHit: true, sharedRequest: false };

    let request = ttsBlobRequests.get(cacheKey);
    const sharedRequest = !!request;
    if (!request) {
        request = (async () => {
            const blob = langSplit
                ? await TtsLang.synthesize(
                    textChunk,
                    voice,
                    (partText, partVoice) => fetchRemoteTtsBlob(partText, partVoice, rate, pitch),
                    (blobs) => stitchTtsBlobs(blobs)
                )
                : await fetchRemoteTtsBlob(
                    TtsLang ? TtsLang.stripMarks(textChunk) : textChunk,
                    voice,
                    rate,
                    pitch
                );
            await idb.set(cacheKey, blob);
            return blob;
        })();
        ttsBlobRequests.set(cacheKey, request);
    }

    try {
        return { blob: await request, cacheHit: false, sharedRequest };
    } finally {
        if (ttsBlobRequests.get(cacheKey) === request) ttsBlobRequests.delete(cacheKey);
    }
}

/** 🔥 异步预热 TTS 文本到 IDB 缓存（fire-and-forget，不播放） */
function prefetchTTSToCache(textOrItems, source = 'twitter') {
    const items = (Array.isArray(textOrItems) ? textOrItems : [textOrItems]).filter(Boolean);
    if (items.length === 0 || !items[0]) return;

    // 并行预热所有片段（fire-and-forget，不阻塞主流程）
    Promise.all(items.map(async (text) => {
        try {
            const result = await loadTtsAudioBlob(text, source);
            if (!result.cacheHit) debugLog(`🔥 [GMGN 盯盘伴侣 - 预热] TTS 缓存已预热: "${text}"`);
        } catch (e) {
            // 预热失败静默忽略，playNetworkTTS 会自行请求
        }
    })).catch(() => {});
}

/** 从推特 triggers 中提取博主名和本批条数（优先 remark 备注名） */
function _extractTwitterNames(triggers) {
    const counts = new Map();
    triggers.forEach(t => {
        if (!t || typeof t.id !== 'string') return;
        const decision = classifyTwitterPlay(t);
        if (decision.playTts !== true) return;
        const name = markSpeechSlot(decision.speakerName || t.name || decision.twitterId);
        counts.set(name, (counts.get(name) || 0) + 1);
    });
    return Array.from(counts.entries())
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, count]) => count > 1 ? `${name}${count}条` : name);
}

/** 钱包播报：代币名最大字符数（默认 15，插件内可调） */
const DEFAULT_MAX_TOKEN_NAME_LEN = 15;

function getMaxTokenNameLen() {
    const raw = configCache.walletFilters && configCache.walletFilters.maxTokenNameLen;
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_TOKEN_NAME_LEN;
    // 允许 1–80，防止误填超大值
    return Math.min(80, Math.max(1, n));
}

/** 仅用于 TTS 念名；冷却/屏蔽等逻辑仍用完整代币名 */
function formatTokenNameForSpeech(name) {
    const s = String(name == null ? '' : name).trim() || '代币';
    const max = getMaxTokenNameLen();
    return s.length > max ? s.slice(0, max) : s;
}

function resolveWalletSpeakAs(chainId) {
    return resolveWalletChainSpeakAs(chainId, configCache.walletFilters || {});
}

function prefetchWalletChainSpeakAs() {
    const texts = collectWalletSpeakAsTexts(configCache.walletFilters || {});
    if (texts.length > 0) prefetchTTSToCache(texts, 'wallet');
}

function attachWalletChain(item, rawChain) {
    const chain = normalizeWalletChain(rawChain || (item && item.n));
    if (!item) return { n: chain, chainSpeakAs: resolveWalletSpeakAs(chain) };
    item.n = chain;
    item.chainSpeakAs = resolveWalletSpeakAs(chain);
    return item;
}

function buildWalletSpeechParts(item) {
    if (!item) return [];
    // 👥 多钱包同买提醒：整句已在入队时渲染好，直接送 TTS
    if (item.multiBuyText) return [item.multiBuyText];
    const sym = markSpeechSlot(formatTokenNameForSpeech(item.tokenSymbol));
    return buildWalletSingleSpeechParts({
        ...item,
        rename: markSpeechSlot(item.rename),
        tokenSymbol: sym,
        chainSpeakAs: item.chainSpeakAs != null ? item.chainSpeakAs : resolveWalletSpeakAs(item.n)
    });
}

function buildWalletSpeechGroups(items) {
    const groups = new Map();
    items.filter(Boolean).forEach((item) => {
        const isClearAll = item.ooc === 1;
        let groupAction = item.action;
        let tokenSymbol = markSpeechSlot(formatTokenNameForSpeech(item.tokenSymbol));
        if (item.action === 'sell') {
            groupAction = isClearAll ? 'sellClear' : 'sellReduce';
        }
        const chain = normalizeWalletChain(item.n);
        const chainSpeakAs = item.chainSpeakAs != null ? item.chainSpeakAs : resolveWalletSpeakAs(chain);
        const key = `${chain}_${groupAction}_${tokenSymbol}`;
        if (!groups.has(key)) {
            groups.set(key, {
                groupAction,
                tokenSymbol,
                n: chain,
                chainSpeakAs,
                nameCounts: new Map(),
                itemCount: 0,
                lastQueuedAt: 0
            });
        }
        const group = groups.get(key);
        const speechName = markSpeechSlot(item.rename);
        group.nameCounts.set(speechName, (group.nameCounts.get(speechName) || 0) + 1);
        group.itemCount += 1;
        group.lastQueuedAt = Math.max(
            group.lastQueuedAt,
            Number(item._queuedAt) || Number(item.wssReceivedAt) || 0
        );
    });
    return Array.from(groups.values());
}

/** 从钱包 items 中生成 TTS 预热文本（匹配 playWalletDirectly 的最终播报格式） */
function _buildWalletPrefetchTexts(items) {
    const validItems = items.filter(Boolean);
    if (validItems.length === 0) return [];

    // 单笔：用分段格式（匹配 playWalletDirectly 单笔分支）
    if (validItems.length === 1) {
        return buildWalletSpeechParts(validItems[0]);
    }

    // 多笔：合成一个有界摘要，避免每组拆成多个固定时长的音频任务。
    const summary = formatCompactWalletSpeechGroups(
        buildWalletSpeechGroups(validItems),
        validItems.length
    );
    return summary ? [summary] : [];
}

function getWalletCoordinatorEventIds(item) {
    if (!item) return [];
    return Array.from(new Set([
        ...(Array.isArray(item._coordinatorEventIds) ? item._coordinatorEventIds : []),
        item._coordinatorEventId
    ].filter(Boolean)));
}

// ════════════════════════════════════════════════════════════
// 👑 首发 0 延时 + 动态批处理合并调度引擎 (Zero-Delay Dynamic Batching)
//    🔥 排队期间异步预热 TTS → 前面播完后 IDB 直接命中 → 0 延迟播放
//    推特按博主聚合；钱包突发流量一次吸收并压缩，避免形成串行语音长队。
// ════════════════════════════════════════════════════════════
const TwitterBatch = {
    lockedBatches: [],          // 已锁定的批次队列 [{triggers, fingerprints}]
    pendingTriggers: [],        // 未锁定的 pending triggers
    pendingFingerprints: new Set(),
    _pendingDeduped: new Set(), // 去重计数：不同 twitterId 数量

    add(triggers, fingerprint) {
        const now = Date.now();
        triggers.forEach(t => {
            if (t && typeof t.id === 'string') {
                t._queuedAt = now;
                this.pendingTriggers.push(t);
                this._pendingDeduped.add(t.id.trim().toLowerCase());
            }
        });
        if (fingerprint) this.pendingFingerprints.add(fingerprint);

        // 🔒 凑够 3 个不同博主 → 锁定为一批（可能一次 add 传入多个触发多次锁定）
        while (this._pendingDeduped.size >= 3) {
            this._lockCurrentBatch();
        }
        // 🔥 不管是否锁定，都预热当前 pending 的 TTS 文本
        this._prefetchCurrentPending();
    },

    /** 🔒 取前 3 个不同博主的 triggers 锁定为一批 */
    _lockCurrentBatch() {
        const batchIds = new Set();
        const batchTriggers = [];
        const remainingTriggers = [];

        this.pendingTriggers.forEach(t => {
            const twitterId = t.id.trim().toLowerCase();
            if (batchIds.size < 3 || batchIds.has(twitterId)) {
                batchIds.add(twitterId);
                batchTriggers.push(t);
            } else {
                remainingTriggers.push(t);
            }
        });

        // 🔥 预热锁定批次的最终合并 TTS（格式必须与 playTwitterDirectly 实际播放一致）
        const names = _extractTwitterNames(batchTriggers);
        if (names.length > 0) {
            prefetchTTSToCache(`${names.join('、')} 发推啦`, 'twitter');
        }

        const batchFingerprints = new Set(
            batchTriggers.map((trigger) => trigger && trigger._coordinatorEventId).filter(Boolean)
        );
        this.lockedBatches.push({
            triggers: batchTriggers,
            fingerprints: batchFingerprints.size > 0
                ? batchFingerprints
                : new Set(this.pendingFingerprints),
        });

        // 剩余的留在 pending 继续积累
        this.pendingTriggers = remainingTriggers;
        this.pendingFingerprints = new Set(
            remainingTriggers.map((trigger) => trigger && trigger._coordinatorEventId).filter(Boolean)
        );
        this._pendingDeduped.clear();
        remainingTriggers.forEach(t => this._pendingDeduped.add(t.id.trim().toLowerCase()));
    },

    /** 🔥 预热当前未锁定 pending 的 TTS 文本 */
    _prefetchCurrentPending() {
        if (this.pendingTriggers.length === 0) return;
        const names = _extractTwitterNames(this.pendingTriggers);
        if (names.length === 0) return;
        // 统一格式为 " 发推啦"，与 playTwitterDirectly 的 VIP/unmapped TTS 路径一致
        const text = `${names.join('、')} 发推啦`;
        prefetchTTSToCache(text, 'twitter');
    },

    hasContent() {
        return this.lockedBatches.length > 0 || this.pendingTriggers.length > 0;
    },

    /** 取出下一批：优先锁定批次，其次未锁定 pending */
    takeNext() {
        if (this.lockedBatches.length > 0) return this.lockedBatches.shift();
        if (this.pendingTriggers.length > 0) {
            const triggerFingerprints = new Set(
                this.pendingTriggers.map((trigger) => trigger && trigger._coordinatorEventId).filter(Boolean)
            );
            const batch = {
                triggers: [...this.pendingTriggers],
                fingerprints: triggerFingerprints.size > 0
                    ? triggerFingerprints
                    : new Set(this.pendingFingerprints),
            };
            this.clear();
            return batch;
        }
        return null;
    },

    clear() {
        this.pendingTriggers = [];
        this.pendingFingerprints.clear();
        this._pendingDeduped.clear();
    }
};

const WalletBatch = {
    pendingItems: [],

    add(itemData) {
        if (itemData) {
            if (!itemData._queuedAt) itemData._queuedAt = Date.now();
            this.pendingItems.push(itemData);
        }
        this._prefetchCurrentPending();
    },

    /** processed 尚未播放时收到 confirm：合并成一次最终减仓/清仓播报。 */
    mergeSellConfirm(confirmItem) {
        if (!confirmItem || !confirmItem.txStateKey) return false;
        const processedItem = this.pendingItems.find((item) => (
            item
            && item.txStateKey === confirmItem.txStateKey
            && item.action === 'sell'
            && item.cnt === 'processed'
        ));
        if (!processedItem) return false;
        if (!mergePendingWalletSellConfirm(processedItem, confirmItem)) return false;
        this._prefetchCurrentPending();
        return true;
    },

    /** 🔥 预热当前未锁定 pending 的 TTS 文本 */
    _prefetchCurrentPending() {
        if (this.pendingItems.length !== 1) return;
        const texts = _buildWalletPrefetchTexts(this.pendingItems);
        prefetchTTSToCache(texts, 'wallet');
    },

    hasContent() {
        return this.pendingItems.length > 0;
    },

    takeNext() {
        if (this.pendingItems.length > 0) {
            const batch = { items: [...this.pendingItems] };
            this.clear();
            return batch;
        }
        return null;
    },

    clear() {
        this.pendingItems = [];
    }
};

function getWalletAnnounceGapMs() {
    const wf = configCache.walletFilters || {};
    return normalizeWalletAnnounceGapMs(wf.announceGapMs);
}

const DynamicPlaybackScheduler = {
    _isPlaying: false,
    _safetyTimer: null,
    _activeKind: null,
    _gapTimer: null,
    _gapFromKind: null,

    /** 🛡️ 启动超时兜底计时器：防止 onComplete 因异常路径未被调用导致调度器永久卡死 */
    _startSafetyTimer() {
        if (this._safetyTimer) clearTimeout(this._safetyTimer);
        this._safetyTimerStart = Date.now();
        this._safetyTimer = setTimeout(() => {
            if (this._isPlaying) {
                const elapsed = Date.now() - (this._safetyTimerStart || 0);
                console.warn("⚠️ [GMGN 盯盘伴侣 - Scheduler] 检测到播放器超时卡死，强制释放", {
                    elapsed: `${(elapsed / 1000).toFixed(1)}s`,
                    ttsPlayer: !!ttsActivePlayer,
                    exclusivePlayer: !!exclusiveActivePlayer,
                    poolStatus: AudioPool.status(),
                    twitterBatchPending: TwitterBatch.hasContent(),
                    walletBatchPending: WalletBatch.hasContent()
                });
                this._isPlaying = false;
                this.releaseAndNext();
            }
        }, 20000);
    },

    /**
     * 推特：专属铃始终旁路立即播（不占 TTS 锁）；
     * 仅「需 TTS / 默认 ding」的账号进入调度器。
     */
    triggerTwitter(triggers, fingerprint) {
        const ttsTriggers = filterTwitterTtsTriggers(triggers);
        const queuedAt = Date.now();
        ttsTriggers.forEach((trigger) => {
            if (trigger && !trigger._queuedAt) trigger._queuedAt = queuedAt;
        });
        if (fingerprint) {
            ttsTriggers.forEach((trigger) => {
                if (trigger) trigger._coordinatorEventId = fingerprint;
            });
        }
        const exclusiveOnlyComplete = ttsTriggers.length === 0 && fingerprint
            ? () => notifyCoordinatorComplete([fingerprint])
            : null;
        const exclusivePlayed = fireTwitterExclusiveIfAny(
            triggers,
            exclusiveOnlyComplete,
            exclusiveOnlyComplete ? [fingerprint] : null
        );
        if (ttsTriggers.length === 0) {
            if (exclusivePlayed) markCoordinatorEventScheduled(fingerprint);
            return;
        }

        markCoordinatorEventScheduled(fingerprint);
        diagnosticLog('scheduler_queued', {
            source: 'twitter',
            eventId: fingerprint || '',
            itemCount: ttsTriggers.length,
            schedulerBusy: this._isPlaying
        });

        if (!this._isPlaying) {
            this._isPlaying = true;
            this._activeKind = 'twitter';
            this._startSafetyTimer();
            playTwitterDirectly(ttsTriggers, fingerprint ? [fingerprint] : []);
        } else {
            debugLog("⚡ [GMGN 盯盘伴侣 - Scheduler] TTS 通道占线，推特 TTS 进入 Batch（🔥 预热中）");
            TwitterBatch.add(ttsTriggers, fingerprint);
        }
    },

    /** 钱包消息走 TTS 通道（与推特 TTS 互斥排队，不打断专属铃） */
    triggerWallet(itemData) {
        if (itemData && !itemData._queuedAt) itemData._queuedAt = Date.now();
        markCoordinatorEventScheduled(itemData && itemData._coordinatorEventId);
        diagnosticLog('scheduler_queued', {
            source: 'wallet',
            eventId: itemData && itemData._coordinatorEventId,
            txHash: itemData && itemData.txHash,
            token: itemData && itemData.tokenSymbol,
            walletStage: itemData && itemData.cnt,
            schedulerBusy: this._isPlaying
        });
        if (!this._isPlaying) {
            this._isPlaying = true;
            this._activeKind = 'wallet';
            this._startSafetyTimer();
            playWalletDirectly([itemData]);
        } else {
            debugLog("⚡ [GMGN 盯盘伴侣 - Scheduler] TTS 通道占线，钱包事件进入 Batch（🔥 预热中）");
            WalletBatch.add(itemData);
        }
    },

    /** TTS 通道播完，解锁并调度下一批（专属铃不经过此锁） */
    releaseAndNext() {
        const fromGap = this._activeKind === 'gap';
        const completedKind = fromGap ? this._gapFromKind : this._activeKind;
        if (this._gapTimer) {
            clearTimeout(this._gapTimer);
            this._gapTimer = null;
        }
        this._gapFromKind = null;
        this._isPlaying = false;
        this._activeKind = null;
        if (this._safetyTimer) {
            clearTimeout(this._safetyTimer);
            this._safetyTimer = null;
        }

        const hasTwitter = TwitterBatch.hasContent();
        const hasWallet = WalletBatch.hasContent();
        const hasNextWallet = hasWallet;
        const gapMs = getWalletAnnounceGapMs();
        if (!fromGap && completedKind === 'wallet' && hasNextWallet && gapMs > 0) {
            this._isPlaying = true;
            this._activeKind = 'gap';
            this._gapFromKind = 'wallet';
            this._gapTimer = setTimeout(() => {
                this._gapTimer = null;
                this.releaseAndNext();
            }, gapMs);
            return;
        }

        const playWalletNext = hasWallet && (!hasTwitter || completedKind === 'twitter');

        if (playWalletNext) {
            this._isPlaying = true;
            this._activeKind = 'wallet';
            this._startSafetyTimer();
            const batch = WalletBatch.takeNext();
            playWalletDirectly(batch.items);
        } else if (hasTwitter) {
            this._isPlaying = true;
            this._activeKind = 'twitter';
            this._startSafetyTimer();
            const batch = TwitterBatch.takeNext();
            const ttsTriggers = filterTwitterTtsTriggers(batch.triggers);
            const coordinatorEventIds = Array.from(batch.fingerprints || []);
            const exclusiveOnlyComplete = ttsTriggers.length === 0 && coordinatorEventIds.length > 0
                ? () => notifyCoordinatorComplete(coordinatorEventIds)
                : null;
            // 批次出队时再补一次专属铃（截断放回的剩余账号）
            const exclusivePlayed = fireTwitterExclusiveIfAny(
                batch.triggers,
                exclusiveOnlyComplete,
                exclusiveOnlyComplete ? coordinatorEventIds : null
            );
            if (ttsTriggers.length === 0) {
                if (!exclusivePlayed) notifyCoordinatorComplete(coordinatorEventIds);
                this.releaseAndNext();
                return;
            }
            playTwitterDirectly(ttsTriggers, coordinatorEventIds);
        }
    }
};

// ════════════════════════════════════════════════════════════
// 🗄️ Blob 数据预热缓存 — 纯数据层，不占 WebMediaPlayer 配额
// ════════════════════════════════════════════════════════════
const blobCache = new Map(); // src → blobUrl（字符串）

async function warmupAudio(src) {
    if (!src || blobCache.has(src)) return;
    blobCache.set(src, null); // 占位，防止并发重复获取

    // data: URI 和 blob: URL 不需要预热
    if (src.startsWith('data:') || src.startsWith('blob:')) {
        blobCache.set(src, src); // 直接缓存原始 URL
        return;
    }

    const doFetch = async () => {
        const res = await fetch(src);
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        blobCache.set(src, blobUrl);
    };

    try {
        await doFetch();
    } catch (e) {
        // 首次失败静默：扩展初始化窗口期 fetch 可能暂时不可达，2 秒后重试一次
        console.debug("🔄 [GMGN 盯盘伴侣] 音频预热首次失败，2s 后重试:", src.split('/').pop());
        setTimeout(async () => {
            try {
                await doFetch();
                console.debug("✅ [GMGN 盯盘伴侣] 音频预热重试成功:", src.split('/').pop());
            } catch (retryErr) {
                blobCache.delete(src); // 重试仍失败，移除占位允许后续重试
                console.warn("⚠️ [GMGN 盯盘伴侣] 音频预热重试仍失败:", src.split('/').pop(), retryErr.message);
            }
        }, 2000);
    }
}

// 🌟 将所有可能播放的音频提前灌入 Blob 缓存
function initPreloadCache() {
    // 回收旧的 Blob URL（避免内存泄漏）
    blobCache.forEach((blobUrl, src) => {
        if (blobUrl && blobUrl.startsWith('blob:') && !src.startsWith('blob:')) {
            URL.revokeObjectURL(blobUrl);
        }
    });
    blobCache.clear();

    // 1. 预热默认提示音
    const defaultSrc = configCache.defaultAudio || 'sounds/default.MP3';
    warmupAudio(chrome.runtime.getURL(defaultSrc));

    // 2. 预热自定义音频 (Blob 链接直接缓存)
    for (const key in configCache.customAudios) {
        const audioItem = configCache.customAudios[key];
        if (audioItem && audioItem.data) warmupAudio(audioItem.data);
    }

    // 3. 预热扩展内置的预设音频
    for (const key in configCache.mappings) {
        const rule = configCache.mappings[key];
        const audioId = (typeof rule === 'object' && rule !== null) ? rule.id : rule;
        if (audioId && !audioId.startsWith('custom_')) {
            warmupAudio(chrome.runtime.getURL(`sounds/${audioId}`));
        }
    }
    debugLog(`🚀 [GMGN 盯盘伴侣] Blob 预热完成 | 对象池状态:`, AudioPool.status());
}

// sharedAudioCtx 已提升到文件顶部声明
const AUDIO_HEAD_FADE_SEC = 0.07;      // 起音淡入 ~70ms，通话 AEC 更稳
const AUDIO_TAIL_FADE_SEC = 0.065;     // 收尾淡出
const AUDIO_INTERRUPT_FADE_SEC = 0.018; // 打断短淡出 ~18ms
const AUDIO_SEGMENT_GAP_MS = 28;       // 多段 TTS 段间空隙，给 AEC 喘息
const AUDIO_RELEASE_GRACE_MS = 140;

/** 播放前尽量恢复被后台挂起的 AudioContext，减少 silent NotAllowed */
function ensureAudioContextRunning() {
    try {
        if (!sharedAudioCtx) {
            sharedAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
        if (sharedAudioCtx.state === 'suspended') {
            return sharedAudioCtx.resume().catch(() => {});
        }
    } catch (e) {
        /* ignore */
    }
    return Promise.resolve();
}

// ════════════════════════════════════════════════════════════
// 🔈 Offscreen 全局播报桥（所有 Tab 共用唯一播放端）
// ════════════════════════════════════════════════════════════
/** 页面是否在后台（优先走 Offscreen） */
function isPageBackgrounded() {
    try {
        return typeof document !== 'undefined' && document.visibilityState === 'hidden';
    } catch (e) {
        return false;
    }
}

function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('blob_to_dataurl_failed'));
        reader.readAsDataURL(blob);
    });
}

/** 任意可播 URL → offscreen 可消费的 item */
async function toOffscreenItem(src) {
    if (!src) return null;
    if (typeof src === 'string' && src.startsWith('data:')) {
        return { kind: 'data', dataUrl: src };
    }
    // 扩展内置音：传相对路径，offscreen 内 getURL（避免跨上下文权限问题）
    if (typeof src === 'string' && src.includes('/sounds/')) {
        const m = src.match(/sounds\/[^?#]+/i);
        if (m) return { kind: 'extension', path: m[0].replace(/\\/g, '/') };
    }
    if (typeof src === 'string' && (src.startsWith('chrome-extension://') || src.startsWith('blob:') || src.startsWith('http'))) {
        try {
            const res = await fetch(src);
            const blob = await res.blob();
            const dataUrl = await blobToDataUrl(blob);
            return { kind: 'data', dataUrl };
        } catch (e) {
            console.warn('[GMGN 盯盘伴侣] toOffscreenItem 转换失败:', e);
            return null;
        }
    }
    // 相对路径 sounds/xxx
    if (typeof src === 'string' && src.startsWith('sounds/')) {
        return { kind: 'extension', path: src };
    }
    return null;
}

/**
 * 请求 Service Worker → Offscreen 播放
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
function requestOffscreenPlay(channel, items, volume, source = 'twitter', diagnostic = {}, playbackOptions = {}) {
    return new Promise((resolve) => {
        if (!hasLiveExtensionContext()) {
            resolve({ ok: false, error: 'no_runtime' });
            return;
        }
        try {
            const createdAt = Date.now();
            const ttlMs = source === 'wallet' ? WALLET_EVENT_TTL_MS : TWITTER_EVENT_TTL_MS;
            chrome.runtime.sendMessage(
                {
                    type: 'OFFSCREEN_PLAY',
                    channel: channel === 'exclusive' ? 'exclusive' : 'tts',
                    items,
                    volume,
                    processorEpoch: currentProcessorEpoch,
                    createdAt,
                    expiresAt: createdAt + ttlMs,
                    source,
                    segmentGapMs: playbackOptions.segmentGapMs,
                    traceId: diagnostic.traceId || '',
                    // 协调器据此登记「已送入 Offscreen」，切换播放 Tab 时不再重放，避免双播
                    eventIds: Array.isArray(diagnostic.eventIds) ? diagnostic.eventIds.filter(Boolean) : [],
                    diagnostic
                },
                (resp) => {
                    if (chrome.runtime.lastError) {
                        resolve({ ok: false, error: chrome.runtime.lastError.message });
                        return;
                    }
                    const result = resp || { ok: false, error: 'no_response' };
                    if (result && result.ok === false && result.error === 'stale_processor') {
                        handleStaleProcessorSignal('offscreen_play');
                    } else if (result && result.ok === true) {
                        staleProcessorStreak = 0;
                    }
                    resolve(result);
                }
            );
        } catch (e) {
            resolve({ ok: false, error: String(e && e.message ? e.message : e) });
        }
    });
}

function requestOffscreenWarmup() {
    return new Promise((resolve) => {
        if (!hasLiveExtensionContext()) {
            resolve({ ok: false, error: 'no_runtime' });
            return;
        }
        try {
            chrome.runtime.sendMessage({ type: 'OFFSCREEN_WARMUP' }, (resp) => {
                if (chrome.runtime.lastError) {
                    resolve({ ok: false, error: chrome.runtime.lastError.message });
                    return;
                }
                resolve(resp || { ok: false });
            });
        } catch (e) {
            resolve({ ok: false });
        }
    });
}

/**
 * 通过 Offscreen 播放（TTS 多段 / 单文件）
 * @param {'exclusive'|'tts'} channel
 * @param {Array|string} itemsOrSrc
 * @param {number} volume
 * @param {Function|null} onComplete
 * @param {'twitter'|'wallet'} source
 */
async function playViaOffscreen(
    channel,
    itemsOrSrc,
    volume,
    onComplete,
    source = 'twitter',
    diagnostic = {},
    playbackOptions = {}
) {
    try {
        const conversionStartedAt = performance.now();
        const items = Array.isArray(itemsOrSrc) ? itemsOrSrc : [itemsOrSrc];
        const resolved = (await Promise.all(items.map(async (it) => {
            if (it && typeof it === 'object' && (it.kind === 'data' || it.kind === 'extension' || it.kind === 'beep')) {
                return it;
            }
            if (it instanceof Blob) {
                return { kind: 'data', dataUrl: await blobToDataUrl(it) };
            }
            return toOffscreenItem(it);
        }))).filter(Boolean);
        diagnosticLog('blob_conversion_done', {
            ...diagnostic,
            source,
            traceId: diagnostic.traceId || '',
            segmentCount: resolved.length,
            elapsedMs: Math.round(performance.now() - conversionStartedAt)
        });
        if (resolved.length === 0) {
            console.warn('⚠️ [GMGN 盯盘伴侣] Offscreen 无有效音源');
            const result = { ok: false, error: 'empty_audio_source' };
            if (onComplete) onComplete(result);
            return result;
        }
        debugLog(`🔈 [GMGN 盯盘伴侣] Offscreen 播报 | channel=${channel} segments=${resolved.length}`);
        const enqueueStartedAt = performance.now();
        const playbackRequest = requestOffscreenPlay(
            channel,
            resolved,
            volume,
            source,
            diagnostic,
            playbackOptions
        );
        if (typeof playbackOptions.onDispatched === 'function') {
            playbackOptions.onDispatched();
        }
        const resp = await playbackRequest;
        diagnosticLog('offscreen_completed', {
            ...diagnostic,
            source,
            traceId: diagnostic.traceId || '',
            channel,
            queueDepth: resp && resp.queueDepth,
            elapsedMs: Math.round(performance.now() - enqueueStartedAt),
            ok: !!(resp && resp.ok),
            error: resp && resp.error
        });
        if (!resp || !resp.ok) {
            const result = resp || { ok: false, error: 'no_response' };
            if (isExpectedExtensionError(result.error)) {
                reportExtensionMessageFailure('Offscreen 播放未执行', result.error);
            } else {
                console.warn('⚠️ [GMGN 盯盘伴侣] Offscreen 播放失败:', result.error);
            }
            if (onComplete) onComplete(result);
            return result;
        }
        if (onComplete) onComplete(resp);
        return resp;
    } catch (e) {
        if (isExpectedExtensionError(e)) {
            reportExtensionMessageFailure('Offscreen 异常', e);
        } else {
            console.warn('⚠️ [GMGN 盯盘伴侣] Offscreen 异常:', e);
        }
        const result = {
            ok: false,
            error: String(e && e.message ? e.message : e)
        };
        if (onComplete) onComplete(result);
        return result;
    }
}

/**
 * 设置播放增益；默认 70ms 淡入，避免硬起振触发音响回声消除 pop
 * @param {HTMLAudioElement} audio
 * @param {number} volume
 * @param {{ fadeIn?: boolean, fadeSec?: number }} [options]
 */
function applyGainToAudio(audio, volume, options = {}) {
    const fadeIn = options.fadeIn !== false;
    const fadeSec = options.fadeSec !== undefined ? options.fadeSec : AUDIO_HEAD_FADE_SEC;
    const safeVol = Math.max(0.0001, volume);

    // 已绑定 GainNode 的池 Audio：统一通过 GainNode 控制音量（createMediaElementSource 不可逆）
    if (audio.__gainNode) {
        if (sharedAudioCtx) {
            const now = sharedAudioCtx.currentTime;
            audio.__gainNode.gain.cancelScheduledValues(now);
            if (fadeIn && fadeSec > 0) {
                audio.__gainNode.gain.setValueAtTime(0.0001, now);
                audio.__gainNode.gain.linearRampToValueAtTime(safeVol, now + fadeSec);
            } else {
                audio.__gainNode.gain.setValueAtTime(safeVol, now);
            }
        } else {
            audio.__gainNode.gain.value = safeVol;
        }
        audio.volume = 1.0;
        return;
    }

    const isSafe = audio.crossOrigin === "anonymous" ||
                  (audio.src && (audio.src.startsWith('blob:') || audio.src.startsWith('data:')));

    // 未解锁或非安全源无法走 Web Audio，降级为原生音量。
    if (!_autoplayUnlocked || !isSafe) {
        audio.volume = Math.max(0, Math.min(volume, 1.0));
        return;
    }

    audio.volume = 1.0;

    try {
        if (!sharedAudioCtx) sharedAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume();

        // 首次绑定（永久），后续复用时直走上方 __gainNode 分支
        if (!audio.__sourceNode) {
            audio.__sourceNode = sharedAudioCtx.createMediaElementSource(audio);
            audio.__gainNode = sharedAudioCtx.createGain();
            // 新建时先静音，避免绑定瞬间泄漏声
            audio.__gainNode.gain.value = 0.0001;
            audio.__sourceNode.connect(audio.__gainNode);
            audio.__gainNode.connect(sharedAudioCtx.destination);
        }
        const now = sharedAudioCtx.currentTime;
        audio.__gainNode.gain.cancelScheduledValues(now);
        if (fadeIn && fadeSec > 0) {
            audio.__gainNode.gain.setValueAtTime(0.0001, now);
            audio.__gainNode.gain.linearRampToValueAtTime(safeVol, now + fadeSec);
        } else {
            audio.__gainNode.gain.setValueAtTime(safeVol, now);
        }
    } catch (e) {
        console.warn("[GMGN 盯盘伴侣] 超级音量增益失败，降级为 100% 音量:", e);
    }
}

/** 瞬时静音（段切换/强制归零） */
function muteGainInstant(audio) {
    if (!audio || !audio.__gainNode || !sharedAudioCtx) return;
    try {
        const now = sharedAudioCtx.currentTime;
        audio.__gainNode.gain.cancelScheduledValues(now);
        audio.__gainNode.gain.setValueAtTime(0.0001, now);
    } catch (e) { /* ignore */ }
}

/** 短淡出（打断用），从当前增益 ramp 到近 0 */
function fadeOutGain(audio, fadeSec = AUDIO_INTERRUPT_FADE_SEC) {
    if (!audio || !audio.__gainNode || !sharedAudioCtx) {
        muteGainInstant(audio);
        return;
    }
    try {
        const now = sharedAudioCtx.currentTime;
        const g = audio.__gainNode.gain;
        const cur = Math.max(g.value || 0.0001, 0.0001);
        g.cancelScheduledValues(now);
        g.setValueAtTime(cur, now);
        g.linearRampToValueAtTime(0.0001, now + Math.max(fadeSec, 0.001));
    } catch (e) {
        muteGainInstant(audio);
    }
}

/**
 * play() 成功后，等一帧再淡入，减少「已出声但 gain 调度未挂上」的竞态 pop
 */
function fadeInAfterPlay(audio, volume, onReady) {
    const run = () => {
        if (!audio) return;
        applyGainToAudio(audio, volume, { fadeIn: true });
        if (typeof onReady === 'function') onReady();
    };
    // 双 rAF：对齐到浏览器绘制/音频渲染边界
    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(run));
    } else {
        setTimeout(run, 16);
    }
}

function clearAudioTailFade(audio) {
    if (audio && audio.__tailFadeTimer) {
        clearTimeout(audio.__tailFadeTimer);
        audio.__tailFadeTimer = null;
    }
}

function scheduleAudioTailFade(audio, volume, fadeSec = AUDIO_TAIL_FADE_SEC) {
    clearAudioTailFade(audio);
    if (!audio || !audio.__gainNode || !sharedAudioCtx) return;

    const schedule = () => {
        if (!audio.__gainNode || !sharedAudioCtx) return;
        if (!Number.isFinite(audio.duration) || audio.duration <= fadeSec) return;

        const delayMs = Math.max(0, (audio.duration - audio.currentTime - fadeSec) * 1000);
        audio.__tailFadeTimer = setTimeout(() => {
            if (!audio.__gainNode || !sharedAudioCtx || audio.paused || audio.ended) return;
            const now = sharedAudioCtx.currentTime;
            audio.__gainNode.gain.cancelScheduledValues(now);
            audio.__gainNode.gain.setValueAtTime(volume, now);
            audio.__gainNode.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
        }, delayMs);
    };

    if (Number.isFinite(audio.duration) && audio.duration > 0) {
        schedule();
    } else {
        audio.addEventListener('loadedmetadata', schedule, { once: true });
    }
}

function releaseAudioAfterQuietTail(audio, callback) {
    clearAudioTailFade(audio);
    setTimeout(callback, AUDIO_RELEASE_GRACE_MS);
}



audioSyncChannel.onmessage = (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (LEGACY_TAB_LEADER_ENABLED) TabLeader.handleMessage(data);

    // 🔒 指纹去重（兜底安全网）
    if (data.type === 'EVENT_PLAYED') {
        otherTabPlayedEvents.set(data.key, Date.now());
    }
};

// 👑 启动 Leader 选举（必须在 onmessage 注册之后）
if (LEGACY_TAB_LEADER_ENABLED) TabLeader.init();

// 🌟 优化：仅在真正的休眠恢复时重新初始化（避免标签页切换时的性能浪费）
let lastVisibilityState = document.visibilityState;
let lastVisibilityChangeTime = Date.now();

document.addEventListener('visibilitychange', () => {
    if (!hasLiveExtensionContext()) return;
    const now = Date.now();
    const hiddenDuration = now - lastVisibilityChangeTime;

    // 👁️ 前台/后台切换：前台请求接管 Processor；后台仅刷新存活信息
    if (document.visibilityState === 'hidden') {
        if (LEGACY_TAB_LEADER_ENABLED) {
            try { TabLeader.onVisibilityHidden(); } catch (e) { /* ignore */ }
        }
        registerWithCoordinator({ preferProcessor: false, visible: false, heartbeat: true });
    } else if (document.visibilityState === 'visible') {
        try {
            // 回到前台时尝试恢复 AudioContext（后台常被浏览器挂起）
            if (sharedAudioCtx && sharedAudioCtx.state === 'suspended') {
                sharedAudioCtx.resume().catch(() => {});
            }
            if (LEGACY_TAB_LEADER_ENABLED) TabLeader.onVisibilityVisible();
        } catch (e) { /* ignore */ }
        // 切回前台：请求成为唯一播放/全量上报 Tab
        registerWithCoordinator({ preferProcessor: true, visible: true }).then((response) => {
            if (response && response.isProcessor) {
                requestOffscreenWarmup().catch(() => {});
            }
        });
    }

    // 只有当页面隐藏超过 5 分钟（300000ms）才认为可能是休眠，否则只是普通的标签切换
    if (lastVisibilityState === 'hidden' && document.visibilityState === 'visible' && hiddenDuration > 300000) {
        debugLog("🔄 [GMGN 盯盘伴侣] 检测到长时间休眠恢复，正在重新初始化音频系统...");

        // 重新创建 BroadcastChannel（可能已断开）
        try {
            audioSyncChannel.close();
        } catch (e) { }
        audioSyncChannel = new BroadcastChannel('gmgn_audio_sync_channel');
        audioSyncChannel.onmessage = (event) => {
            const data = event.data;
            if (!data || typeof data !== 'object') return;
            if (LEGACY_TAB_LEADER_ENABLED) TabLeader.handleMessage(data);
            // 🔒 指纹去重（兜底安全网）
            if (data.type === 'EVENT_PLAYED') {
                otherTabPlayedEvents.set(data.key, Date.now());
            }
        };

        // 👑 休眠恢复后重新发起 Leader 竞选（先清理旧定时器，再重置状态）
        if (LEGACY_TAB_LEADER_ENABLED) {
            TabLeader.destroy();
            TabLeader._leaderId = null;
            TabLeader._initialized = false;
            TabLeader.init();
        }
        try {
            chrome.storage.local.get(['twitterAudioMappings', 'customAudios', 'defaultAudio', 'isMasterEnabled', 'enableTwitter', 'enableWallet', 'enableGmgn', 'enableDebot', 'enableOkx', 'globalVolume', 'twitterVolume', 'walletVolume', 'eventFilters', 'playDefaultUnmapped', 'playMappedGeneric', 'enableTTS', 'twitterTts', 'walletTts', 'walletFilters', 'walletDictionary', 'blockedWsChannels', 'debugLoggingEnabled', 'gmgnTwitterRemark', 'gmgnWalletRemark', 'gmgnWalletGroups', ...SITE_WALLET_CONFIG_KEYS], async (result) => {
                if (chrome.runtime.lastError) return;
            if (result.twitterAudioMappings) configCache.mappings = result.twitterAudioMappings;
            configCache.defaultAudio = result.defaultAudio || 'sounds/default.MP3';
            if (result.isMasterEnabled !== undefined) configCache.isMasterEnabled = result.isMasterEnabled !== false;
            if (result.enableTwitter !== undefined) configCache.enableTwitter = result.enableTwitter !== false;
            if (result.enableWallet !== undefined) configCache.enableWallet = result.enableWallet !== false;
            if (result.enableGmgn !== undefined || result.enableDebot !== undefined || result.enableOkx !== undefined) {
                applyPlatformFlags(
                    result.enableGmgn !== undefined ? result.enableGmgn : configCache.enableGmgn,
                    result.enableDebot !== undefined ? result.enableDebot : configCache.enableDebot,
                    result.enableOkx !== undefined ? result.enableOkx : configCache.enableOkx
                );
            }
            if (result.globalVolume !== undefined) configCache.globalVolume = result.globalVolume;
            if (result.twitterVolume !== undefined) configCache.twitterVolume = result.twitterVolume;
            if (result.walletVolume !== undefined) configCache.walletVolume = result.walletVolume;
            if (result.eventFilters) configCache.eventFilters = result.eventFilters;
            if (result.playDefaultUnmapped !== undefined) configCache.playDefaultUnmapped = result.playDefaultUnmapped !== false;
            if (result.playMappedGeneric !== undefined) configCache.playMappedGeneric = result.playMappedGeneric !== false;
            if (result.enableTTS !== undefined) configCache.enableTTS = result.enableTTS !== false;
            if (result.twitterTts) configCache.twitterTts = normalizeTtsConfig(result.twitterTts);
            if (result.walletTts) configCache.walletTts = normalizeTtsConfig(result.walletTts);
            if (result.walletFilters) configCache.walletFilters = result.walletFilters;
            if (result.walletDictionary) configCache.walletDictionary = result.walletDictionary;
            if (Array.isArray(result.blockedWsChannels)) configCache.blockedWsChannels = result.blockedWsChannels;
            configCache.debugLoggingEnabled = result.debugLoggingEnabled === true;
            applyGmgnRemarkToggles(result);
            syncChannelToggles();
            syncDebugToggle();

            if (result.customAudios) {
                // 🔥 关键修复：回收旧的 Blob URL，防止内存泄漏
                for (const key in configCache.customAudios) {
                    const oldData = configCache.customAudios[key].data;
                    if (typeof oldData === 'string' && oldData.startsWith('blob:')) {
                        URL.revokeObjectURL(oldData);
                    }
                }

                configCache.customAudios = result.customAudios;
                await convertBase64ToBlobUrl(configCache.customAudios);
            }

            initPreloadCache();
            syncMasterToggle();
            syncWsBlocklist();
            debugLog("✅ [GMGN 盯盘伴侣] 音频系统恢复完成:", {
                mappingCount: Object.keys(configCache.mappings).length,
                customAudioCount: Object.keys(configCache.customAudios).length
            });
        });
        } catch (e) {
            if (e.message && e.message.includes('Extension context invalidated')) {
                console.warn("🔄 [GMGN 盯盘伴侣] 插件已更新或重新加载，当前页面脚本已失效，请刷新页面以恢复监控！");
            } else {
                console.error(e);
            }
        }
    }

    lastVisibilityState = document.visibilityState;
    lastVisibilityChangeTime = now;
});

function syncMasterToggle() {
    syncChannelToggles();
}

function syncDebugToggle() {
    window.dispatchEvent(new CustomEvent('GMGN_DEBUG_TOGGLE', {
        detail: { enabled: configCache.debugLoggingEnabled === true }
    }));
}

/** 向 inject.js 广播 WSS 频道黑名单（页面 MAIN world 拦截 subscribe） */
function syncWsBlocklist() {
    const channels = Array.isArray(configCache.blockedWsChannels) ? configCache.blockedWsChannels : [];
    window.dispatchEvent(new CustomEvent('GMGN_WS_BLOCKLIST', { detail: { channels } }));
    syncInjectFilters();
}

function convertBase64ToBlobUrl(customAudiosObj) {
    for (const key in customAudiosObj) {
        const audioItem = customAudiosObj[key];
        if (typeof audioItem.data === 'string' && audioItem.data.startsWith('data:')) {
            try {
                // MV3 content script 禁止 fetch data: URI，改用 atob 手动解码
                const [header, b64] = audioItem.data.split(',');
                const mime = header.match(/data:(.*?);/)?.[1] || 'audio/mpeg';
                const binary = atob(b64);
                const bytes = new Uint8Array(binary.length);
                for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                const blob = new Blob([bytes], { type: mime });
                audioItem.data = URL.createObjectURL(blob);
            } catch (e) {
                console.error("[GMGN 盯盘伴侣] Blob 转换失败:", e);
            }
        }
    }
}

chrome.storage.local.get(['twitterAudioMappings', 'customAudios', 'defaultAudio', 'isMasterEnabled', 'enableTwitter', 'enableWallet', 'enableGmgn', 'enableDebot', 'enableOkx', 'globalVolume', 'twitterVolume', 'walletVolume', 'eventFilters', 'playDefaultUnmapped', 'playMappedGeneric', 'enableTTS', 'ttsVoice', 'ttsRate', 'ttsPitch', 'twitterTts', 'walletTts', 'walletFilters', 'walletDictionary', 'blockedWsChannels', 'debugLoggingEnabled', 'gmgnTwitterRemark', 'gmgnWalletRemark', 'gmgnWalletGroups', ...SITE_WALLET_CONFIG_KEYS], async (result) => { // 🌟 数组加了高级定制选项+旧版字段用于迁移
    if (result.twitterAudioMappings) configCache.mappings = result.twitterAudioMappings;
    if (result.defaultAudio) configCache.defaultAudio = result.defaultAudio;
    if (!configCache.defaultAudio) configCache.defaultAudio = 'sounds/default.MP3';
    // 布尔开关：统一用 !== false，避免 false 被错误当成未设置
    if (result.isMasterEnabled !== undefined) configCache.isMasterEnabled = result.isMasterEnabled !== false;
    if (result.enableTwitter !== undefined) configCache.enableTwitter = result.enableTwitter !== false;
    if (result.enableWallet !== undefined) configCache.enableWallet = result.enableWallet !== false;
    applyPlatformFlags(result.enableGmgn, result.enableDebot, result.enableOkx);
    if (result.globalVolume !== undefined) configCache.globalVolume = result.globalVolume;
    if (result.twitterVolume !== undefined) configCache.twitterVolume = result.twitterVolume;
    if (result.walletVolume !== undefined) configCache.walletVolume = result.walletVolume;
    if (Array.isArray(result.blockedWsChannels)) configCache.blockedWsChannels = result.blockedWsChannels;
    else configCache.blockedWsChannels = [];
    configCache.debugLoggingEnabled = result.debugLoggingEnabled === true;
    applyGmgnRemarkToggles(result);

    if (result.eventFilters) configCache.eventFilters = result.eventFilters;
    if (!configCache.eventFilters) configCache.eventFilters = { tweet: true, repost: true, reply: true, quote: true, other: true };
    if (configCache.eventFilters.other === undefined) configCache.eventFilters.other = true;

    // 🌟 赋值缓存
    if (result.playDefaultUnmapped !== undefined) configCache.playDefaultUnmapped = result.playDefaultUnmapped !== false;
    if (result.playMappedGeneric !== undefined) configCache.playMappedGeneric = result.playMappedGeneric !== false;
    else configCache.playMappedGeneric = true;
    if (result.enableTTS !== undefined) configCache.enableTTS = result.enableTTS !== false;
    configCache.twitterTts = normalizeTtsConfig(result.twitterTts, result);
    configCache.walletTts = normalizeTtsConfig(result.walletTts, result);
    if (result.walletFilters) configCache.walletFilters = result.walletFilters;
    if (result.walletDictionary) configCache.walletDictionary = result.walletDictionary;

    // ════════════════════════════════════════════════════════════
    // 🔄 一次性存储迁移（旧版 → 新版），迁移完成后回写并清除旧字段
    // ════════════════════════════════════════════════════════════
    const migrationWrites = {};  // 需要写入的新字段
    const migrationDeletes = []; // 需要清除的旧字段

    // 1️⃣ TTS 配置迁移：旧版 ttsVoice/ttsRate/ttsPitch → 新版 twitterTts/walletTts
    if (!result.twitterTts && (result.ttsVoice || result.ttsRate || result.ttsPitch)) {
        const migrated = normalizeTtsConfig(null, result);
        configCache.twitterTts = migrated;
        configCache.walletTts = { ...migrated };
        migrationWrites.twitterTts = migrated;
        migrationWrites.walletTts = { ...migrated };
        migrationDeletes.push('ttsVoice', 'ttsRate', 'ttsPitch');
        debugLog("🔄 [GMGN 盯盘伴侣 - 迁移] TTS 配置已从旧版迁移:", migrated);
    } else {
        // 语速规范化到三档（较快/极快/闪电），保留用户已选档位
        const tNorm = normalizeTtsConfig(result.twitterTts, result);
        const wNorm = normalizeTtsConfig(result.walletTts, result);
        if (!result.twitterTts || (result.twitterTts && result.twitterTts.rate !== tNorm.rate)) {
            migrationWrites.twitterTts = tNorm;
            configCache.twitterTts = tNorm;
        } else {
            configCache.twitterTts = tNorm;
        }
        if (!result.walletTts || (result.walletTts && result.walletTts.rate !== wNorm.rate)) {
            migrationWrites.walletTts = wNorm;
            configCache.walletTts = wNorm;
        } else {
            configCache.walletTts = wNorm;
        }
    }

    // 2️⃣ 音量迁移：旧版 globalVolume → 新版 twitterVolume/walletVolume
    if (result.globalVolume !== undefined && result.twitterVolume === undefined) {
        configCache.twitterVolume = result.globalVolume;
        configCache.walletVolume = result.globalVolume;
        migrationWrites.twitterVolume = result.globalVolume;
        migrationWrites.walletVolume = result.globalVolume;
        debugLog("🔄 [GMGN 盯盘伴侣 - 迁移] 音量已从 globalVolume 迁移:", result.globalVolume);
    }

    // 3️⃣ 钱包过滤器迁移：旧版 sell:true → 新版 sellReduce/sellClear
    if (result.walletFilters && result.walletFilters.sell !== undefined && result.walletFilters.sellReduce === undefined) {
        const oldSell = result.walletFilters.sell;
        configCache.walletFilters.sellReduce = oldSell;
        configCache.walletFilters.sellClear = oldSell;
        delete configCache.walletFilters.sell;
        migrationWrites.walletFilters = configCache.walletFilters;
        debugLog("🔄 [GMGN 盯盘伴侣 - 迁移] 卖出过滤器已拆分:", { sellReduce: oldSell, sellClear: oldSell });
    }

    // 4️⃣ defaultAudio 迁移：确保 storage 中有值
    if (!result.defaultAudio) {
        migrationWrites.defaultAudio = 'sounds/default.MP3';
    }

    // 执行回写（仅在有迁移项时触发一次 set + remove）
    if (Object.keys(migrationWrites).length > 0) {
        chrome.storage.local.set(migrationWrites, () => {
        debugLog("✅ [GMGN 盯盘伴侣 - 迁移] 已回写新版配置:", Object.keys(migrationWrites));
        });
    }
    if (migrationDeletes.length > 0) {
        chrome.storage.local.remove(migrationDeletes, () => {
        debugLog("🗑️ [GMGN 盯盘伴侣 - 迁移] 已清除旧版字段:", migrationDeletes);
        });
    }
    // ════════════════════════════════════════════════════════════

    if (result.customAudios) {
        configCache.customAudios = result.customAudios;
        await convertBase64ToBlobUrl(configCache.customAudios);
    }

    // 🌟 在数据加载完毕后，立刻执行预热
    initPreloadCache();
    // warmupTTSVoice(); 已废弃，现采用双层缓存网络 TTS

    isCacheReady = true;
    syncChannelToggles();
    syncWsBlocklist();
    syncDebugToggle();
    syncInjectFilters();
    prefetchWalletChainSpeakAs();

    debugLog("⚙️ [GMGN 盯盘伴侣] 配置加载完成:", {
        mappingCount: Object.keys(configCache.mappings).length,
        customAudioCount: Object.keys(configCache.customAudios).length,
        isMasterEnabled: configCache.isMasterEnabled,
        playDefaultUnmapped: configCache.playDefaultUnmapped,
        blockedWsChannels: (configCache.blockedWsChannels || []).length
    });

    if (pendingWsMessages.length > 0) {
        const queued = pendingWsMessages.slice();
        pendingWsMessages = [];
        // 配置就绪后重放排队事件（须调用现有 handleTwitterMsg，勿引用已删除的 processTwitterMessage）
        queued.forEach((pendingE) => {
            try {
                handleTwitterMsg(pendingE);
            } catch (e) {
                console.warn('⚠️ [GMGN 盯盘伴侣] 重放排队推特消息失败:', e);
            }
        });
    }
    if (pendingWalletMessages.length > 0) {
        const queuedWalletMessages = pendingWalletMessages.slice();
        pendingWalletMessages = [];
        queuedWalletMessages.forEach((pendingE) => {
            try {
                handleWalletMsg(pendingE);
            } catch (e) {
                console.warn('⚠️ [GMGN 盯盘伴侣] 重放排队钱包消息失败:', e);
            }
        });
    }
});

chrome.storage.onChanged.addListener(async (changes, namespace) => {
    // 增加防御性校验：如果上下文已丢失，直接阻断后续的异步逻辑
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) return;
    if (namespace === 'local') {
        let needsPreload = false;

        if (changes.twitterAudioMappings) {
            configCache.mappings = changes.twitterAudioMappings.newValue || {};
            needsPreload = true;
            syncInjectFilters();
        }
        if (changes.globalVolume) configCache.globalVolume = changes.globalVolume.newValue;
        if (changes.twitterVolume) configCache.twitterVolume = changes.twitterVolume.newValue;
        if (changes.walletVolume) configCache.walletVolume = changes.walletVolume.newValue;
        if (changes.eventFilters) configCache.eventFilters = changes.eventFilters.newValue;
        // ⚠️ 布尔开关必须用 `key in changes`，不能靠 if(changes.x)（对象恒真，但写法易踩坑）
        let channelToggleChanged = false;
        if ('isMasterEnabled' in changes) {
            configCache.isMasterEnabled = changes.isMasterEnabled.newValue !== false;
            channelToggleChanged = true;
        }
        if ('enableTwitter' in changes) {
            configCache.enableTwitter = changes.enableTwitter.newValue !== false;
            channelToggleChanged = true;
            debugLog('🎚️ [GMGN 盯盘伴侣] enableTwitter →', configCache.enableTwitter);
        }
        if ('enableWallet' in changes) {
            configCache.enableWallet = changes.enableWallet.newValue !== false;
            channelToggleChanged = true;
            debugLog('🎚️ [GMGN 盯盘伴侣] enableWallet →', configCache.enableWallet);
        }
        if ('enableGmgn' in changes || 'enableDebot' in changes || 'enableOkx' in changes) {
            applyPlatformFlags(
                'enableGmgn' in changes ? changes.enableGmgn.newValue : configCache.enableGmgn,
                'enableDebot' in changes ? changes.enableDebot.newValue : configCache.enableDebot,
                'enableOkx' in changes ? changes.enableOkx.newValue : configCache.enableOkx
            );
            channelToggleChanged = true;
            const enabled = isCurrentPlatformEnabled();
            registerWithCoordinator({
                preferProcessor: enabled && isPageVisibleNow(),
                visible: isPageVisibleNow(),
                heartbeat: !(enabled && isPageVisibleNow())
            });
        }
        if ('debugLoggingEnabled' in changes) {
            configCache.debugLoggingEnabled = changes.debugLoggingEnabled.newValue === true;
            syncDebugToggle();
        }
        if (channelToggleChanged) syncChannelToggles();

        if (changes.blockedWsChannels) {
            configCache.blockedWsChannels = Array.isArray(changes.blockedWsChannels.newValue)
                ? changes.blockedWsChannels.newValue
                : [];
            syncWsBlocklist();
        }
        // 🌟 监听开关变动更新缓存
        if ('playDefaultUnmapped' in changes) {
            configCache.playDefaultUnmapped = changes.playDefaultUnmapped.newValue !== false;
        }
        if ('playMappedGeneric' in changes) {
            configCache.playMappedGeneric = changes.playMappedGeneric.newValue !== false;
        }
        if ('enableTTS' in changes) {
            configCache.enableTTS = changes.enableTTS.newValue !== false;
        }
        if (changes.twitterTts) configCache.twitterTts = normalizeTtsConfig(changes.twitterTts.newValue);
        if (changes.walletTts) {
            configCache.walletTts = normalizeTtsConfig(changes.walletTts.newValue);
            prefetchWalletChainSpeakAs();
        }
        if (changes.walletFilters) {
            configCache.walletFilters = changes.walletFilters.newValue;
            syncInjectFilters();
            prefetchWalletChainSpeakAs();
        }
        if (changes.walletDictionary) {
            configCache.walletDictionary = changes.walletDictionary.newValue;
            syncInjectFilters();
        }
        if (changes[GMGN_REMARK_STORAGE_KEY]) {
            onGmgnRemarkStorageChanged(changes[GMGN_REMARK_STORAGE_KEY].newValue);
        }
        if ('gmgnTwitterRemark' in changes) {
            configCache.gmgnTwitterRemark = changes.gmgnTwitterRemark.newValue === true;
        }
        if ('gmgnWalletRemark' in changes) {
            configCache.gmgnWalletRemark = changes.gmgnWalletRemark.newValue === true;
            // 切换后 inject 层的钱包字典过滤要同步开 / 关
            syncInjectFilters();
        }
        if (SITE_WALLET_CONFIG_KEYS.some((key) => key in changes)) {
            const next = {};
            SITE_WALLET_CONFIG_KEYS.forEach((key) => {
                if (key in changes) next[key] = changes[key].newValue;
            });
            applyGmgnRemarkToggles(next);
            syncInjectFilters();
        }
        if (changes[SITE_WALLET_STORAGE_KEY]) {
            onSiteWalletStorageChanged(changes[SITE_WALLET_STORAGE_KEY].newValue);
        }
        if ('gmgnWalletGroups' in changes) {
            const next = changes.gmgnWalletGroups.newValue;
            configCache.gmgnWalletGroups = Array.isArray(next) ? next : [];
            syncInjectFilters();
        }
        if (changes.customAudios) {
            const oldAudios = configCache.customAudios;
            for (const key in oldAudios) {
                const oldData = oldAudios[key].data;
                if (typeof oldData === 'string' && oldData.startsWith('blob:')) {
                    URL.revokeObjectURL(oldData);
                }
            }
            configCache.customAudios = changes.customAudios.newValue || {};
            await convertBase64ToBlobUrl(configCache.customAudios);
            needsPreload = true;
        }

        // 🌟 配置有任何变动，立刻重新刷新预热池
        if (needsPreload) {
            initPreloadCache();
        }
    }
});

// 🎤 云端 TTS 极速播放引擎 (AudioPool 池化版 + 双层缓存) — 仅占用 TtsChannel
// 后台页 / 页内 NotAllowed → 自动降级 Offscreen 播报
async function playNetworkTTS(textItems, source = 'twitter', onComplete = null, diagnosticContext = {}) {
    const items = Array.isArray(textItems) ? textItems : [textItems];
    if (items.length === 0 || !items[0]) {
        if (onComplete) onComplete();
        return;
    }
    const traceId = createDiagnosticTrace(source);
    const traceContext = { ...diagnosticContext, traceId };
    const ttsStartedAt = performance.now();
    diagnosticLog('tts_start', {
        ...traceContext,
        source,
        texts: items.map((item) => String(item)),
        segmentCount: items.length
    });
    if (!OFFSCREEN_AUDIO_ONLY) await ensureAudioContextRunning();
    debugLog(`🔊 [GMGN 盯盘伴侣 - TTS (${source})] 准备播报:`, items.join(' → '), {
        background: isPageBackgrounded()
    });

    const defaultVol = configCache.globalVolume !== undefined ? configCache.globalVolume : 1;
    const targetVolume = source === 'wallet'
        ? (configCache.walletVolume !== undefined ? configCache.walletVolume : defaultVol)
        : (configCache.twitterVolume !== undefined ? configCache.twitterVolume : defaultVol);
    const ttsVol = Math.min(targetVolume * 1.2, 1.5);

    const fetchAudioBlob = async (textChunk) => {
        const segmentStartedAt = performance.now();
        const result = await loadTtsAudioBlob(textChunk, source);
        const blob = result.blob;
        diagnosticLog('tts_segment_ready', {
            ...traceContext,
            source,
            text: String(textChunk),
            cacheHit: result.cacheHit,
            sharedRequest: result.sharedRequest,
            elapsedMs: Math.round(performance.now() - segmentStartedAt),
            bytes: blob && blob.size
        });
        return blob;
    };

    const playFallback = (error) => {
        diagnosticLog('tts_failed', {
            ...traceContext,
            source,
            elapsedMs: Math.round(performance.now() - ttsStartedAt),
            error: String(error && error.message ? error.message : error)
        });
        if (isExpectedExtensionError(error)) {
            reportExtensionMessageFailure('TTS 播放权已失效', error);
            if (onComplete) onComplete({ ok: false, error: getExtensionErrorMessage(error) });
            return;
        }
        // 钱包：preset1 等文件可能是「推特新消息」人声，失败时只播纯音「滴」，避免语义误导
        if (source === 'wallet') {
            console.warn("⚠️ [GMGN 盯盘伴侣 - TTS] 钱包播报失败，降级为短滴提示音:", error && (error.message || error));
            playViaOffscreen('tts', [{ kind: 'beep' }], targetVolume, onComplete, source, traceContext);
            return;
        }
        console.warn("⚠️ [GMGN 盯盘伴侣 - TTS] 推特播报失败，降级到默认提示音:", error && (error.message || error));
        const fallbackAudio = configCache.defaultAudio || 'sounds/default.MP3';
        playChannelAudio(chrome.runtime.getURL(fallbackAudio), 'tts', source, null, onComplete, traceContext);
    };

    async function toSeamlessBlobs(blobs) {
        const valid = (Array.isArray(blobs) ? blobs : [blobs]).filter(Boolean);
        if (valid.length === 0) return [];
        try {
            const stitched = await stitchTtsBlobs(valid);
            if (stitched) return [stitched];
        } catch (error) {
            debugLog('⚠️ [GMGN 盯盘伴侣 - TTS] 段拼接失败，回退逐段播放', error && error.message);
        }
        return valid;
    }

    // 所有片段立即并行查缓存/请求；钱包多段按顺序渐进播放，不等待慢片段全部生成。
    const segmentPromises = items.map((item) => fetchAudioBlob(item).catch(() => null));
    if (source === 'wallet' && items.length > 1 && (OFFSCREEN_AUDIO_ONLY || isPageBackgrounded())) {
        try {
            let dispatchChain = Promise.resolve();
            await playWalletSegmentGroups(segmentPromises, async (blobs, group) => {
                const previousDispatch = dispatchChain;
                let releaseDispatch;
                dispatchChain = new Promise((resolve) => {
                    releaseDispatch = resolve;
                });
                await previousDispatch;
                let dispatched = false;
                if (group.startIndex === 0) {
                    diagnosticLog('tts_progressive_start', {
                        ...traceContext,
                        source,
                        elapsedMs: Math.round(performance.now() - ttsStartedAt),
                        segmentCount: group.totalSegments
                    });
                }
                try {
                    const playBlobs = await toSeamlessBlobs(blobs);
                    if (playBlobs.length === 0) {
                        throw new Error(`segment_${group.startIndex}_unavailable`);
                    }
                    return await playViaOffscreen(
                        'tts',
                        playBlobs,
                        ttsVol,
                        null,
                        source,
                        {
                            ...traceContext,
                            progressive: true,
                            segmentIndex: group.startIndex,
                            segmentGroupSize: group.segmentCount,
                            segmentCount: group.totalSegments,
                            stitched: playBlobs.length === 1 && blobs.length > 1
                        },
                        {
                            segmentGapMs: 0,
                            onDispatched: () => {
                                dispatched = true;
                                releaseDispatch();
                            }
                        }
                    );
                } finally {
                    if (!dispatched) releaseDispatch();
                }
            }, { greedy: true });
            diagnosticLog('tts_ready', {
                ...traceContext,
                source,
                elapsedMs: Math.round(performance.now() - ttsStartedAt),
                requestedSegments: items.length,
                validSegments: items.length,
                progressive: true
            });
            if (onComplete) onComplete({ ok: true, progressive: true });
        } catch (error) {
            playFallback(error);
        }
        return;
    }

    let validBlobs = [];
    try {
        const blobs = await Promise.all(segmentPromises);
        validBlobs = blobs.filter(b => b !== null);
        if (validBlobs.length === 0) throw new Error('所有 TTS 段获取失败');
        if (source === 'wallet' && validBlobs.length > 1) {
            validBlobs = await toSeamlessBlobs(validBlobs);
        }
        diagnosticLog('tts_ready', {
            ...traceContext,
            source,
            elapsedMs: Math.round(performance.now() - ttsStartedAt),
            requestedSegments: items.length,
            validSegments: validBlobs.length
        });
    } catch (error) {
        playFallback(error);
        return;
    }

    // 🌙 后台：直接 Offscreen（页内几乎必被 Chrome 禁声）
    if (OFFSCREEN_AUDIO_ONLY || isPageBackgrounded()) {
        await playViaOffscreen('tts', validBlobs, ttsVol, onComplete, source, traceContext);
        return;
    }

    // 仅打断页内 TTS 通道，不影响专属铃
    interruptTtsAudio();

    const playLocalTts = () => {
        AudioPool.play((player) => {
            setChannelActivePlayer('tts', player);
            player.crossOrigin = "anonymous";

            let blobUrls = [];
            player.__blobUrls = blobUrls;
            const isTtsOwner = () => getChannelActivePlayer('tts') === player;

            const playSegment = (idx) => {
                if (!isTtsOwner()) {
                    blobUrls.forEach(u => URL.revokeObjectURL(u));
                    return;
                }

                if (idx >= validBlobs.length) {
                    blobUrls.forEach(u => URL.revokeObjectURL(u));
                    player.__blobUrls = null;
                    if (isTtsOwner()) setChannelActivePlayer('tts', null);
                    releaseAudioAfterQuietTail(player, () => {
                        AudioPool.release(player);
                        if (onComplete) onComplete();
                    });
                    return;
                }

                const url = URL.createObjectURL(validBlobs[idx]);
                blobUrls.push(url);
                player.src = url;
                applyGainToAudio(player, 0.0001, { fadeIn: false });

                player.onended = () => {
                    if (!isTtsOwner()) {
                        blobUrls.forEach(u => URL.revokeObjectURL(u));
                        return;
                    }
                    muteGainInstant(player);
                    const nextIdx = idx + 1;
                    if (nextIdx >= validBlobs.length) {
                        playSegment(nextIdx);
                        return;
                    }
                    setTimeout(() => {
                        if (isTtsOwner()) playSegment(nextIdx);
                    }, AUDIO_SEGMENT_GAP_MS);
                };

                player.onerror = () => {
                    blobUrls.forEach(u => URL.revokeObjectURL(u));
                    player.__blobUrls = null;
                    const isOwner = isTtsOwner();
                    if (isOwner) setChannelActivePlayer('tts', null);
                    AudioPool.release(player);
                    if (isOwner && onComplete) onComplete();
                };

                player.play().then(() => {
                    if (!isTtsOwner()) return;
                    fadeInAfterPlay(player, ttsVol, () => {
                        if (isTtsOwner()) scheduleAudioTailFade(player, ttsVol);
                    });
                }).catch(async (e) => {
                    blobUrls.forEach(u => URL.revokeObjectURL(u));
                    player.__blobUrls = null;
                    const isOwner = isTtsOwner();
                    if (isOwner) setChannelActivePlayer('tts', null);
                    try { AudioPool.release(player); } catch (err) { /* ignore */ }

                    if (e.name === 'NotAllowedError') {
                        console.warn('🔇 [GMGN 盯盘伴侣 - TTS] 页内 NotAllowed → Offscreen 兜底');
                        // 不再因 NotAllowed 弃权：Offscreen 可继续由本 Leader 驱动调度
                        await playViaOffscreen('tts', validBlobs, ttsVol, onComplete, source);
                        return;
                    }
                    console.warn("⚠️ [GMGN 盯盘伴侣 - TTS] 播放段失败:", e.name);
                    if (isOwner && onComplete) onComplete();
                });
            };

            playSegment(0);
        });
    };

    playLocalTts();
}

/**
 * 按通道播放文件音频
 * @param {'exclusive'|'tts'} channel
 */
function playChannelAudio(src, channel = 'tts', source = 'twitter', ttsFallbackText = null, onComplete = null, diagnostic = {}) {
    if (!src) {
        if (onComplete) onComplete();
        return;
    }
    const defaultVol = configCache.globalVolume !== undefined ? configCache.globalVolume : 1;
    const targetVolume = source === 'wallet'
        ? (configCache.walletVolume !== undefined ? configCache.walletVolume : defaultVol)
        : (configCache.twitterVolume !== undefined ? configCache.twitterVolume : defaultVol);

    const playUrl = blobCache.get(src) || src;
    const finalUrl = playUrl || src;
    const offChannel = channel === 'exclusive' ? 'exclusive' : 'tts';

    // 🌙 后台：直接 Offscreen
    if (OFFSCREEN_AUDIO_ONLY || isPageBackgrounded()) {
        playViaOffscreen(offChannel, finalUrl, targetVolume, onComplete, source, diagnostic);
        return;
    }

    ensureAudioContextRunning();
    if (channel === 'exclusive') interruptExclusiveAudio();
    else interruptTtsAudio();

    AudioPool.play((player) => {
        setChannelActivePlayer(channel, player);

        if (finalUrl.startsWith('blob:') || finalUrl.startsWith('data:')) {
            player.crossOrigin = "anonymous";
        } else {
            player.crossOrigin = null;
        }

        player.src = finalUrl;
        applyGainToAudio(player, 0.0001, { fadeIn: false });

        const isOwner = () => getChannelActivePlayer(channel) === player;

        player.onended = () => {
            const owner = isOwner();
            if (owner) setChannelActivePlayer(channel, null);
            releaseAudioAfterQuietTail(player, () => {
                AudioPool.release(player);
                if (owner && onComplete) onComplete();
            });
        };

        player.onerror = (e) => {
            console.warn("⚠️ [GMGN 盯盘伴侣] 音频播放错误:", e);
            const owner = isOwner();
            if (owner) setChannelActivePlayer(channel, null);
            AudioPool.release(player);
            if (!owner) return;
            if (ttsFallbackText) {
                playNetworkTTS(ttsFallbackText, source, onComplete);
            } else if (onComplete) {
                onComplete();
            }
        };

        player.play().then(() => {
            if (!isOwner()) return;
            fadeInAfterPlay(player, targetVolume, () => {
                if (isOwner()) scheduleAudioTailFade(player, targetVolume);
            });
        }).catch((e) => {
            const owner = isOwner();
            if (owner) setChannelActivePlayer(channel, null);
            try { AudioPool.release(player); } catch (err) { /* ignore */ }

            if (e.name === 'NotAllowedError') {
                console.warn('🔇 [GMGN 盯盘伴侣] 页内 NotAllowed → Offscreen 兜底', { channel });
                playViaOffscreen(offChannel, finalUrl, targetVolume, (ttsFallbackText && onComplete)
                    ? () => {
                        // 文件 offscreen 结束后若仍需 TTS 兜底（极少）
                        if (onComplete) onComplete();
                    }
                    : onComplete, source);
                return;
            }
            console.error("❌ [GMGN 盯盘伴侣] 音频播放失败:", { error: e.name, message: e.message });
            if (!owner) return;
            if (ttsFallbackText) {
                playNetworkTTS(ttsFallbackText, source, onComplete);
            } else if (onComplete) {
                onComplete();
            }
        });
    });

    if (!blobCache.has(src)) {
        warmupAudio(src);
    }
}

/** 专属铃通道：不驱动 TTS 调度器 onComplete */
function playExclusiveAudio(src, onComplete = null, diagnostic = {}) {
    playChannelAudio(src, 'exclusive', 'twitter', null, onComplete, diagnostic);
}

/** 兼容旧调用：默认走 TTS 通道（default ding / 降级音） */
function playConcurrentAudio(src, source = 'twitter', ttsFallbackText = null, onComplete = null) {
    playChannelAudio(src, 'tts', source, ttsFallbackText, onComplete);
}

/**
 * TTS 通道推特播报（入参应为 filterTwitterTtsTriggers 之后的列表）
 * 专属铃已在 triggerTwitter / releaseAndNext 旁路触发，此处只负责念名或 default ding
 */
function playTwitterDirectly(triggers, fingerprints) {
    let coordinatorEventIds = Array.from(new Set((fingerprints || []).filter(Boolean)));
    const onComplete = (result = { ok: true }) => {
        if (result && result.ok === false) {
            requestCoordinatorRetry(coordinatorEventIds, result.error);
        } else {
            notifyCoordinatorComplete(coordinatorEventIds);
        }
        DynamicPlaybackScheduler.releaseAndNext();
    };

    // 🔒 二次校验：调度器排队期间，其他 Tab 可能已经播放了此事件
    if (fingerprints.length > 0 && fingerprints.every(fp => wasPlayedByOtherTab(fp))) {
        debugLog("🔒 [GMGN 盯盘伴侣 - Scheduler] 推特事件已被其他 Tab 播放，跳过");
        onComplete();
        return;
    }

    const now = Date.now();

    // 👑 1. TTL 过滤
    const validTriggers = triggers.filter(t => (now - (t._queuedAt || now)) < TWITTER_EVENT_TTL_MS);
    if (validTriggers.length === 0) {
        onComplete();
        return;
    }

    // 👑 2. 仅过滤无效 trigger；多 Tab 副本由 Background eventId 去重
    const playableTriggers = validTriggers.filter(t => t && typeof t.id === 'string');

    // 👑 3. 超载截断分批：>5 放回 Batch
    const TWITTER_MAX_BATCH = 5;
    let currentTriggers = playableTriggers;
    if (playableTriggers.length > TWITTER_MAX_BATCH) {
        currentTriggers = playableTriggers.slice(0, TWITTER_MAX_BATCH);
        const remaining = playableTriggers.slice(TWITTER_MAX_BATCH);
        const remainingEventIds = new Set(
            remaining.map((trigger) => trigger && trigger._coordinatorEventId).filter(Boolean)
        );
        coordinatorEventIds = coordinatorEventIds.filter((eventId) => !remainingEventIds.has(eventId));
        debugLog(`✂️ [GMGN 盯盘伴侣] 推特截断分批：本轮 ${currentTriggers.length} 条，剩余 ${remaining.length} 条放回队列`);
        TwitterBatch.add(remaining, null);
    }

    // 收集 TTS 人名 / 关 TTS 时的 default ding
    const ttsNameCounts = new Map();
    let needsDefaultDing = false;

    currentTriggers.forEach(trigger => {
        if (!trigger || typeof trigger.id !== 'string') return;
        if (!isTwitterEventAllowed(trigger)) return;

        const decision = classifyTwitterPlay(trigger);
        // 双保险：专属铃能响的账号绝不念名；没铃才走 TTS
        if (decision.playExclusive || decision.playTts !== true) return;

        // 与 _extractTwitterNames 一致地标记插槽，保证预热文本与实际播报文本相同（缓存命中）
        const speakerName = markSpeechSlot(decision.speakerName);

        if (configCache.enableTTS !== false) {
            ttsNameCounts.set(speakerName, (ttsNameCounts.get(speakerName) || 0) + 1);
        } else {
            // 关 TTS：未配置 / 通用音 / 丢失自定义 → 播 default.MP3
            needsDefaultDing = true;
        }
    });

    fingerprints.forEach(fp => markEventPlayed(fp));

    try {
        const ttsNames = Array.from(ttsNameCounts.keys());
        const ttsLabels = Array.from(ttsNameCounts.entries())
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([name, count]) => count > 1 ? `${name}${count}条` : name);

        // 超载概括：>3 位不同博主 → 合并念「一起发推啦」（专属铃已在旁路响过最新 1 个）
        if (ttsNames.length > 3) {
            const overloadText = `${ttsLabels.join('、')}一起发推啦`;
            debugLog(`🚨 [GMGN 盯盘伴侣] 推特 TTS 超载 (${ttsNames.length} 人)，概括播报: "${overloadText}"`);
            playNetworkTTS(overloadText, 'twitter', onComplete, { eventIds: coordinatorEventIds });
            return;
        }

        if (ttsNames.length > 0) {
            const mergedNames = ttsLabels.join('、');
            debugLog(`✅ [GMGN 盯盘伴侣 - 已播报] 推特 TTS: "${mergedNames} 发推啦"`);
            playNetworkTTS(`${mergedNames} 发推啦`, 'twitter', onComplete, { eventIds: coordinatorEventIds });
            return;
        }

        if (needsDefaultDing) {
            debugLog(`✅ [GMGN 盯盘伴侣 - 已播报] 推特 default ding（TTS 已关）`);
            playChannelAudio(
                chrome.runtime.getURL(configCache.defaultAudio || 'sounds/default.MP3'),
                'tts',
                'twitter',
                null,
                onComplete,
                { eventIds: coordinatorEventIds }
            );
            return;
        }

        debugLog(`⏭️ [GMGN 盯盘伴侣 - 跳过] 推特 TTS 通道无发声项，释放调度器`);
        onComplete();
    } catch (error) {
        console.error("[GMGN 盯盘伴侣] 推特 TTS 播放异常:", error);
        onComplete();
    }
}

function handleTwitterMsg(e) {
    const detail = e && e.detail ? e.detail : {};
    const triggers = Array.isArray(detail.triggers) ? detail.triggers : [];
    if (!e || e.__gmgnCoordinated !== true) {
        if (!canSubmitMonitorEvents()) return;
        const eventId = detail.eventId || `twitter_fallback_${hashMonitorPayload(triggers)}`;
        const semanticKey = detail.semanticKey || `twitter_semantic_${hashMonitorPayload(
            triggers.map((trigger) => ({
                id: TwitterPlayPriority
                    ? TwitterPlayPriority.normalizeTwitterId(trigger && trigger.id)
                    : String(trigger && trigger.id || '').trim().replace(/^@+/, '').toLowerCase(),
                tw: String(trigger && trigger.tw || 'unknown').toLowerCase()
            })).sort((left, right) => `${left.id}:${left.tw}`.localeCompare(`${right.id}:${right.tw}`))
        )}`;
        submitMonitorEvent('twitter', eventId, { triggers, semanticKey });
        return;
    }
    const triggerIds = triggers.map(t => t && t.id ? t.id.trim().toLowerCase() : '').filter(Boolean);
    const triggerLabel = triggers.map(t => t && t.id ? `${t.id}(${t.tw || '?'})` : '?').join(', ');

    const eventFingerprint = e.__gmgnEventId || `tw_${triggerIds.sort().join(',')}`;
    const alreadyPlayed = wasPlayedByOtherTab(eventFingerprint);

    debugLog(`📡 [GMGN 盯盘伴侣 - 推特信号] 收到 ${triggers.length} 条并发消息直通调度引擎 | ${triggerLabel}`, {
        fingerprint: eventFingerprint,
        masterOn: configCache.isMasterEnabled,
        twitterOn: configCache.enableTwitter,
        cacheReady: isCacheReady,
        otherTabPlayed: alreadyPlayed,
        willQueue: configCache.isMasterEnabled && configCache.enableTwitter && !alreadyPlayed && isCacheReady
    });

    if (!hasLiveExtensionContext()) {
        deactivateInvalidExtensionContext('no_runtime');
        return;
    }

    if (!configCache.isMasterEnabled || !configCache.enableTwitter || alreadyPlayed) return;
    if (!isCacheReady) {
        markCoordinatorEventScheduled(eventFingerprint);
        pendingWsMessages.push(e);
        return;
    }

    try {
        // 🔒 先广播指纹给其他 Tab，抢占去重窗口（先广播再入队）
        markEventPlayed(eventFingerprint);
        // 🚀 首发消息 0 延时，占线动态批处理合并！
        DynamicPlaybackScheduler.triggerTwitter(triggers, eventFingerprint);
    } catch (error) {
        if (isExpectedExtensionError(error)) {
            deactivateInvalidExtensionContext(error);
        } else {
            console.error("[GMGN 盯盘伴侣] 推特调度异常捕获:", error);
        }
    }
}

window.addEventListener('TWITTER_WS_MSG_RECEIVED', handleTwitterMsg);

const walletLastPlayed = new Map();
const pendingWalletSellConfirms = new Map();
const WALLET_SELL_CONFIRM_WAIT_MS = 1200;

// ════════════════════════════════════════════════════════════
// 🧊 钱包用户可配置冷却引擎（精确事件去重由 Background 协调器负责）
// ════════════════════════════════════════════════════════════
const userTokenCooldown = new Map();
const userAddrCooldown = new Map();
// 👥 多钱包同买提醒：按 链+CA 统计统计时长内的不同关注钱包
const multiWalletBuyTracker = GmgnMultiWalletBuy.createTracker();

function playShortBeep(source = 'wallet', eventId = null) {
    const volume = source === 'wallet'
        ? (configCache.walletVolume !== undefined ? configCache.walletVolume : 1.0)
        : (configCache.twitterVolume !== undefined ? configCache.twitterVolume : 1.0);
    markCoordinatorEventScheduled(eventId);
    playViaOffscreen('exclusive', [{ kind: 'beep' }], volume, () => {
        notifyCoordinatorComplete([eventId]);
    }, source, eventId ? { eventIds: [eventId] } : {});
}

function logWalletSkip(reason, item, details = {}) {
    if (item && item.s === 'sell' && item.cnt === 'confirm') {
        const txStateKey = buildWalletTransactionKey(item);
        if (txStateKey && pendingWalletSellConfirms.has(txStateKey)) {
            cancelPendingWalletSell(txStateKey, true);
            walletLastPlayed.set(txStateKey, true);
        }
    }
    const summary = {
        txHash: item && item.h,
        activityId: item && (item.id || item.si),
        token: item && item.bs,
        walletStage: item && item.cnt,
        ...details
    };
    debugLog(`[GMGN 盯盘伴侣 - 钱包过滤] ${reason}`, summary);
    diagnosticLog(reason === '消息缺少钱包地址或代币名' ? 'wallet_malformed' : 'wallet_filtered', {
        source: 'wallet',
        reason,
        ...summary,
        ...(reason === '消息缺少钱包地址或代币名' ? { rawItem: item || null } : {})
    });
}

function cancelPendingWalletSell(txStateKey, complete = false) {
    const record = txStateKey ? pendingWalletSellConfirms.get(txStateKey) : null;
    if (!record) return null;
    clearTimeout(record.timer);
    pendingWalletSellConfirms.delete(txStateKey);
    if (complete) {
        notifyCoordinatorComplete(getWalletCoordinatorEventIds(record.item));
    }
    return record.item;
}

function schedulePendingWalletSell(item) {
    if (!item || !item.txStateKey) return;
    cancelPendingWalletSell(item.txStateKey);
    // processed 等待 confirm 的窗口内先准备高复用的钱包名片段。
    prefetchTTSToCache(markSpeechSlot(item.rename), 'wallet');
    const record = { item, timer: null };
    record.timer = setTimeout(() => {
        if (pendingWalletSellConfirms.get(item.txStateKey) !== record) return;
        pendingWalletSellConfirms.delete(item.txStateKey);

        // confirm 异常缺失时只能按减仓兜底；用户关闭减仓时保持静默。
        if (configCache.walletFilters && configCache.walletFilters.sellReduce === false) {
            walletLastPlayed.set(item.txStateKey, true);
            notifyCoordinatorComplete(getWalletCoordinatorEventIds(item));
            return;
        }

        item.cnt = null;
        item.ooc = 0;
        item._processingState = 'processing_sell';
        item._successState = true;
        walletLastPlayed.set(item.txStateKey, 'processing_sell');
        diagnosticLog('wallet_sell_confirm_timeout', {
            source: 'wallet',
            eventIds: getWalletCoordinatorEventIds(item),
            txHash: item.txHash,
            token: item.tokenSymbol,
            waitMs: WALLET_SELL_CONFIRM_WAIT_MS
        });
        DynamicPlaybackScheduler.triggerWallet(item);
    }, WALLET_SELL_CONFIRM_WAIT_MS);
    pendingWalletSellConfirms.set(item.txStateKey, record);
}

function settleWalletPlayback(items, success) {
    items.filter(Boolean).forEach((item) => {
        if (!item.txStateKey || !item._processingState) return;
        if (walletLastPlayed.get(item.txStateKey) !== item._processingState) return;
        if (success) {
            walletLastPlayed.set(item.txStateKey, item._successState);
        } else if (item._previousState === undefined) {
            walletLastPlayed.delete(item.txStateKey);
        } else {
            walletLastPlayed.set(item.txStateKey, item._previousState);
        }
    });
}

function playWalletDirectly(list) {
    let coordinatorEventIds = Array.from(new Set(
        list.flatMap(getWalletCoordinatorEventIds)
    ));
    let playbackItems = list;
    const onComplete = (result = { ok: true }) => {
        const success = !result || result.ok !== false;
        settleWalletPlayback(playbackItems, success);
        if (success) {
            notifyCoordinatorComplete(coordinatorEventIds);
        } else {
            requestCoordinatorRetry(coordinatorEventIds, result && result.error);
        }
        DynamicPlaybackScheduler.releaseAndNext();
    };
    const now = Date.now();
    const receivedTimes = list
        .map((item) => Number(item && item.wssReceivedAt))
        .filter(Number.isFinite);
    const wssReceivedAt = receivedTimes.length > 0 ? Math.min(...receivedTimes) : now;
    const walletDiagnostic = {
        eventIds: coordinatorEventIds,
        wssReceivedAt,
        processingStartedAt: now,
        wssToProcessingMs: now - wssReceivedAt,
        tokens: list.map((item) => item && item.tokenSymbol).filter(Boolean),
        walletStages: list.map((item) => item && item.cnt).filter(Boolean)
    };
    diagnosticLog('scheduler_start', {
        ...walletDiagnostic,
        source: 'wallet',
        itemCount: list.length,
        maxQueueWaitMs: list.reduce(
            (max, item) => Math.max(max, now - (item && item._queuedAt ? item._queuedAt : now)),
            0
        ),
        items: list.map((item) => ({
            txHash: item && item.txHash,
            token: item && item.tokenSymbol,
            walletStage: item && item.cnt
        }))
    });

    // 🔒 二次校验：调度器排队期间，其他 Tab 可能已经播放了此事件
    const dedupedList = list.filter(item => !item.walletFingerprint || !wasPlayedByOtherTab(item.walletFingerprint));

    // 实时优先：超过新鲜度上限的事件保留在日志中，但不再占用语音队列。
    const freshness = splitFreshWalletItems(dedupedList, now, WALLET_EVENT_TTL_MS);
    const validItems = freshness.fresh;
    const staleCount = freshness.stale.length;
    if (staleCount > 0) {
        diagnosticLog('scheduler_stale_dropped', {
            source: 'wallet',
            eventIds: coordinatorEventIds,
            staleCount,
            maxAgeMs: WALLET_EVENT_TTL_MS
        });
        debugLog(`⏭️ [GMGN 盯盘伴侣] 丢弃 ${staleCount} 笔超过 ${WALLET_EVENT_TTL_MS / 1000}s 的旧钱包语音`);
    }
    if (validItems.length === 0) {
        onComplete();
        return;
    }

    const currentItems = validItems;
    // 整批事件都需要结算状态；只有 currentItems 会进入实际语音。
    playbackItems = list;

    const currentReceivedTimes = currentItems
        .map((item) => Number(item && item.wssReceivedAt))
        .filter(Number.isFinite);
    walletDiagnostic.eventIds = coordinatorEventIds;
    walletDiagnostic.wssReceivedAt = currentReceivedTimes.length > 0
        ? Math.min(...currentReceivedTimes)
        : now;
    walletDiagnostic.wssToProcessingMs = now - walletDiagnostic.wssReceivedAt;
    walletDiagnostic.tokens = currentItems.map((item) => item && item.tokenSymbol).filter(Boolean);
    walletDiagnostic.walletStages = currentItems.map((item) => item && item.cnt).filter(Boolean);

    // 🌟 降级处理：只有一笔待播，完美兼容原先单发逻辑
    if (currentItems.length === 1) {
        const t = currentItems[0];
        const speechParts = buildWalletSpeechParts(t);
        debugLog(`✅ [GMGN 盯盘伴侣 - 已播报] 钱包: "${speechParts.join('')}"`);
        playNetworkTTS(speechParts, 'wallet', onComplete, walletDiagnostic);
        return;
    }

    // 多笔积压只生成一个有界摘要音频，保证输入洪峰不会线性放大播放时长。
    // 👥 多钱包同买提醒不参与压缩，整句排在摘要最前面。
    const multiBuyTexts = currentItems.filter((item) => item && item.multiBuyText).map((item) => item.multiBuyText);
    const normalItems = currentItems.filter((item) => item && !item.multiBuyText);
    const summaryText = multiBuyTexts.concat(normalItems.length > 0
        ? formatCompactWalletSpeechGroups(buildWalletSpeechGroups(normalItems), normalItems.length)
        : []).filter(Boolean).join('，');
    debugLog(`🔊 [GMGN 盯盘伴侣 - 钱包动态批处理] ${currentItems.length} 笔压缩播报: "${summaryText}"`);
    playNetworkTTS(summaryText, 'wallet', onComplete, walletDiagnostic);
}

/**
 * 上报协调器前的无状态过滤（与 Processor 端过滤规则一致，只依赖本条消息与配置）。
 * 有状态的冷却 / 交易腿去重 / 多钱包同买计数仍在 Processor 端处理。
 * @returns {{reason: string, details: object} | null}
 */
function getWalletPreSubmitSkip(item) {
    if (!configCache.isMasterEnabled || !configCache.enableWallet) {
        return { reason: '钱包播报开关已关闭', details: {} };
    }
    if (!item.m || !item.bs) return null; // 交给 Processor 记录畸形消息诊断
    const wf = configCache.walletFilters;
    const blockedSymbols = wf && Array.isArray(wf.blockedTokenSymbols) ? wf.blockedTokenSymbols : null;
    if (isWalletTokenBlocked(item, blockedSymbols)) {
        return { reason: '代币名屏蔽', details: { tokenSymbol: item.bs } };
    }
    const siteSkip = getSiteWalletSkip(item, String(item.m).toLowerCase());
    if (siteSkip) return siteSkip;
    const dict = configCache.walletDictionary;
    if (dict && !isSiteWalletModeOn()) {
        const walletInfo = dict[String(item.m).toLowerCase()];
        if (!walletInfo || !walletInfo.rename || String(walletInfo.rename).trim() === '') {
            return { reason: '钱包不在监控字典中', details: { maker: String(item.m).toLowerCase() } };
        }
    }
    if (!wf) return null;
    const amountUSD = parseFloat(item.cu) || parseFloat(item.au) || 0;
    if (amountUSD < wf.minAmount) {
        return { reason: '金额低于下限', details: { amountUSD, limit: wf.minAmount } };
    }
    if (wf.maxAmount > 0 && amountUSD > wf.maxAmount) {
        return { reason: '金额高于上限', details: { amountUSD, limit: wf.maxAmount } };
    }
    if (item.s === 'buy' && wf.buy === false && !normalizeMultiBuyConfig(wf.multiBuy).enabled) {
        return { reason: '买入播报已关闭', details: {} };
    }
    if (item.s === 'sell' && wf.sellReduce === false && wf.sellClear === false) {
        return { reason: '减仓和清仓播报均已关闭', details: {} };
    }
    const marketCapK = (parseFloat(item.pu) || 0) * (parseFloat(item.bts) || 0) / 1000;
    if (wf.minMcap > 0 && marketCapK < wf.minMcap) {
        return { reason: '市值低于下限', details: { marketCapK, limit: wf.minMcap } };
    }
    if (wf.maxMcap > 0 && marketCapK > wf.maxMcap) {
        return { reason: '市值高于上限', details: { marketCapK, limit: wf.maxMcap } };
    }
    if (item.bct) {
        const tokenAgeMin = (item.ts - item.bct) / 60;
        if (wf.minAge > 0 && tokenAgeMin < wf.minAge) {
            return { reason: '代币年龄低于下限', details: { tokenAgeMin, limit: wf.minAge } };
        }
        if (wf.maxAge > 0 && tokenAgeMin > wf.maxAge) {
            return { reason: '代币年龄高于上限', details: { tokenAgeMin, limit: wf.maxAge } };
        }
    }
    return null;
}

async function handleWalletMsg(e) {
    const envelope = normalizeWalletEnvelope(e && e.detail);
    const item = envelope.item;
    const wssReceivedAt = envelope.wssReceivedAt;
    if (!e || e.__gmgnCoordinated !== true) {
        if (!item) return;
        // 高频 transferOut/transferIn/callOut 等与播报无关，不写日志也不进入 Background 串行链。
        if (item.s !== 'buy' && item.s !== 'sell') return;
        if (!canSubmitMonitorEvents()) return;
        if (isCacheReady && !isWalletChainEnabled(item, configCache.walletFilters && configCache.walletFilters.walletChains, configCache.walletFilters && configCache.walletFilters.customChains)) {
            logWalletSkip('该链播报未启用', item, { chain: item.n || '' });
            return;
        }
        // 无状态过滤前置：被过滤的事件不再占用 Background 串行协调链（高峰期主要排队来源）
        const preSkip = isCacheReady ? getWalletPreSubmitSkip(item) : null;
        if (preSkip) {
            logWalletSkip(preSkip.reason, item, preSkip.details);
            return;
        }
        const eventId = buildWalletEventId(item);
        diagnosticLog('wallet_wss_received', {
            source: 'wallet',
            eventId,
            wssReceivedAt,
            contentReceivedAt: Date.now(),
            txHash: item.h,
            activityId: item.id || item.si,
            token: item.bs,
            chain: item.n,
            walletStage: item.cnt,
            action: item.s
        });
        submitMonitorEvent('wallet', eventId, { item, wssReceivedAt });
        return;
    }

    if (!hasLiveExtensionContext()) {
        deactivateInvalidExtensionContext('no_runtime');
        return;
    }

    try {
        if (!isCacheReady) {
            markCoordinatorEventScheduled(e.__gmgnEventId);
            pendingWalletMessages.push(e);
            return;
        }
        if (!configCache.isMasterEnabled || !configCache.enableWallet) {
            logWalletSkip('钱包播报开关已关闭', item, { wssReceivedAt });
            return;
        }
        if (!isWalletChainEnabled(
            item,
            configCache.walletFilters && configCache.walletFilters.walletChains,
            configCache.walletFilters && configCache.walletFilters.customChains
        )) {
            logWalletSkip('该链播报未启用', item, { chain: item && item.n });
            return;
        }
        const coordinatorEventId = e.__gmgnEventId;
    diagnosticLog('wallet_received', {
        source: 'wallet',
        eventId: coordinatorEventId || '',
        wssReceivedAt,
        processingReceivedAt: Date.now(),
        wssToProcessorMs: Date.now() - wssReceivedAt,
        txHash: item && item.h,
        activityId: item && (item.id || item.si),
        token: item && item.bs,
        chain: item && item.n,
        walletStage: item && item.cnt,
        action: item && item.s
    });
    if (!item) {
        logWalletSkip('消息缺少钱包地址或代币名', item);
        return;
    }

    const action = item.s;
    if (action !== 'buy' && action !== 'sell') {
        logWalletSkip('不是买入或卖出事件', item, { action });
        return;
    }
    if (!item.m || !item.bs) {
        logWalletSkip('消息缺少钱包地址或代币名', item);
        return;
    }

    const maker = item.m.toLowerCase();
    const tokenSymbol = item.bs || '代币';
    const amountUSD = parseFloat(item.cu) || parseFloat(item.au) || 0;
    const cnt = item.cnt; // 'processed' 或 'confirm'

    // 🚫 屏蔽代币名：精确匹配（忽略大小写），买入/减仓/清仓统一丢弃
    // 在进调度器/冷却器之前完成，仅一次字符串比较，不影响分段 TTS 延迟
    const blockedSymbols = configCache.walletFilters && Array.isArray(configCache.walletFilters.blockedTokenSymbols)
        ? configCache.walletFilters.blockedTokenSymbols
        : null;
    if (isWalletTokenBlocked(item, blockedSymbols)) {
        logWalletSkip('代币名屏蔽', item, { tokenSymbol });
        return;
    }

    if (configCache.walletFilters && amountUSD < configCache.walletFilters.minAmount) {
        logWalletSkip('金额低于下限', item, { amountUSD, limit: configCache.walletFilters.minAmount });
        return;
    }
    if (configCache.walletFilters && configCache.walletFilters.maxAmount > 0 && amountUSD > configCache.walletFilters.maxAmount) {
        logWalletSkip('金额高于上限', item, { amountUSD, limit: configCache.walletFilters.maxAmount });
        return;
    }
    // 👥 多钱包同买提醒独立于"买入"开关：开启时买入仍需继续走过滤与计数
    const multiBuyConfig = normalizeMultiBuyConfig(configCache.walletFilters && configCache.walletFilters.multiBuy);
    const singleBuyDisabled = action === 'buy' && !!configCache.walletFilters && configCache.walletFilters.buy === false;
    if (singleBuyDisabled && !multiBuyConfig.enabled) {
        logWalletSkip('买入播报已关闭', item);
        return;
    }
    // 卖出的减仓/清仓过滤延迟到 confirm 阶段（processed 时还没有 ooc 信息）
    // 但如果减仓和清仓都关闭了，直接跳过
    if (action === 'sell' && configCache.walletFilters && configCache.walletFilters.sellReduce === false && configCache.walletFilters.sellClear === false) {
        logWalletSkip('减仓和清仓播报均已关闭', item);
        return;
    }

    // 🌟 市值范围过滤：市值 = 单价(pu) × 总供应量(bts)，单位 K(千美元)
    if (configCache.walletFilters) {
        const marketCapK = (parseFloat(item.pu) || 0) * (parseFloat(item.bts) || 0) / 1000;
        if (configCache.walletFilters.minMcap > 0 && marketCapK < configCache.walletFilters.minMcap) {
            logWalletSkip('市值低于下限', item, { marketCapK, limit: configCache.walletFilters.minMcap });
            return;
        }
        if (configCache.walletFilters.maxMcap > 0 && marketCapK > configCache.walletFilters.maxMcap) {
            logWalletSkip('市值高于上限', item, { marketCapK, limit: configCache.walletFilters.maxMcap });
            return;
        }
    }

    // 🌟 代币时间范围过滤：代币年龄 = (交易时间ts - 创建时间bct) / 60，单位分钟
    if (configCache.walletFilters && item.bct) {
        const tokenAgeMin = (item.ts - item.bct) / 60;
        if (configCache.walletFilters.minAge > 0 && tokenAgeMin < configCache.walletFilters.minAge) {
            logWalletSkip('代币年龄低于下限', item, { tokenAgeMin, limit: configCache.walletFilters.minAge });
            return;
        }
        if (configCache.walletFilters.maxAge > 0 && tokenAgeMin > configCache.walletFilters.maxAge) {
            logWalletSkip('代币年龄高于上限', item, { tokenAgeMin, limit: configCache.walletFilters.maxAge });
            return;
        }
    }

    if (!isSiteWalletModeOn() && !configCache.walletDictionary) {
        logWalletSkip('钱包字典尚未加载', item);
        return;
    }
    const siteSkip = getSiteWalletSkip(item, maker);
    if (siteSkip) {
        logWalletSkip(siteSkip.reason, item, siteSkip.details);
        return;
    }
    const rename = resolveWalletSpeakerName(item, maker);
    if (!rename) {
        logWalletSkip(isSiteWalletModeOn() ? '无法确定钱包播报名' : '钱包不在监控字典中', item, { maker });
        return;
    }
    const chain = normalizeWalletChain(item.n);
    const txHash = item.h;
    const txStateKey = buildWalletTransactionKey(item);

    // 🔒 生成钱包事件指纹：txHash 优先，无 txHash 时用 maker+action+symbol
    const walletFingerprint = txHash
        ? `wl_${txStateKey}_${cnt || 'any'}`
        : `wl_${maker}_${action}_${tokenSymbol}`;

    // 🔒 跨 Tab 精准去重：检查此事件是否已被其他 Tab 播放
    if (wasPlayedByOtherTab(walletFingerprint)) return;

    // ----- 🛡️ 统一的 txHash 状态预检 -----
    // 如果这个 txHash 已经被完全处理过（TTS），或者被冷却引擎抛弃过，直接忽略
    let txState = txStateKey ? walletLastPlayed.get(txStateKey) : undefined;
    if (txState === true) {
        logWalletSkip('该交易腿已完成处理', item, { txStateKey });
        return;
    }
    const isPlaybackRetry = (
        (action === 'buy' && txState === 'processing_buy')
        || (action === 'sell' && cnt === 'processed'
            && (txState === 'waiting_sell_confirm' || txState === 'processing_sell'))
        || (action === 'sell' && cnt === 'confirm' && txState === 'processing_confirm')
    );

    const ba = (item.ba || item.a || '').toLowerCase(); // 代币合约地址
    const now = Date.now();
    
    // 预准备调试日志文本，便于观察哪些播报被冷却拦截
    const isLogClearAll = item.ooc === 1;
    const logActionText = action === 'buy' ? '买入' : (isLogClearAll ? '清仓' : '减仓');
    const fullLogText = `${rename}${logActionText}${tokenSymbol}`;
    // ════════════════════════════════════════════════════════════
    // 👥 多钱包同买提醒：在金额/市值/年龄/字典过滤之后、同币/同址冷却之前计数
    //    触发时本笔只播提醒（替代单笔买入），并绕过单笔冷却
    // ════════════════════════════════════════════════════════════
    let multiBuyText = null;
    if (action === 'buy' && !isPlaybackRetry && multiBuyConfig.enabled && ba) {
        const multiBuy = multiWalletBuyTracker.record(multiBuyConfig, {
            key: `${chain}_${ba}`,
            wallet: maker,
            name: rename,
            txKey: txStateKey || null,
            now
        });
        if (multiBuy.triggered) {
            // 插槽值加不可见标记：用户自定义模板里的中文与外文名字边界由标记确定
            multiBuyText = renderMultiBuyTemplate(multiBuyConfig.template, {
                token: markSpeechSlot(formatTokenNameForSpeech(tokenSymbol)),
                count: multiBuy.count,
                wallet: markSpeechSlot(rename),
                walletNames: (multiBuy.walletNames || []).map(markSpeechSlot),
                chain: resolveWalletSpeakAs(chain),
                windowSec: multiBuyConfig.windowSec
            });
            debugLog(`👥 [GMGN 盯盘伴侣 - 多钱包同买] ${tokenSymbol} ${multiBuy.count} 个钱包（第 ${multiBuy.alertIndex}/${multiBuyConfig.maxAlerts} 次${multiBuy.replay ? '，重试补播' : ''}）: "${multiBuyText}"`);
            diagnosticLog('wallet_multi_buy_alert', {
                source: 'wallet',
                eventId: coordinatorEventId || '',
                token: tokenSymbol,
                ca: ba,
                chain,
                count: multiBuy.count,
                alertIndex: multiBuy.alertIndex,
                cooldownStarted: multiBuy.cooldownStarted,
                replay: multiBuy.replay === true
            });
        }
    }
    if (singleBuyDisabled && !multiBuyText) {
        logWalletSkip('买入播报已关闭', item);
        return;
    }

    // ════════════════════════════════════════════════════════════
    // 🧊 用户自定义同币冷却器（跨所有钱包，按 CA 冷却）
    // 买入冷却器：同一代币合约在 N 秒内只播报第一笔买入
    // 减仓冷却器：同一代币合约在 N 秒内只播报第一笔减仓
    //   ⚠️ 关键：清仓(ooc===1)是逃顶信号，绝不被减仓冷却器压制
    //   ⚠️ processed 阶段无法区分减仓/清仓，仅在 confirm 阶段触发冷却判定
    // ════════════════════════════════════════════════════════════
    if (!isPlaybackRetry && !multiBuyText && ba && configCache.walletFilters) {
        const wf = configCache.walletFilters;
        if (action === 'buy' && wf.buyCooldownEnabled && wf.buyCooldownTime > 0) {
            const userCoolKey = `${ba}_buy`;
            const lastUserTime = userTokenCooldown.get(userCoolKey);
            const cooldownMs = wf.buyCooldownTime * 1000;
            if (lastUserTime && (now - lastUserTime) < cooldownMs) {
                debugLog(`🧊 [GMGN 盯盘伴侣 - TTS (wallet)] 同币买入冷却拦截: ${fullLogText} (剩余 ${((cooldownMs - (now - lastUserTime)) / 1000).toFixed(1)}s)`);
                if (txStateKey) walletLastPlayed.set(txStateKey, true);
                return;
            }
            userTokenCooldown.set(userCoolKey, now);
        }
        // 减仓冷却器：仅 confirm 阶段且非清仓时触发（processed 阶段放行，因为无法区分减仓/清仓）
        const isClearAll = item.ooc === 1;
        if (action === 'sell' && cnt === 'confirm' && !isClearAll && wf.sellReduceCooldownEnabled && wf.sellReduceCooldownTime > 0) {
            const userCoolKey = `${ba}_sell`;
            const lastUserTime = userTokenCooldown.get(userCoolKey);
            const cooldownMs = wf.sellReduceCooldownTime * 1000;
            if (lastUserTime && (now - lastUserTime) < cooldownMs) {
                debugLog(`🧊 [GMGN 盯盘伴侣 - TTS (wallet)] 同币减仓冷却拦截: ${fullLogText} (剩余 ${((cooldownMs - (now - lastUserTime)) / 1000).toFixed(1)}s)`);
                cancelPendingWalletSell(txStateKey, true);
                if (txStateKey) walletLastPlayed.set(txStateKey, true);
                return;
            }
            userTokenCooldown.set(userCoolKey, now);
        }
    }

    // ════════════════════════════════════════════════════════════
    // 🏠 用户自定义同址冷却器（按钱包地址冷却）
    // 同一个钱包地址在 N 秒内的同方向操作只播第一笔（不管买/卖什么币）
    //   ⚠️ 清仓有独立的同址冷却开关
    // ════════════════════════════════════════════════════════════
    if (!isPlaybackRetry && !multiBuyText && maker && configCache.walletFilters) {
        const wf = configCache.walletFilters;
        const isClearAll = item.ooc === 1;

        if (action === 'buy' && wf.buyAddrCooldownEnabled && wf.buyAddrCooldownTime > 0) {
            const addrKey = `${maker}_buy`;
            const lastTime = userAddrCooldown.get(addrKey);
            const coolMs = wf.buyAddrCooldownTime * 1000;
            if (lastTime && (now - lastTime) < coolMs) {
                debugLog(`🏠 [GMGN 盯盘伴侣 - TTS (wallet)] 同址买入冷却拦截: ${fullLogText} (剩余 ${((coolMs - (now - lastTime)) / 1000).toFixed(1)}s)`);
                if (txStateKey) walletLastPlayed.set(txStateKey, true);
                return;
            }
            userAddrCooldown.set(addrKey, now);
        }
        // 减仓同址冷却：仅 confirm 阶段且非清仓
        if (action === 'sell' && cnt === 'confirm' && !isClearAll && wf.sellReduceAddrCooldownEnabled && wf.sellReduceAddrCooldownTime > 0) {
            const addrKey = `${maker}_sell`;
            const lastTime = userAddrCooldown.get(addrKey);
            const coolMs = wf.sellReduceAddrCooldownTime * 1000;
            if (lastTime && (now - lastTime) < coolMs) {
                debugLog(`🏠 [GMGN 盯盘伴侣 - TTS (wallet)] 同址减仓冷却拦截: ${fullLogText} (剩余 ${((coolMs - (now - lastTime)) / 1000).toFixed(1)}s)`);
                cancelPendingWalletSell(txStateKey, true);
                if (txStateKey) walletLastPlayed.set(txStateKey, true);
                return;
            }
            userAddrCooldown.set(addrKey, now);
        }
        // 清仓同址冷却：仅 confirm 阶段且为清仓
        if (action === 'sell' && cnt === 'confirm' && isClearAll && wf.sellClearAddrCooldownEnabled && wf.sellClearAddrCooldownTime > 0) {
            const addrKey = `${maker}_clear`;
            const lastTime = userAddrCooldown.get(addrKey);
            const coolMs = wf.sellClearAddrCooldownTime * 1000;
            if (lastTime && (now - lastTime) < coolMs) {
                debugLog(`🏠 [GMGN 盯盘伴侣 - TTS (wallet)] 同址清仓冷却拦截: ${fullLogText} (剩余 ${((coolMs - (now - lastTime)) / 1000).toFixed(1)}s)`);
                cancelPendingWalletSell(txStateKey, true);
                if (txStateKey) walletLastPlayed.set(txStateKey, true);
                return;
            }
            userAddrCooldown.set(addrKey, now);
        }
    }
    if (action === 'buy') {
        // 买入 processed 正在播时，confirm 只是状态更新，不生成第二条音频。
        if (txHash && cnt === 'confirm' && txState === 'processing_buy') {
            logWalletSkip('买入 processed 正在播报，confirm 合并完成', item, { txStateKey });
            return;
        }
        const previousState = txState;
        if (txHash) {
            if (txState && txState !== 'processing_buy') {
                logWalletSkip('该交易腿的买入阶段已处理', item, { txState });
                return;
            }
            walletLastPlayed.set(txStateKey, 'processing_buy');
        } else {
            const dbKey = `${maker}_buy_${tokenSymbol}`;
            if (walletLastPlayed.has(dbKey) && now - walletLastPlayed.get(dbKey) < 2500) return;
            walletLastPlayed.set(dbKey, now);
        }
        markEventPlayed(walletFingerprint);
        DynamicPlaybackScheduler.triggerWallet(attachWalletChain({
            txHash,
            txStateKey,
            rename,
            tokenSymbol,
            action,
            ooc: item.ooc,
            cnt,
            walletFingerprint,
            wssReceivedAt,
            multiBuyText,
            _coordinatorEventId: coordinatorEventId,
            _processingState: txHash ? 'processing_buy' : null,
            _successState: true,
            _previousState: previousState
        }, chain));
    } else {
        // 卖出 processed 先等待短暂 confirm 窗口，只生成一次最终减仓/清仓播报。
        if (txHash) {
            if (cnt === 'processed') {
                if (txState && txState !== 'waiting_sell_confirm' && txState !== 'processing_sell') {
                    logWalletSkip('该交易腿的 processed 阶段已处理', item, { txState });
                    return;
                }

                walletLastPlayed.set(txStateKey, 'waiting_sell_confirm');
                markEventPlayed(walletFingerprint);
                const processedItem = attachWalletChain({
                    txHash,
                    txStateKey,
                    rename,
                    tokenSymbol,
                    action,
                    ooc: item.ooc,
                    cnt: 'processed',
                    walletFingerprint,
                    wssReceivedAt,
                    _coordinatorEventId: coordinatorEventId,
                    _processingState: 'waiting_sell_confirm',
                    _successState: true,
                    _previousState: undefined
                }, chain);
                markCoordinatorEventScheduled(coordinatorEventId);
                schedulePendingWalletSell(processedItem);
            } else if (cnt === 'confirm') {
                const isClearAll = item.ooc === 1;

                // 根据最终阶段过滤；若 processed 正在等待，需要同步结束它的 pending 状态。
                if (configCache.walletFilters) {
                    if (isClearAll && configCache.walletFilters.sellClear === false) {
                        cancelPendingWalletSell(txStateKey, true);
                        walletLastPlayed.set(txStateKey, true);
                        return;
                    }
                    if (!isClearAll && configCache.walletFilters.sellReduce === false) {
                        cancelPendingWalletSell(txStateKey, true);
                        walletLastPlayed.set(txStateKey, true);
                        return;
                    }
                }

                // processed 已超时开始兜底播报时，confirm 只更新去重状态，不再追加第二条语音。
                if (txState === 'processing_sell' && !pendingWalletSellConfirms.has(txStateKey)) {
                    logWalletSkip('卖出兜底播报已开始，confirm 不再重复播报', item, { txStateKey });
                    return;
                }

                const confirmItem = attachWalletChain({
                    txHash,
                    txStateKey,
                    rename,
                    tokenSymbol,
                    action,
                    ooc: item.ooc,
                    cnt: null,
                    walletFingerprint,
                    wssReceivedAt,
                    _coordinatorEventId: coordinatorEventId,
                    _processingState: 'processing_confirm',
                    _successState: true,
                    _previousState: undefined
                }, chain);
                const processedItem = cancelPendingWalletSell(txStateKey);
                walletLastPlayed.set(txStateKey, 'processing_confirm');
                markEventPlayed(walletFingerprint);

                if (processedItem && mergePendingWalletSellConfirm(processedItem, confirmItem)) {
                    markCoordinatorEventScheduled(coordinatorEventId);
                    diagnosticLog('scheduler_merged', {
                        source: 'wallet',
                        eventId: coordinatorEventId,
                        txHash,
                        token: tokenSymbol,
                        walletStage: 'confirm'
                    });
                    DynamicPlaybackScheduler.triggerWallet(processedItem);
                    return;
                }
                DynamicPlaybackScheduler.triggerWallet(confirmItem);
            }
        } else {
            // 无 txHash 的降级去重逻辑
            const dbKey = `${maker}_sell_${tokenSymbol}`;
            if (walletLastPlayed.has(dbKey) && now - walletLastPlayed.get(dbKey) < 2500) return;
            walletLastPlayed.set(dbKey, now);
            const isClearAll = item.ooc === 1;
            const actionText = isClearAll ? '清仓' : '减仓';
            // 无 txHash 时直接根据开关过滤
            if (configCache.walletFilters) {
                if (isClearAll && configCache.walletFilters.sellClear === false) return;
                if (!isClearAll && configCache.walletFilters.sellReduce === false) return;
            }
            markEventPlayed(walletFingerprint);
            // 🚀 无 txHash 降级路径，通过调度器统一播放
            DynamicPlaybackScheduler.triggerWallet(attachWalletChain({
                txHash: null,
                rename,
                tokenSymbol,
                action,
                ooc: item.ooc,
                cnt: null,
                walletFingerprint,
                wssReceivedAt,
                _coordinatorEventId: coordinatorEventId
            }, chain));
        }
    }

    // 定期清理防爆内存（Map 保证插入顺序，FIFO 淘汰最老的一半）
    if (walletLastPlayed.size > 2000) {
        const iter = walletLastPlayed.keys();
        for (let i = 0; i < 1000; i++) walletLastPlayed.delete(iter.next().value);
    }
    // 冷却 Map 也需要清理，避免长期运行内存膨胀
    // 🧊 用户自定义冷却器 Map 清理
    if (userTokenCooldown.size > 500) {
        const iter = userTokenCooldown.keys();
        for (let i = 0; i < 250; i++) userTokenCooldown.delete(iter.next().value);
    }
    // 🏠 同址冷却器 Map 清理
    if (userAddrCooldown.size > 500) {
        const iter = userAddrCooldown.keys();
        for (let i = 0; i < 250; i++) userAddrCooldown.delete(iter.next().value);
    }
    } catch (error) {
        if (isExpectedExtensionError(error)) {
            deactivateInvalidExtensionContext(error);
        } else {
            console.error("[GMGN 盯盘伴侣] 钱包播放异常捕获:", error);
        }
    }
}

window.addEventListener('GMGN_WALLET_MSG', handleWalletMsg);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'GMGN_WSS_KEEPALIVE') {
        // SW 每 ~10s 驱动：转发到 MAIN world 代发页面推送心跳（扩展消息不受后台节流）
        window.dispatchEvent(new CustomEvent('GMGN_WS_KEEPALIVE'));
        sendResponse({
            ok: true,
            visible: isPageVisibleNow(),
            isProcessor: isLocalProcessor === true
        });
        return false;
    }
    if (msg.type === 'GMGN_PROCESSOR_PING') {
        // PING 仅探活，绝不升权。误升权会导致多 Tab 同时全量上报，最终卡死/静音。
        sendResponse({
            ok: true,
            isProcessor: isLocalProcessor === true,
            processorEpoch: currentProcessorEpoch
        });
        return false;
    }
    if (msg.type === 'GMGN_PROCESSOR_ROLE') {
        applyProcessorRole(msg.isProcessor === true, msg.processorEpoch);
        if (msg.isProcessor === true) {
            requestOffscreenWarmup().catch(() => {});
        }
        sendResponse({ ok: true });
        return false;
    }
    if (msg.type !== 'GMGN_PROCESS_EVENT') return false;
    if (msg.kind !== 'twitter' && msg.kind !== 'wallet') {
        sendResponse({ ok: false, error: 'invalid_event_kind' });
        return false;
    }

    // 协调器每个 epoch 只下发一次冷却状态（接手播放权时）；按 epoch 记账应用一次。
    // 不能用「本地是否已是 Processor」判断：角色常先由注册回包/ROLE 消息到达，那样会漏掉交接状态。
    applyProcessorRole(true, msg.processorEpoch);
    const deliveredEpoch = Number(msg.processorEpoch);
    if (msg.runtimeState && Number.isFinite(deliveredEpoch) && runtimeStateAppliedEpoch !== deliveredEpoch) {
        runtimeStateAppliedEpoch = deliveredEpoch;
        applyCoordinatorRuntimeState(msg.runtimeState);
    }
    const processing = msg.kind === 'twitter'
        ? Promise.resolve().then(() => handleTwitterMsg({
            detail: msg.payload || {},
            __gmgnCoordinated: true,
            __gmgnEventId: msg.eventId
        }))
        : Promise.resolve(handleWalletMsg({
                detail: {
                    __gmgnWalletEnvelope: true,
                    item: msg.payload && msg.payload.item,
                    wssReceivedAt: msg.payload && msg.payload.wssReceivedAt
                },
                __gmgnCoordinated: true,
                __gmgnEventId: msg.eventId
            }));

    processing.then(() => {
        const scheduled = coordinatorScheduledEventIds.delete(msg.eventId);
        sendResponse({
            ok: true,
            disposition: scheduled ? 'pending' : 'complete',
            runtimeState: snapshotCoordinatorRuntimeStateThrottled()
        });
    }).catch((error) => {
        sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
    });
    return true;
});

if (hasLiveExtensionContext()) {
    // 前台优先争抢 Processor；后台仅登记为静默候选
    registerWithCoordinator({
        preferProcessor: isPageVisibleNow(),
        visible: isPageVisibleNow()
    }).then((response) => {
        startMonitorHeartbeat();
        if (response && response.isProcessor) {
            requestOffscreenWarmup().then((result) => {
                if (result && result.ok === false && result.error && !isExpectedExtensionError(result.error)) {
                    console.warn('[GMGN 盯盘伴侣] Offscreen 初始化失败:', result.error);
                }
            });
        }
    });
}
