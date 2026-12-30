// Service Worker：安装/更新标记 + 多 Tab 事件协调 + Offscreen 播报中继
// 注意：MV3 SW 空闲会休眠，扩展页显示「Service Worker (无效)」多数是休眠，不一定是崩溃

importScripts('lib/event-coordinator.js');
importScripts('lib/okx-scripts.js');

// OKX 可选平台：授权后动态注册内容脚本；SW 每次唤醒都幂等校准一次（覆盖升级/重载）
function syncOkxContentScripts(reason) {
    const api = typeof GmgnOkxScripts !== 'undefined' ? GmgnOkxScripts : null;
    if (!api || typeof api.syncRegistration !== 'function') return;
    api.syncRegistration(chrome).then((state) => {
        if (state === 'registered' || state === 'unregistered') {
            console.log('[GMGN 盯盘伴侣] OKX 内容脚本', state, reason);
        }
    }).catch((error) => {
        console.warn('[GMGN 盯盘伴侣] OKX 内容脚本同步失败:', reason, error && error.message);
    });
}
syncOkxContentScripts('startup');
if (chrome.permissions && chrome.permissions.onAdded) {
    chrome.permissions.onAdded.addListener(() => syncOkxContentScripts('permission_added'));
    chrome.permissions.onRemoved.addListener(() => syncOkxContentScripts('permission_removed'));
}

// 语速三档：较快 / 极快 / 闪电
const TTS_RATE_OPTIONS = ['+15%', '+50%', '+75%'];
const TTS_RATE_DEFAULT = '+75%'; // 闪电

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
const OFFSCREEN_URL = 'offscreen.html';
let offscreenCreating = null;
const COORDINATOR_STORAGE_KEY = 'gmgnEventCoordinatorState';
const eventCoordinator = new GmgnEventCoordinator();
const monitorTabs = new Map();
let ingestChain = Promise.resolve();
const playbackRetryCounts = new Map();
const twitterSemanticRecent = new Map();
let persistTimer = null;
let persistDirty = false;
let persistChain = Promise.resolve();
const PERSIST_DEBOUNCE_MS = 150;
/**
 * Processor 超过该时间无心跳/注册则允许其它 Tab 接管。
 * 后台标签页定时器被强节流后 content 心跳最慢 ~60s 一次，
 * 阈值必须大于该间隔，否则后台 Processor 会被反复误判失联（角色震荡）。
 * 正常情况下 offscreen 保活节拍（10s）会持续刷新存活时间。
 */
const MONITOR_STALE_MS = 75000;
const DIAGNOSTIC_ORIGIN = 'http://127.0.0.1:37921/*';
const DIAGNOSTIC_ENDPOINT = 'http://127.0.0.1:37921/log';
const DIAGNOSTIC_SESSION_ID = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const diagnosticBuffer = [];
let diagnosticFlushTimer = null;
let diagnosticFlushInFlight = false;
let debugLoggingEnabled = false;
const TWITTER_SEMANTIC_DEDUP_MS = 1500;

function clearDiagnosticBuffer() {
    diagnosticBuffer.length = 0;
    if (diagnosticFlushTimer) clearTimeout(diagnosticFlushTimer);
    diagnosticFlushTimer = null;
}

function applyDebugLoggingSetting(requested) {
    if (requested !== true) {
        debugLoggingEnabled = false;
        clearDiagnosticBuffer();
        return;
    }
    if (!chrome.permissions || !chrome.permissions.contains) {
        debugLoggingEnabled = false;
        return;
    }
    chrome.permissions.contains({ origins: [DIAGNOSTIC_ORIGIN] }, (granted) => {
        debugLoggingEnabled = granted === true;
        if (!granted) {
            clearDiagnosticBuffer();
            chrome.storage.local.set({ debugLoggingEnabled: false });
        }
    });
}

chrome.storage.local.get(['debugLoggingEnabled'], (result) => {
    applyDebugLoggingSetting(result && result.debugLoggingEnabled === true);
});
if (chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, namespace) => {
        if (namespace !== 'local' || !('debugLoggingEnabled' in changes)) return;
        applyDebugLoggingSetting(changes.debugLoggingEnabled.newValue === true);
    });
}

function queueDiagnosticLog(entry, sender = null) {
    if (!debugLoggingEnabled) return;
    if (!entry || typeof entry !== 'object') return;
    diagnosticBuffer.push({
        ...entry,
        extensionVersion: chrome.runtime.getManifest().version,
        backgroundSessionId: DIAGNOSTIC_SESSION_ID,
        receivedByBackgroundAt: Date.now(),
        tabId: sender && sender.tab ? sender.tab.id : undefined,
        documentId: sender && sender.documentId ? sender.documentId : undefined
    });
    if (diagnosticBuffer.length > 1000) diagnosticBuffer.splice(0, diagnosticBuffer.length - 1000);
    if (diagnosticBuffer.length >= 25) {
        flushDiagnosticLogs();
    } else if (!diagnosticFlushTimer) {
        diagnosticFlushTimer = setTimeout(flushDiagnosticLogs, 250);
    }
}

async function flushDiagnosticLogs() {
    if (diagnosticFlushTimer) {
        clearTimeout(diagnosticFlushTimer);
        diagnosticFlushTimer = null;
    }
    if (!debugLoggingEnabled || diagnosticFlushInFlight || diagnosticBuffer.length === 0) return;
    diagnosticFlushInFlight = true;
    const batch = diagnosticBuffer.splice(0, 100);
    try {
        const response = await fetch(DIAGNOSTIC_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(batch)
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (error) {
        console.debug('[GMGN 诊断] 本地日志收集器未连接:', error && error.message ? error.message : error);
    } finally {
        diagnosticFlushInFlight = false;
        if (diagnosticBuffer.length > 0 && !diagnosticFlushTimer) {
            diagnosticFlushTimer = setTimeout(flushDiagnosticLogs, 250);
        }
    }
}

function getTwitterSemanticKey(msg) {
    return msg && msg.kind === 'twitter' && msg.payload
        ? String(msg.payload.semanticKey || '')
        : '';
}

function findTwitterSemanticDuplicate(msg, now = Date.now()) {
    const semanticKey = getTwitterSemanticKey(msg);
    if (!semanticKey) return null;
    const recent = twitterSemanticRecent.get(semanticKey);
    if (!recent) return null;
    if (now - recent.timestamp > TWITTER_SEMANTIC_DEDUP_MS) {
        twitterSemanticRecent.delete(semanticKey);
        return null;
    }
    if (recent.eventId === msg.eventId) return null;
    return eventCoordinator.hasSeen(recent.eventId, 'twitter', now) ? recent : null;
}

function rememberTwitterSemantic(msg, now = Date.now()) {
    const semanticKey = getTwitterSemanticKey(msg);
    if (!semanticKey) return;
    twitterSemanticRecent.set(semanticKey, { eventId: msg.eventId, timestamp: now });
    if (twitterSemanticRecent.size <= 500) return;
    for (const [key, record] of twitterSemanticRecent) {
        if (now - record.timestamp > TWITTER_SEMANTIC_DEDUP_MS) twitterSemanticRecent.delete(key);
    }
}

function isActionableMonitorEvent(kind, payload) {
    if (kind !== 'wallet') return true;
    const action = payload && payload.item && payload.item.s;
    return action === 'buy' || action === 'sell';
}

function pruneIgnoredPendingWalletEvents() {
    let removed = 0;
    for (const [eventId, record] of eventCoordinator.pending) {
        if (isActionableMonitorEvent(record && record.kind, record && record.payload)) continue;
        eventCoordinator.removePending(eventId);
        removed += 1;
    }
    return removed;
}

function storageSessionGet(key) {
    return new Promise((resolve) => {
        if (!chrome.storage.session) {
            resolve({});
            return;
        }
        chrome.storage.session.get([key], (result) => {
            if (chrome.runtime.lastError) {
                resolve({});
                return;
            }
            resolve(result || {});
        });
    });
}

function storageSessionSet(value) {
    return new Promise((resolve) => {
        if (!chrome.storage.session) {
            resolve();
            return;
        }
        chrome.storage.session.set(value, () => resolve());
    });
}

let coordinatorRestored = false;
const coordinatorReady = storageSessionGet(COORDINATOR_STORAGE_KEY).then((result) => {
    eventCoordinator.restore(result[COORDINATOR_STORAGE_KEY]);
    coordinatorRestored = true;
    // SW 重启：当前 Processor 手里的冷却状态比快照新，不再下发旧快照覆盖它
    runtimeStateDeliveredEpoch = eventCoordinator.processor ? eventCoordinator.processor.epoch : null;
    if (pruneIgnoredPendingWalletEvents() > 0) {
        return storageSessionSet({ [COORDINATOR_STORAGE_KEY]: eventCoordinator.snapshot() });
    }
    return undefined;
});

// 冷却状态（runtimeState）只在播放权交接时下发：同一 Processor 本地状态最新，
// 每条事件都带上整张表只会徒增克隆成本，还可能用旧表覆盖本地新写入的冷却。
let runtimeStateDeliveredEpoch = null;
// 事件已成功投递给哪个 epoch 的 Processor：并发故障转移时，重放过的事件不再二次投递
const deliveredEpochs = new Map();
const DELIVERED_EPOCHS_MAX = 3000;
// GMGN 页面主线程繁忙时单次往返可达数百毫秒；投递已不占串行链，超时放宽，减少误判失联
const PROCESS_EVENT_TIMEOUT_MS = 3000;
const PROCESS_EVENT_RETRY_TIMEOUT_MS = 6000;

function rememberDelivered(eventId, epoch) {
    deliveredEpochs.delete(eventId);
    deliveredEpochs.set(eventId, epoch);
    if (deliveredEpochs.size > DELIVERED_EPOCHS_MAX) {
        const iter = deliveredEpochs.keys();
        for (let i = 0; i < 1000; i++) deliveredEpochs.delete(iter.next().value);
    }
}

function buildProcessEventMessage(processor, kind, eventId, payload, replayed = false) {
    const message = {
        type: 'GMGN_PROCESS_EVENT',
        kind,
        eventId,
        payload,
        processorEpoch: processor.epoch
    };
    if (replayed) message.replayed = true;
    if (runtimeStateDeliveredEpoch !== processor.epoch && eventCoordinator.runtimeState) {
        message.runtimeState = eventCoordinator.runtimeState;
    }
    return message;
}

async function sendProcessEvent(processor, kind, eventId, payload, replayed = false, timeoutMs = PROCESS_EVENT_TIMEOUT_MS) {
    const response = await sendToMonitor(
        processor,
        buildProcessEventMessage(processor, kind, eventId, payload, replayed),
        timeoutMs
    );
    if (response.ok) {
        runtimeStateDeliveredEpoch = processor.epoch;
        rememberDelivered(eventId, processor.epoch);
    }
    return response;
}

/** 回给上报 Tab 的角色信息按「此刻」的 Processor 计算（投递期间可能已换主） */
function buildIngestResponse(source, extra = {}) {
    const processor = eventCoordinator.processor;
    const isProcessor = isProcessorRecord(source);
    const response = {
        ok: true,
        ...extra,
        isProcessor,
        processorTabId: processor ? processor.tabId : null,
        processorEpoch: processor ? processor.epoch : null
    };
    if (!isProcessor) response.not_processor = true;
    return response;
}

/** 串行协调链：只保证去重登记与 Processor 指派的原子性 */
function enqueueIngest(task) {
    const run = ingestChain.then(task);
    ingestChain = run.catch((error) => {
        console.warn('[GMGN 盯盘伴侣] 事件协调异常:', error);
    });
    return run;
}

/** 协调结果可能带 deferred（链外投递中的 Promise），回给 Tab 前展开 */
function resolveIngestResult(result) {
    if (result && result.deferred && typeof result.deferred.then === 'function') {
        return result.deferred.then(resolveIngestResult);
    }
    return result;
}

/**
 * 投递给未变化的 Processor 时不占用串行链：链里只做去重登记，后续事件不必排队等
 * 本次 Tab 往返（GMGN 页面主线程繁忙时单次可达数百毫秒，高峰期逐条累加就是播报延迟）。
 * 同一 Tab 的 sendMessage 按发送顺序到达，processed/confirm 等阶段顺序不变。
 * 投递失败：先 PING（同步应答）确认是否只是慢，慢就放宽超时重投一次；
 * PING 也不通才排回链里故障转移，由其它存活 Tab（前台优先）接手并重放 pending。
 */
function deliverDeferred(processor, msg, source, extra = {}) {
    const deferred = (async () => {
        let response = await sendProcessEvent(processor, msg.kind, msg.eventId, msg.payload);
        if (!response.ok && eventCoordinator.isProcessor(processor.tabId, processor.documentId, processor.epoch)) {
            const ping = await sendToMonitor(processor, { type: 'GMGN_PROCESSOR_PING' }, 1500);
            if (ping.ok) {
                response = await sendProcessEvent(
                    processor, msg.kind, msg.eventId, msg.payload, false, PROCESS_EVENT_RETRY_TIMEOUT_MS
                );
            }
        }
        if (response.ok) {
            applyProcessorResponse(response, msg.eventId, msg.kind, msg.payload);
            persistCoordinator();
            return buildIngestResponse(source, extra);
        }
        console.warn('[GMGN 盯盘伴侣] 投递 Processor 失败，切换播放 Tab:', response.error);
        return enqueueIngest(() => recoverFailedDelivery(msg, source, processor)).then(resolveIngestResult);
    })();
    return { deferred };
}

async function recoverFailedDelivery(msg, source, failed) {
    if (eventCoordinator.isCompleted(msg.eventId, msg.kind)) return buildIngestResponse(source, { duplicate: true });
    const current = eventCoordinator.processor;
    if (current && current.tabId === failed.tabId && current.epoch === failed.epoch) {
        monitorTabs.delete(failed.tabId);
        eventCoordinator.clearProcessor(failed.tabId, failed.documentId);
    } else if (current && deliveredEpochs.get(msg.eventId) === current.epoch) {
        // 其它事件的故障转移已把本事件重放给了新 Processor
        return buildIngestResponse(source);
    }
    if (!eventCoordinator.isPending(msg.eventId, msg.kind)) {
        eventCoordinator.markPending(msg.eventId, msg.kind, msg.payload);
    }
    return dispatchToCandidates(msg, source);
}

/**
 * 多开时每个 Tab 都会上报同一事件：已登记（pending/完成/推特语义重复）的副本
 * 直接在消息入口返回，不进入串行协调链，避免 N 倍副本排队拖慢首发事件。
 */
function fastDuplicateResponse(msg, sender) {
    if (!coordinatorRestored || !msg || !msg.eventId) return null;
    if (msg.kind !== 'twitter' && msg.kind !== 'wallet') return null;
    const pending = eventCoordinator.isPending(msg.eventId, msg.kind);
    const seen = pending || eventCoordinator.hasSeen(msg.eventId, msg.kind);
    const semantic = seen ? null : findTwitterSemanticDuplicate(msg);
    if (!seen && !semantic) return null;
    if (semantic) {
        eventCoordinator.markSeen(msg.eventId, 'twitter');
        persistCoordinator();
    }
    const tabId = sender && sender.tab ? sender.tab.id : null;
    const record = Number.isInteger(tabId) ? monitorTabs.get(tabId) : null;
    if (record) record.lastSeenAt = Date.now();
    const processor = eventCoordinator.processor;
    const isProcessor = !!(processor && Number.isInteger(tabId) && isSameMonitor({
        tabId,
        documentId: sender.documentId || null
    }, processor));
    const response = {
        ok: true,
        duplicate: true,
        isProcessor,
        processorEpoch: isProcessor ? processor.epoch : null,
        processorTabId: processor ? processor.tabId : null
    };
    if (pending) response.pending = true;
    if (semantic) response.semanticDuplicateOf = semantic.eventId;
    return response;
}

function flushCoordinatorState() {
    if (!persistDirty) return persistChain;
    persistDirty = false;
    const snapshot = eventCoordinator.snapshot();
    persistChain = persistChain
        .then(() => storageSessionSet({ [COORDINATOR_STORAGE_KEY]: snapshot }))
        .catch((error) => console.warn('[GMGN 盯盘伴侣] 协调状态持久化失败:', error));
    return persistChain;
}

function persistCoordinator(immediate = false) {
    persistDirty = true;
    if (immediate) {
        if (persistTimer) clearTimeout(persistTimer);
        persistTimer = null;
        return flushCoordinatorState();
    }
    if (!persistTimer) {
        persistTimer = setTimeout(() => {
            persistTimer = null;
            flushCoordinatorState();
        }, PERSIST_DEBOUNCE_MS);
    }
    return Promise.resolve();
}

function buildMonitorRecord(sender, options = {}) {
    if (!sender || !sender.tab || !Number.isInteger(sender.tab.id)) return null;
    return {
        tabId: sender.tab.id,
        documentId: sender.documentId || null,
        lastSeenAt: Date.now(),
        visible: options.visible === true
    };
}

function isProcessorRecord(record) {
    const processor = eventCoordinator.processor;
    if (!processor || !record) return false;
    return processor.tabId === record.tabId
        && (!processor.documentId || processor.documentId === record.documentId);
}

function isMonitorStale(record, now = Date.now()) {
    if (!record || !Number.isFinite(record.lastSeenAt)) return true;
    return (now - record.lastSeenAt) > MONITOR_STALE_MS;
}

/**
 * 注册/刷新监控 Tab。
 * - 默认粘性保留当前 Processor，避免多 Tab 抖动
 * - preferProcessor + visible：前台切回主动接管播报权
 * - Processor 心跳过期：允许其它存活 Tab 接管
 * @returns {{ record: object, processorChanged: boolean } | null}
 */
function registerMonitor(sender, options = {}) {
    const record = buildMonitorRecord(sender, options);
    if (!record) return null;
    record.processorEligible = options.processorEligible !== false;
    monitorTabs.set(record.tabId, record);

    const previous = eventCoordinator.processor;
    if (previous && previous.tabId === record.tabId && record.processorEligible === false) {
        eventCoordinator.clearProcessor(record.tabId, record.documentId);
    }

    const current = eventCoordinator.processor;
    const preferProcessor = options.preferProcessor === true && record.visible && record.processorEligible !== false;
    let shouldAssign = false;

    if (!current) {
        shouldAssign = record.processorEligible !== false;
    } else if (current.tabId === record.tabId) {
        // 同 Tab 刷新 documentId / epoch 粘性
        shouldAssign = record.processorEligible !== false;
    } else if (preferProcessor) {
        shouldAssign = true;
    } else if (isMonitorStale(monitorTabs.get(current.tabId))) {
        // 旧 Processor 失联：优先让仍活着且可播报的 Tab 接手
        shouldAssign = record.processorEligible !== false
            && (record.visible || options.allowStaleTakeover !== false);
    }

    if (shouldAssign) {
        eventCoordinator.assignProcessor(record.tabId, record.documentId);
    }

    const processor = eventCoordinator.processor;
    const processorChanged = !previous !== !processor
        || (previous && processor && (
            previous.tabId !== processor.tabId
            || previous.documentId !== processor.documentId
            || previous.epoch !== processor.epoch
        ));

    return { record, processorChanged };
}

/** 通知各监控 Tab 当前是否为 Processor（非阻塞） */
function broadcastProcessorRoles() {
    const processor = eventCoordinator.processor;
    for (const record of monitorTabs.values()) {
        const isProcessor = isProcessorRecord(record);
        sendToMonitor(record, {
            type: 'GMGN_PROCESSOR_ROLE',
            isProcessor,
            processorEpoch: isProcessor && processor ? processor.epoch : null,
            processorTabId: processor ? processor.tabId : null
        }, 800).then((response) => {
            if (response && response.ok) return;
            // 失联 Tab 从候选中剔除，避免故障转移反复点名
            if (response && response.error && /timeout|Receiving end|connection/i.test(String(response.error))) {
                if (!isProcessorRecord(record)) monitorTabs.delete(record.tabId);
            }
        }).catch(() => {});
    }
}

async function finalizeProcessorAssignment(processorChanged) {
    if (!processorChanged) return eventCoordinator.processor;
    const processor = eventCoordinator.processor;
    if (processor) {
        const replayed = await replayPendingEvents(processor);
        if (!replayed) {
            monitorTabs.delete(processor.tabId);
            eventCoordinator.clearProcessor(processor.tabId, processor.documentId);
            // 尝试其它候选
            for (const candidate of monitorTabs.values()) {
                const next = eventCoordinator.assignProcessor(candidate.tabId, candidate.documentId);
                const ping = await sendToMonitor(next, { type: 'GMGN_PROCESSOR_PING' }, 1200);
                if (ping.ok && await replayPendingEvents(next)) break;
                monitorTabs.delete(candidate.tabId);
                eventCoordinator.clearProcessor(candidate.tabId, candidate.documentId);
            }
        }
    }
    broadcastProcessorRoles();
    await persistCoordinator(true);
    return eventCoordinator.processor;
}

function sendToMonitor(record, message, timeoutMs = 1500) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => finish({ ok: false, error: 'processor_timeout' }), timeoutMs);
        const callback = (response) => {
            if (chrome.runtime.lastError) {
                finish({ ok: false, error: chrome.runtime.lastError.message });
                return;
            }
            finish(response && response.ok ? response : { ok: false, error: 'processor_rejected' });
        };

        try {
            if (record.documentId) {
                chrome.tabs.sendMessage(record.tabId, message, { documentId: record.documentId }, callback);
            } else {
                chrome.tabs.sendMessage(record.tabId, message, callback);
            }
        } catch (error) {
            finish({ ok: false, error: String(error && error.message ? error.message : error) });
        }
    });
}

/** 当前 Processor 是否仍有存活心跳（未超时） */
function hasLiveProcessor(now = Date.now()) {
    const processor = eventCoordinator.processor;
    if (!processor || !Number.isInteger(processor.tabId)) return false;
    const record = monitorTabs.get(processor.tabId);
    if (!record) return false;
    if (processor.documentId && record.documentId && processor.documentId !== record.documentId) {
        return false;
    }
    return !isMonitorStale(record, now);
}

function isSameMonitor(record, processor) {
    if (!record || !processor) return false;
    return record.tabId === processor.tabId
        && (!processor.documentId || processor.documentId === record.documentId);
}

async function routeMonitorEvent(msg, sender) {
    await coordinatorReady;
    // 先登记存活。所有 Tab 都会上报，重复副本已在消息入口按 eventId 直接返回；
    // 这里沿用心跳记下的可见性/资格，避免上报把后台 Tab 误记成前台，影响故障转移排序。
    const known = sender && sender.tab ? monitorTabs.get(sender.tab.id) : null;
    const knownState = {
        visible: known ? known.visible === true : true,
        processorEligible: known ? known.processorEligible !== false : true
    };
    const softRegistration = registerMonitor(sender, {
        ...knownState,
        preferProcessor: false,
        allowStaleTakeover: false
    });
    if (!softRegistration || !softRegistration.record) return { ok: false, error: 'invalid_sender' };
    const source = softRegistration.record;
    const liveProcessor = hasLiveProcessor() ? eventCoordinator.processor : null;
    if (liveProcessor && !isSameMonitor(source, liveProcessor)) {
        // 非播放 Tab 先收到的事件（各 Tab 订阅链不同、播放 Tab 卡顿/冻结时常见）：
        // 按 eventId 登记后转交当前 Processor；转交失败则由上报 Tab 接手。
        const notProcessor = {
            ok: true,
            not_processor: true,
            isProcessor: false,
            processorTabId: liveProcessor.tabId,
            processorEpoch: liveProcessor.epoch
        };
        if (!msg.eventId || (msg.kind !== 'twitter' && msg.kind !== 'wallet')
            || !isActionableMonitorEvent(msg.kind, msg.payload)) {
            return { ...notProcessor, ignored: true };
        }
        if (eventCoordinator.hasSeen(msg.eventId, msg.kind) || findTwitterSemanticDuplicate(msg)) {
            return { ...notProcessor, duplicate: true };
        }
        eventCoordinator.markPending(msg.eventId, msg.kind, msg.payload);
        rememberTwitterSemantic(msg);
        persistCoordinator();
        return deliverDeferred(liveProcessor, msg, source, { forwarded: true });
    }

    const registration = liveProcessor
        ? softRegistration
        : registerMonitor(sender, {
            ...knownState,
            preferProcessor: false,
            // 无存活 Processor：上报方顺势接管，避免全站静音
            allowStaleTakeover: true
        });
    if (!registration || !registration.record) return { ok: false, error: 'invalid_sender' };
    if (registration.processorChanged) {
        await finalizeProcessorAssignment(true);
    }
    if (!msg.eventId || (msg.kind !== 'twitter' && msg.kind !== 'wallet')) {
        return { ok: false, error: 'invalid_event' };
    }
    if (!isActionableMonitorEvent(msg.kind, msg.payload)) {
        return { ok: true, ignored: true };
    }
    if (eventCoordinator.isCompleted(msg.eventId, msg.kind)) {
        return { ok: true, duplicate: true };
    }

    const semanticDuplicate = findTwitterSemanticDuplicate(msg);
    if (semanticDuplicate) {
        eventCoordinator.markSeen(msg.eventId, 'twitter');
        persistCoordinator();
        return {
            ok: true,
            duplicate: true,
            semanticDuplicateOf: semanticDuplicate.eventId
        };
    }

    if (eventCoordinator.isPending(msg.eventId, msg.kind)) {
        const currentProcessor = eventCoordinator.processor;
        // Processor 自己报来的副本：它显然还活着，不必 ping
        if (currentProcessor && isSameMonitor(source, currentProcessor)) {
            return { ok: true, duplicate: true, pending: true };
        }
        if (currentProcessor) {
            const ping = await sendToMonitor(currentProcessor, { type: 'GMGN_PROCESSOR_PING' }, 5000);
            if (ping.ok) return { ok: true, duplicate: true, pending: true };
            monitorTabs.delete(currentProcessor.tabId);
            eventCoordinator.clearProcessor(currentProcessor.tabId, currentProcessor.documentId);
        }
    }

    if (!eventCoordinator.isPending(msg.eventId, msg.kind)) {
        eventCoordinator.markPending(msg.eventId, msg.kind, msg.payload);
        rememberTwitterSemantic(msg);
        // pending 记录已在内存中，Content 的提前完成回报可直接命中；
        // 持久化只为 SW 重启兜底，走防抖，避免每个事件都同步写一次完整快照（高峰期串行链主要耗时）。
        persistCoordinator();
    }

    return dispatchToCandidates(msg, source);
}

/** 按「当前 Processor → 上报方 → 其它存活 Tab」顺序派发，首个应答成功者即为 Processor */
async function dispatchToCandidates(msg, source) {
    const candidates = [];
    const current = eventCoordinator.processor;
    if (current) candidates.push(current);
    const sameRecord = (left, right) => left.tabId === right.tabId && left.documentId === right.documentId;
    const others = Array.from(monitorTabs.values());
    if (!others.some((record) => sameRecord(record, source))) others.push(source);
    others
        .sort((left, right) => (Number(right.visible === true) - Number(left.visible === true))
            || (Number(sameRecord(right, source)) - Number(sameRecord(left, source))))
        .forEach((record) => {
            if (!candidates.some((candidate) => sameRecord(candidate, record))) candidates.push(record);
        });

    let roleChanged = false;
    for (const candidate of candidates) {
        if (eventCoordinator.isCompleted(msg.eventId, msg.kind)) {
            persistCoordinator();
            return { ok: true, duplicate: true };
        }
        const previousProcessor = eventCoordinator.processor;
        const processor = eventCoordinator.assignProcessor(candidate.tabId, candidate.documentId);
        const processorChanged = !previousProcessor
            || previousProcessor.tabId !== processor.tabId
            || previousProcessor.documentId !== processor.documentId;

        if (processorChanged) {
            roleChanged = true;
            const replayed = await replayPendingEvents(processor, msg.eventId);
            if (!replayed) {
                monitorTabs.delete(candidate.tabId);
                eventCoordinator.clearProcessor(candidate.tabId, candidate.documentId);
                continue;
            }
        }

        // 常见路径：Processor 未变化 → 投递不占串行链，失败再排回链里故障转移
        if (!roleChanged) return deliverDeferred(processor, msg, source);
        const response = await sendProcessEvent(processor, msg.kind, msg.eventId, msg.payload);
        if (response.ok) {
            applyProcessorResponse(response, msg.eventId, msg.kind, msg.payload);
            persistCoordinator();
            broadcastProcessorRoles();
            return buildIngestResponse(source);
        }
        monitorTabs.delete(candidate.tabId);
        eventCoordinator.clearProcessor(candidate.tabId, candidate.documentId);
    }

    eventCoordinator.removePending(msg.eventId);
    persistCoordinator();
    return { ok: false, error: 'no_available_processor' };
}

function applyProcessorResponse(response, eventId, kind, payload, preservePendingTimestamp = false) {
    if (response.runtimeState) eventCoordinator.setRuntimeState(response.runtimeState);
    if (eventCoordinator.isCompleted(eventId, kind)) return;
    if (response.disposition === 'complete') {
        eventCoordinator.markSeen(eventId, kind);
        return;
    }
    if (!preservePendingTimestamp || !eventCoordinator.isPending(eventId, kind)) {
        eventCoordinator.markPending(eventId, kind, payload);
    }
}

async function replayPendingEvents(processor, excludeEventId = null) {
    const pendingEvents = eventCoordinator.getPending();
    for (const pending of pendingEvents) {
        if (pending.eventId === excludeEventId) continue;
        // 已送入 Offscreen 的事件无论哪个 Tab 是 Processor 都会播完，重放必然双播
        if (pending.dispatchedBy) continue;
        const response = await sendProcessEvent(processor, pending.kind, pending.eventId, pending.payload, true);
        if (!response.ok) return false;
        applyProcessorResponse(response, pending.eventId, pending.kind, pending.payload, true);
    }
    persistCoordinator();
    return true;
}

/**
 * 标记「需要展示更新说明」
 * popup 还会用 lastAcknowledgedVersion vs manifest.version 双保险
 */
function markUpdateNotice(reason, previousVersion) {
    let version = '0.0.0';
    try {
        version = chrome.runtime.getManifest().version;
    } catch (e) {
        /* ignore */
    }
    const updateNotice = {
        version,
        previousVersion: previousVersion || null,
        reason: reason || 'update',
        needShow: true,
        createdAt: Date.now()
    };
    chrome.storage.local.set({ updateNotice }, () => {
        if (chrome.runtime.lastError) {
            console.warn('[GMGN 盯盘伴侣] 写入 updateNotice 失败:', chrome.runtime.lastError.message);
            return;
        }
        console.log(`[GMGN 盯盘伴侣] 已标记更新说明 needShow | v${version} | ${reason}`);
    });
}

/**
 * 安装/升级时打开更新说明新标签页
 * - 真正版本变化 / 首次安装：打开
 * - 同版本重复加载（开发 ↻）：不重复刷标签
 */
function openUpdateNotesTab(reason, previousVersion) {
    let version = '0.0.0';
    try {
        version = chrome.runtime.getManifest().version;
    } catch (e) {
        /* ignore */
    }

    const isInstall = reason === 'install';
    const isRealUpdate = reason === 'update' && previousVersion && previousVersion !== version;
    // 开发态同版本 reload：previousVersion 常等于当前版本或缺失，避免刷屏
    const isSameVersionReload = reason === 'update' && (!previousVersion || previousVersion === version);

    if (!isInstall && !isRealUpdate) {
        if (isSameVersionReload) {
            console.log('[GMGN 盯盘伴侣] 同版本重新加载，跳过打开更新说明标签页');
        }
        return;
    }

    const qs = new URLSearchParams({
        v: version,
        reason: reason || 'update'
    });
    if (previousVersion) qs.set('from', previousVersion);

    const url = chrome.runtime.getURL(`update.html?${qs.toString()}`);

    chrome.storage.local.get(['lastChangelogTabVersion'], (res) => {
        // 同一版本只自动开一次标签（防止重复 onInstalled）
        if (res.lastChangelogTabVersion === version && isRealUpdate) {
            console.log('[GMGN 盯盘伴侣] 本版本更新说明标签已打开过，跳过');
            return;
        }
        chrome.tabs.create({ url, active: true }, (tab) => {
            if (chrome.runtime.lastError) {
                console.warn('[GMGN 盯盘伴侣] 打开更新说明页失败:', chrome.runtime.lastError.message);
                return;
            }
            chrome.storage.local.set({ lastChangelogTabVersion: version });
            console.log('[GMGN 盯盘伴侣] 已打开更新说明标签页', tab && tab.id, url);
        });
    });
}

chrome.runtime.onInstalled.addListener((details) => {
    console.log('[GMGN 盯盘伴侣] onInstalled', details);

    // 立刻打更新标记 + 新标签页展示说明
    if (details.reason === 'install' || details.reason === 'update') {
        markUpdateNotice(details.reason, details.previousVersion || null);
        openUpdateNotesTab(details.reason, details.previousVersion || null);
    }

    chrome.storage.local.get(['twitterAudioMappings', 'twitterTts', 'walletTts'], (result) => {
        if (chrome.runtime.lastError) {
            console.warn('[GMGN 盯盘伴侣] onInstalled get 失败:', chrome.runtime.lastError.message);
            return;
        }
        const writes = {};

        if (!result.twitterAudioMappings) {
            writes.twitterAudioMappings = {
                elonmusk: { id: 'elonmusk.MP3', name: '马斯克专属', remark: '内置预设' },
                cz_binance: { id: 'cz.MP3', name: 'CZ专属', remark: '内置预设' },
                heyibinance: { id: 'heyi.MP3', name: '何一专属', remark: '内置预设' }
            };
            console.log('[GMGN 盯盘伴侣] 默认映射规则将初始化');
        }

        const normalizeTts = (tts) => ({
            voice: (tts && tts.voice) || 'zh-CN-XiaoxiaoNeural',
            rate: normalizeRate(tts && tts.rate),
            pitch: (tts && tts.pitch) || '+0%'
        });
        const tNorm = normalizeTts(result.twitterTts);
        const wNorm = normalizeTts(result.walletTts);
        // 仅在缺失配置或旧档位需映射时写回，保留用户已选的三档语速
        if (!result.twitterTts || (result.twitterTts.rate && result.twitterTts.rate !== tNorm.rate)) {
            writes.twitterTts = tNorm;
        }
        if (!result.walletTts || (result.walletTts.rate && result.walletTts.rate !== wNorm.rate)) {
            writes.walletTts = wNorm;
        }

        if (Object.keys(writes).length === 0) return;
        chrome.storage.local.set(writes, () => {
            if (writes.twitterAudioMappings) {
                console.log('[GMGN 盯盘伴侣] 默认映射规则初始化成功！');
            }
        });
    });
});

// 开发态：有的 Chrome 对「同版本重新加载」不一定可靠触发 onInstalled
// 用 runtime.onStartup 无法覆盖 reload；popup 侧版本对比才是最终兜底

/** 确保 offscreen 文档存在（AUDIO_PLAYBACK） */
async function ensureOffscreenDocument() {
    try {
        if (chrome.runtime.getContexts) {
            const contexts = await chrome.runtime.getContexts({
                contextTypes: ['OFFSCREEN_DOCUMENT'],
                documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
            });
            if (contexts && contexts.length > 0) return true;
        }
    } catch (e) {
        // 旧版 Chrome 无 getContexts：尝试 create，已存在会报错
    }

    if (offscreenCreating) {
        await offscreenCreating;
        return true;
    }

    offscreenCreating = (async () => {
        try {
            if (!chrome.offscreen || !chrome.offscreen.createDocument) {
                throw new Error('当前 Chrome 不支持 chrome.offscreen');
            }
            await chrome.offscreen.createDocument({
                url: OFFSCREEN_URL,
                // BLOBS：处理 Blob/DataURL 音频数据；同时避免 AUDIO_PLAYBACK
                // 单一理由下 30s 无声即被回收，保活节拍器需要文档常驻
                reasons: ['AUDIO_PLAYBACK', 'BLOBS'],
                justification: 'GMGN 标签页在后台时仍需播报推特/钱包提示音与 TTS，并处理 Blob 音频数据、维持推送保活节拍'
            });
            console.log('[GMGN 盯盘伴侣] Offscreen 播报文档已创建');
        } catch (e) {
            const msg = String(e && e.message ? e.message : e);
            if (/already exists|Only a single offscreen/i.test(msg)) return;
            console.warn('[GMGN 盯盘伴侣] 创建 Offscreen 失败:', msg);
            throw e;
        } finally {
            offscreenCreating = null;
        }
    })();

    await offscreenCreating;
    return true;
}

/**
 * 转发到 offscreen，并等待播放完成
 * @param {object} payload
 */
async function relayToOffscreen(payload) {
    await ensureOffscreenDocument();
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(
                { target: 'offscreen', ...payload },
                (resp) => {
                    if (chrome.runtime.lastError) {
                        resolve({ ok: false, error: chrome.runtime.lastError.message });
                        return;
                    }
                    resolve(resp || { ok: false, error: 'no_response' });
                }
            );
        } catch (e) {
            resolve({ ok: false, error: String(e && e.message ? e.message : e) });
        }
    });
}

// ════════════════════════════════════════════════════════════
// 🫀 WSS 保活引擎
// 后台标签页定时器被 Chrome 强节流（隐藏 >5min 后 1 次/分钟），
// GMGN 页面自身的 10s 推送心跳失效 → 服务端断线 → 推特/钱包推送
// 时断时续直至全停（刷新才恢复）。offscreen 文档不受该节流影响，
// 由它每 10s 发 GMGN_KEEPALIVE_TICK，SW 转发到各 GMGN 标签页代发心跳。
// ════════════════════════════════════════════════════════════
let lastKeepaliveEnsureAt = 0;

/** 确保 offscreen 保活节拍器存在（节流为 25s 一次检查，调用方可高频触发） */
function ensureKeepaliveEngine() {
    const now = Date.now();
    if (now - lastKeepaliveEnsureAt < 25000) return;
    lastKeepaliveEnsureAt = now;
    ensureOffscreenDocument().catch(() => {});
}

function sendWssKeepaliveToTab(tabId) {
    try {
        chrome.tabs.sendMessage(tabId, { type: 'GMGN_WSS_KEEPALIVE' }, (response) => {
            if (chrome.runtime.lastError || !response || response.ok !== true) return;
            // 保活应答顺带刷新监控存活时间，弥补后台心跳被节流到 60s 的空窗
            const record = monitorTabs.get(tabId);
            if (record) {
                record.lastSeenAt = Date.now();
                record.visible = response.visible === true;
            } else {
                monitorTabs.set(tabId, {
                    tabId,
                    documentId: null,
                    lastSeenAt: Date.now(),
                    visible: response.visible === true
                });
            }
        });
    } catch (error) {
        // Tab 已关闭等场景直接忽略，onRemoved 会做故障转移
    }
}

function handleKeepaliveTick() {
    if (monitorTabs.size > 0) {
        for (const tabId of monitorTabs.keys()) sendWssKeepaliveToTab(tabId);
        return;
    }
    // SW 冷启动后监控表为空：按 URL 找回 GMGN 标签页
    try {
        chrome.tabs.query({
            url: [
                '*://*.gmgn.ai/*',
                '*://gmgn.ai/*',
                '*://*.debot.ai/*',
                '*://debot.ai/*',
                '*://web3.okx.com/*'
            ]
        }, (tabs) => {
            if (chrome.runtime.lastError || !Array.isArray(tabs)) return;
            tabs.forEach((tab) => {
                if (tab && Number.isInteger(tab.id)) sendWssKeepaliveToTab(tab.id);
            });
        });
    } catch (error) {
        // tabs API 异常时等待下一拍
    }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return false;

    if (msg.type === 'GMGN_KEEPALIVE_TICK') {
        handleKeepaliveTick();
        sendResponse({ ok: true });
        return false;
    }

    if (msg.type === 'GMGN_DIAGNOSTIC_LOG') {
        if (!debugLoggingEnabled) {
            sendResponse({ ok: true, disabled: true });
            return false;
        }
        queueDiagnosticLog(msg.entry, sender);
        sendResponse({ ok: true });
        return false;
    }

    if (msg.type === 'GMGN_REGISTER_MONITOR' || msg.type === 'GMGN_MONITOR_HEARTBEAT') {
        ensureKeepaliveEngine();
        coordinatorReady.then(async () => {
            const visible = msg.visible === true
                || (msg.visible !== false && msg.type === 'GMGN_REGISTER_MONITOR');
            const preferProcessor = msg.preferProcessor === true;
            const processorEligible = msg.processorEligible !== false;
            const registration = registerMonitor(sender, {
                visible,
                preferProcessor,
                processorEligible,
                allowStaleTakeover: msg.type === 'GMGN_MONITOR_HEARTBEAT' || preferProcessor
            });
            if (!registration || !registration.record) {
                sendResponse({ ok: false, error: 'invalid_sender' });
                return;
            }
            const processor = await finalizeProcessorAssignment(registration.processorChanged);
            // 轻量心跳且未切换：仅刷新持久化标记，避免写放大
            if (!registration.processorChanged && msg.type === 'GMGN_REGISTER_MONITOR') {
                await persistCoordinator(true);
            } else if (!registration.processorChanged) {
                persistCoordinator(false);
            }
            sendResponse({
                ok: true,
                processor,
                isProcessor: isProcessorRecord(registration.record)
            });
        }).catch((error) => {
            sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
        });
        return true;
    }

    if (msg.type === 'GMGN_INGEST_EVENT') {
        ensureKeepaliveEngine();
        if (!isActionableMonitorEvent(msg.kind, msg.payload)) {
            sendResponse({ ok: true, ignored: true });
            return false;
        }
        const duplicate = fastDuplicateResponse(msg, sender);
        if (duplicate) {
            sendResponse(duplicate);
            return false;
        }
        enqueueIngest(() => routeMonitorEvent(msg, sender))
            .then(resolveIngestResult)
            .then(sendResponse)
            .catch((error) => {
                sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
            });
        return true;
    }

    if (msg.type === 'GMGN_RUNTIME_STATE') {
        coordinatorReady.then(() => {
            const authorized = sender.tab && eventCoordinator.isProcessor(
                sender.tab.id,
                sender.documentId || null,
                msg.processorEpoch
            );
            if (!authorized) {
                sendResponse({ ok: false, error: 'stale_processor' });
                return;
            }
            eventCoordinator.setRuntimeState(msg.runtimeState);
            persistCoordinator();
            sendResponse({ ok: true });
        }).catch((error) => {
            sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
        });
        return true;
    }

    if (msg.type === 'GMGN_EVENT_COMPLETE') {
        coordinatorReady.then(async () => {
            const authorized = sender.tab && eventCoordinator.isProcessor(
                sender.tab.id,
                sender.documentId || null,
                msg.processorEpoch
            );
            const requestedIds = Array.isArray(msg.eventIds) ? msg.eventIds : [];
            // 旧 Processor 降级后仍可回报「它自己已送入 Offscreen」的事件
            const completedIds = authorized
                ? requestedIds
                : requestedIds.filter((eventId) => sender.tab && eventCoordinator.isDispatchedBy(
                    eventId,
                    sender.tab.id,
                    sender.documentId || null
                ));
            if (completedIds.length === 0) {
                sendResponse({ ok: false, error: 'stale_processor' });
                return;
            }
            eventCoordinator.complete(completedIds);
            completedIds.forEach((eventId) => playbackRetryCounts.delete(eventId));
            if (authorized && msg.runtimeState) eventCoordinator.setRuntimeState(msg.runtimeState);
            persistCoordinator();
            sendResponse({ ok: true });
        }).catch((error) => {
            sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
        });
        return true;
    }

    if (msg.type === 'GMGN_EVENT_RETRY') {
        coordinatorReady.then(async () => {
            const authorized = sender.tab && eventCoordinator.isProcessor(
                sender.tab.id,
                sender.documentId || null,
                msg.processorEpoch
            );
            if (!authorized) {
                sendResponse({ ok: false, error: 'stale_processor' });
                return;
            }
            if (msg.runtimeState) eventCoordinator.setRuntimeState(msg.runtimeState);
            const processor = eventCoordinator.processor;
            const eventIds = Array.isArray(msg.eventIds) ? msg.eventIds : [];
            const retried = [];
            for (const eventId of eventIds) {
                const pending = eventCoordinator.pending.get(eventId);
                if (!pending) continue;
                const retryCount = (playbackRetryCounts.get(eventId) || 0) + 1;
                playbackRetryCounts.set(eventId, retryCount);
                if (retryCount > 2) {
                    console.warn('[GMGN 盯盘伴侣] 播放重试超过上限:', eventId, msg.error);
                    continue;
                }
                // 播放失败 = 并未真正播完，撤销已开播登记，允许重试与后续重放
                eventCoordinator.clearDispatched(eventId);
                const response = await sendProcessEvent(processor, pending.kind, eventId, pending.payload, true);
                if (response.ok) {
                    applyProcessorResponse(response, eventId, pending.kind, pending.payload, true);
                    retried.push(eventId);
                }
            }
            await persistCoordinator(true);
            sendResponse({ ok: true, retried });
        }).catch((error) => {
            sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
        });
        return true;
    }

    // content → SW → offscreen 播放
    if (msg.type === 'OFFSCREEN_PLAY' || msg.type === 'OFFSCREEN_WARMUP' || msg.type === 'OFFSCREEN_STOP') {
        if (msg.type === 'OFFSCREEN_PLAY' && sender.tab) {
            coordinatorReady.then(() => {
                const eventIds = Array.isArray(msg.eventIds) ? msg.eventIds.filter(Boolean) : [];
                const documentId = sender.documentId || null;
                const isCurrentProcessor = eventCoordinator.isProcessor(
                    sender.tab.id,
                    documentId,
                    msg.processorEpoch
                );
                // 已降级的旧 Processor：仅允许把切换前已开播事件的后续分段播完，不允许开新事件
                const continuesOwnDispatch = !isCurrentProcessor
                    && eventIds.length > 0
                    && eventIds.every((eventId) => eventCoordinator.isDispatchedBy(eventId, sender.tab.id, documentId));
                if (!isCurrentProcessor && !continuesOwnDispatch) {
                    sendResponse({ ok: false, error: 'stale_processor' });
                    return;
                }
                // 登记已送入 Offscreen：之后切换播放 Tab 时这些事件不再重放给新 Processor
                if (isCurrentProcessor && eventIds.length > 0) {
                    eventCoordinator.markDispatched(eventIds, sender.tab.id, documentId);
                    persistCoordinator();
                }
                relayToOffscreen({
                    type: 'OFFSCREEN_PLAY',
                    channel: msg.channel || 'tts',
                    items: msg.items || [],
                    volume: msg.volume,
                    createdAt: msg.createdAt,
                    expiresAt: msg.expiresAt,
                    source: msg.source,
                    segmentGapMs: msg.segmentGapMs,
                    traceId: msg.traceId,
                    diagnostic: msg.diagnostic
                }).then(sendResponse).catch((error) => {
                    sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
                });
            }).catch((error) => {
                sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
            });
            return true;
        }

        const payload =
            msg.type === 'OFFSCREEN_PLAY'
                ? {
                      type: 'OFFSCREEN_PLAY',
                      channel: msg.channel || 'tts',
                      items: msg.items || [],
                      volume: msg.volume,
                      createdAt: msg.createdAt,
                      expiresAt: msg.expiresAt,
                      source: msg.source,
                      segmentGapMs: msg.segmentGapMs,
                      traceId: msg.traceId,
                      diagnostic: msg.diagnostic
                  }
                : msg.type === 'OFFSCREEN_WARMUP'
                  ? { type: 'OFFSCREEN_WARMUP' }
                  : { type: 'OFFSCREEN_STOP', channel: msg.channel };

        relayToOffscreen(payload)
            .then(sendResponse)
            .catch((e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
        return true; // async
    }

    // popup 主动查询 / 强制标记（调试用）
    if (msg.type === 'FORCE_UPDATE_NOTICE') {
        markUpdateNotice('manual', null);
        sendResponse({ ok: true });
        return true;
    }

    return false;
});

async function failoverRemovedMonitor(tabId, documentId) {
    await coordinatorReady;
    if (!eventCoordinator.clearProcessor(tabId, documentId)) {
        // 非 Processor 关闭也要从候选表移除
        monitorTabs.delete(tabId);
        return;
    }
    // 优先前台 Tab，其次任意存活候选
    const candidates = Array.from(monitorTabs.values())
        .filter((record) => record.tabId !== tabId)
        .sort((left, right) => Number(right.visible === true) - Number(left.visible === true));
    for (const candidate of candidates) {
        const processor = eventCoordinator.assignProcessor(candidate.tabId, candidate.documentId);
        const ping = await sendToMonitor(processor, { type: 'GMGN_PROCESSOR_PING' }, 1500);
        if (ping.ok && await replayPendingEvents(processor)) {
            broadcastProcessorRoles();
            await persistCoordinator(true);
            return;
        }
        monitorTabs.delete(candidate.tabId);
        eventCoordinator.clearProcessor(candidate.tabId, candidate.documentId);
    }
    broadcastProcessorRoles();
    await persistCoordinator(true);
}

function removeMonitorAndFailover(tabId) {
    const removed = monitorTabs.get(tabId);
    monitorTabs.delete(tabId);
    failoverRemovedMonitor(tabId, removed && removed.documentId).catch((error) => {
        console.warn('[GMGN 盯盘伴侣] Processor 故障转移失败:', error);
    });
}

chrome.tabs.onRemoved.addListener((tabId) => {
    removeMonitorAndFailover(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo && changeInfo.discarded === true) {
        removeMonitorAndFailover(tabId);
    }
});

// SW 每次唤醒都确保保活节拍器在位（offscreen 常驻，10s 一拍反向保持 SW 活跃）
ensureKeepaliveEngine();

console.log('[GMGN 盯盘伴侣] Service Worker 已加载', chrome.runtime.getManifest().version);
