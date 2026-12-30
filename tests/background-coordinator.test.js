const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { EventCoordinator } = require('../lib/event-coordinator.js');

function createEvent() {
    const listeners = [];
    return {
        listeners,
        addListener(listener) {
            listeners.push(listener);
        }
    };
}

function createBackgroundHarness() {
    const onMessage = createEvent();
    const onInstalled = createEvent();
    const onStorageChanged = createEvent();
    const onRemoved = createEvent();
    const onUpdated = createEvent();
    const sessionState = {};
    let tabsSendHandler = null;

    const chrome = {
        runtime: {
            id: 'test-extension',
            lastError: null,
            onMessage,
            onInstalled,
            getManifest: () => ({ version: '0.0.0-test' }),
            sendMessage(_message, callback) {
                if (callback) callback({ ok: true });
            },
            getContexts: async () => []
        },
        storage: {
            onChanged: onStorageChanged,
            session: {
                get(keys, callback) {
                    const result = {};
                    for (const key of keys) result[key] = sessionState[key];
                    callback(result);
                },
                set(values, callback) {
                    Object.assign(sessionState, structuredClone(values));
                    callback();
                }
            },
            local: {
                get(_keys, callback) { callback({}); },
                set(_values, callback) { if (callback) callback(); }
            }
        },
        tabs: {
            onRemoved,
            onUpdated,
            sendMessage(tabId, message, options, callback) {
                const done = typeof options === 'function' ? options : callback;
                if (!tabsSendHandler) {
                    done({ ok: false });
                    return;
                }
                tabsSendHandler(tabId, message, done);
            }
        },
        offscreen: {
            createDocument: async () => {}
        }
    };

    const context = vm.createContext({
        GmgnEventCoordinator: EventCoordinator,
        chrome,
        console: { log() {}, warn() {}, error() {} },
        setTimeout,
        clearTimeout,
        structuredClone,
        importScripts() {}
    });
    const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
    vm.runInContext(source, context);

    function dispatch(message, sender) {
        return new Promise((resolve, reject) => {
            const listener = onMessage.listeners[0];
            let settled = false;
            const timeout = setTimeout(() => reject(new Error(`message timeout: ${message.type}`)), 2000);
            const sendResponse = (response) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                resolve(response);
            };
            const keepAlive = listener(message, sender, sendResponse);
            if (keepAlive !== true && !settled) sendResponse(undefined);
        });
    }

    return {
        dispatch,
        onUpdated,
        sessionState,
        setTabsSendHandler(handler) {
            tabsSendHandler = handler;
        }
    };
}

test('background accepts completion that arrives before processor acknowledgement', async () => {
    const harness = createBackgroundHarness();
    const sender = { tab: { id: 7 }, documentId: 'doc-7' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR' }, sender);

    let processCount = 0;
    harness.setTabsSendHandler((_tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING') {
            callback({ ok: true });
            return;
        }
        processCount += 1;
        harness.dispatch({
            type: 'GMGN_EVENT_COMPLETE',
            eventIds: [message.eventId],
            processorEpoch: message.processorEpoch,
            runtimeState: { globalLastPlayTime: 123 }
        }, sender).then(() => {
            callback({
                ok: true,
                disposition: 'pending',
                runtimeState: { globalLastPlayTime: 123 }
            });
        });
    });

    const event = {
        type: 'GMGN_INGEST_EVENT',
        kind: 'twitter',
        eventId: 'twitter_race',
        payload: { triggers: [{ id: 'alice' }] }
    };
    const first = await harness.dispatch(event, sender);
    const duplicate = await harness.dispatch(event, sender);

    assert.equal(first.ok, true);
    assert.equal(duplicate.duplicate, true);
    assert.equal(processCount, 1);

    // 热路径持久化走 150ms 防抖
    await new Promise((resolve) => setTimeout(resolve, 200));
    const snapshot = harness.sessionState.gmgnEventCoordinatorState;
    assert.deepEqual(snapshot.pending, []);
    assert.equal(snapshot.seen[0][0], 'twitter_race');
    assert.deepEqual(snapshot.runtimeState, { globalLastPlayTime: 123 });
});

test('background suppresses semantic twitter duplicates with different raw event ids', async () => {
    const harness = createBackgroundHarness();
    const sender = { tab: { id: 41 }, documentId: 'doc-41' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR' }, sender);

    let processDeliveries = 0;
    harness.setTabsSendHandler((_tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING') {
            callback({ ok: true });
            return;
        }
        processDeliveries += 1;
        callback({ ok: true, disposition: 'pending', runtimeState: {} });
    });

    const payload = {
        triggers: [{ id: 'binancezh', tw: 'tweet' }],
        semanticKey: 'twitter_semantic_binancezh_tweet'
    };
    const first = await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'twitter',
        eventId: 'twitter_raw_a',
        payload
    }, sender);
    const duplicate = await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'twitter',
        eventId: 'twitter_raw_b',
        payload
    }, sender);

    assert.equal(first.ok, true);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.semanticDuplicateOf, 'twitter_raw_a');
    assert.equal(processDeliveries, 1);
});

test('background removes pending reservation when every processor rejects', async () => {
    const harness = createBackgroundHarness();
    const sender = { tab: { id: 9 }, documentId: 'doc-9' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR' }, sender);
    harness.setTabsSendHandler((_tabId, _message, callback) => callback({ ok: false }));

    const response = await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId: 'wallet_rejected',
        payload: { item: { h: '0x9', s: 'buy', cnt: 'processed' } }
    }, sender);

    assert.equal(response.ok, false);
    assert.equal(response.error, 'no_available_processor');

    await new Promise((resolve) => setTimeout(resolve, 180));
    const snapshot = harness.sessionState.gmgnEventCoordinatorState;
    assert.deepEqual(snapshot.pending, []);
});

test('a busy processor is not replaced when its ping takes longer than 500ms', async () => {
    const harness = createBackgroundHarness();
    const firstSender = { tab: { id: 21 }, documentId: 'doc-21' };
    const secondSender = { tab: { id: 22 }, documentId: 'doc-22' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR' }, firstSender);
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR' }, secondSender);

    let processDeliveries = 0;
    harness.setTabsSendHandler((_tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING') {
            setTimeout(() => callback({ ok: true }), 700);
            return;
        }
        processDeliveries += 1;
        callback({ ok: true, disposition: 'pending', runtimeState: {} });
    });

    const event = {
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId: 'wallet_busy_processor',
        payload: { item: { h: '0x21', s: 'buy', cnt: 'processed' } }
    };
    await harness.dispatch(event, firstSender);
    // 同事件由 Processor 再次上报：应走 pending 去重，而不是被第二 Tab 抢权
    const duplicate = await harness.dispatch(event, firstSender);

    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.pending, true);
    assert.equal(processDeliveries, 1);
    assert.equal(harness.sessionState.gmgnEventCoordinatorState.processor.tabId, 21);
});

test('ingest from a just-demoted tab is forwarded to the live processor instead of dropped', async () => {
    const harness = createBackgroundHarness();
    const processor = { tab: { id: 71 }, documentId: 'doc-71' };
    const follower = { tab: { id: 72 }, documentId: 'doc-72' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: true }, processor);
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: true }, follower);

    let processDeliveries = 0;
    const deliveredTo = [];
    harness.setTabsSendHandler((tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING' || message.type === 'GMGN_PROCESSOR_ROLE') {
            callback({ ok: true });
            return;
        }
        processDeliveries += 1;
        deliveredTo.push(tabId);
        callback({ ok: true, disposition: 'pending', runtimeState: {} });
    });

    const fromFollower = await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId: 'wallet_from_follower',
        payload: { item: { h: '0x72', s: 'buy', cnt: 'processed' } }
    }, follower);
    const fromProcessor = await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId: 'wallet_from_processor',
        payload: { item: { h: '0x71', s: 'buy', cnt: 'processed' } }
    }, processor);

    // 同一事件再由旧 Tab 报一次：按 eventId 去重，不再派发
    const followerDuplicate = await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId: 'wallet_from_follower',
        payload: { item: { h: '0x72', s: 'buy', cnt: 'processed' } }
    }, follower);

    assert.equal(fromFollower.ok, true);
    assert.equal(fromFollower.not_processor, true);
    assert.equal(fromFollower.isProcessor, false);
    assert.equal(fromFollower.forwarded, true);
    assert.equal(followerDuplicate.duplicate, true);
    assert.equal(fromProcessor.ok, true);
    assert.equal(fromProcessor.not_processor, undefined);
    assert.deepEqual(deliveredTo, [71, 71]);
    assert.equal(processDeliveries, 2);
    assert.equal(harness.sessionState.gmgnEventCoordinatorState.processor.tabId, 71);
});

test('authorized playback failure retries the pending event on the same processor', async () => {
    const harness = createBackgroundHarness();
    const sender = { tab: { id: 31 }, documentId: 'doc-31' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR' }, sender);

    let processDeliveries = 0;
    harness.setTabsSendHandler((_tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING') {
            callback({ ok: true });
            return;
        }
        processDeliveries += 1;
        callback({ ok: true, disposition: 'pending', runtimeState: { attempt: processDeliveries } });
    });

    await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId: 'wallet_retry',
        payload: { item: { h: '0x31', s: 'buy', cnt: 'processed' } }
    }, sender);
    const retry = await harness.dispatch({
        type: 'GMGN_EVENT_RETRY',
        eventIds: ['wallet_retry'],
        processorEpoch: 1,
        error: 'media_error',
        runtimeState: { attempt: 1 }
    }, sender);

    assert.equal(retry.ok, true);
    assert.deepEqual(Array.from(retry.retried), ['wallet_retry']);
    assert.equal(processDeliveries, 2);
    assert.equal(harness.sessionState.gmgnEventCoordinatorState.pending.length, 1);
});

test('background ignores non-trade wallet activity before processor coordination', async () => {
    const harness = createBackgroundHarness();
    const sender = { tab: { id: 51 }, documentId: 'doc-51' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR' }, sender);

    let processDeliveries = 0;
    harness.setTabsSendHandler((_tabId, _message, callback) => {
        processDeliveries += 1;
        callback({ ok: true, disposition: 'complete', runtimeState: {} });
    });

    const response = await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId: 'wallet_transfer_out',
        payload: { item: { h: '0x51', s: 'transferOut', cnt: 'processed' } }
    }, sender);

    assert.equal(response.ok, true);
    assert.equal(response.ignored, true);
    assert.equal(processDeliveries, 0);
});

test('discarding the processor immediately replays pending work on another tab', async () => {
    const harness = createBackgroundHarness();
    const firstSender = { tab: { id: 11 }, documentId: 'doc-11' };
    const secondSender = { tab: { id: 12 }, documentId: 'doc-12' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR' }, firstSender);

    const deliveries = [];
    harness.setTabsSendHandler((tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING') {
            callback({ ok: true });
            return;
        }
        if (message.type === 'GMGN_PROCESSOR_ROLE') {
            callback({ ok: true });
            return;
        }
        deliveries.push({ tabId, eventId: message.eventId, replayed: message.replayed === true });
        callback({
            ok: true,
            disposition: tabId === 11 ? 'pending' : 'complete',
            runtimeState: { globalLastPlayTime: tabId }
        });
    });

    await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'twitter',
        eventId: 'twitter_discard',
        payload: { triggers: [{ id: 'discard-test' }] }
    }, firstSender);
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR' }, secondSender);

    harness.onUpdated.listeners[0](11, { discarded: true });
    await new Promise((resolve) => setTimeout(resolve, 30));

    assert.deepEqual(deliveries, [
        { tabId: 11, eventId: 'twitter_discard', replayed: false },
        { tabId: 12, eventId: 'twitter_discard', replayed: true }
    ]);
    const snapshot = harness.sessionState.gmgnEventCoordinatorState;
    assert.equal(snapshot.processor.tabId, 12);
    assert.deepEqual(snapshot.pending, []);
    assert.equal(snapshot.seen[0][0], 'twitter_discard');
});

test('foreground preferProcessor takes over from sticky background processor', async () => {
    const harness = createBackgroundHarness();
    const backgroundSender = { tab: { id: 101 }, documentId: 'doc-101' };
    const foregroundSender = { tab: { id: 102 }, documentId: 'doc-102' };

    harness.setTabsSendHandler((_tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING' || message.type === 'GMGN_PROCESSOR_ROLE') {
            callback({ ok: true });
            return;
        }
        callback({ ok: true, disposition: 'complete', runtimeState: {} });
    });

    const first = await harness.dispatch({
        type: 'GMGN_REGISTER_MONITOR',
        visible: false,
        preferProcessor: false
    }, backgroundSender);
    const second = await harness.dispatch({
        type: 'GMGN_REGISTER_MONITOR',
        visible: true,
        preferProcessor: true
    }, foregroundSender);

    assert.equal(first.ok, true);
    assert.equal(first.isProcessor, true);
    assert.equal(second.ok, true);
    assert.equal(second.isProcessor, true);
    assert.equal(second.processor.tabId, 102);
    assert.equal(harness.sessionState.gmgnEventCoordinatorState.processor.tabId, 102);
});

test('silent heartbeat does not steal a fresh processor', async () => {
    const harness = createBackgroundHarness();
    const processorSender = { tab: { id: 201 }, documentId: 'doc-201' };
    const silentSender = { tab: { id: 202 }, documentId: 'doc-202' };

    harness.setTabsSendHandler((_tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING' || message.type === 'GMGN_PROCESSOR_ROLE') {
            callback({ ok: true });
            return;
        }
        callback({ ok: true, disposition: 'complete', runtimeState: {} });
    });

    await harness.dispatch({
        type: 'GMGN_REGISTER_MONITOR',
        visible: true,
        preferProcessor: true
    }, processorSender);
    const heartbeat = await harness.dispatch({
        type: 'GMGN_MONITOR_HEARTBEAT',
        visible: false,
        preferProcessor: false
    }, silentSender);

    assert.equal(heartbeat.ok, true);
    assert.equal(heartbeat.isProcessor, false);
    assert.equal(harness.sessionState.gmgnEventCoordinatorState.processor.tabId, 201);
});

test('ineligible tab cannot steal processor even with preferProcessor', async () => {
    const harness = createBackgroundHarness();
    const gmgnSender = { tab: { id: 301 }, documentId: 'doc-301' };
    const debotSender = { tab: { id: 302 }, documentId: 'doc-302' };

    harness.setTabsSendHandler((_tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING' || message.type === 'GMGN_PROCESSOR_ROLE') {
            callback({ ok: true });
            return;
        }
        callback({ ok: true, disposition: 'complete', runtimeState: {} });
    });

    const first = await harness.dispatch({
        type: 'GMGN_REGISTER_MONITOR',
        visible: false,
        preferProcessor: false,
        processorEligible: true
    }, gmgnSender);
    const second = await harness.dispatch({
        type: 'GMGN_REGISTER_MONITOR',
        visible: true,
        preferProcessor: true,
        processorEligible: false
    }, debotSender);

    assert.equal(first.ok, true);
    assert.equal(first.isProcessor, true);
    assert.equal(second.ok, true);
    assert.equal(second.isProcessor, false);
    assert.equal(harness.sessionState.gmgnEventCoordinatorState.processor.tabId, 301);
});

test('current processor yields when it becomes ineligible', async () => {
    const harness = createBackgroundHarness();
    const sender = { tab: { id: 401 }, documentId: 'doc-401' };

    harness.setTabsSendHandler((_tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING' || message.type === 'GMGN_PROCESSOR_ROLE') {
            callback({ ok: true });
            return;
        }
        callback({ ok: true, disposition: 'complete', runtimeState: {} });
    });

    const first = await harness.dispatch({
        type: 'GMGN_REGISTER_MONITOR',
        visible: true,
        preferProcessor: true,
        processorEligible: true
    }, sender);
    const yielded = await harness.dispatch({
        type: 'GMGN_MONITOR_HEARTBEAT',
        visible: true,
        preferProcessor: false,
        processorEligible: false
    }, sender);

    assert.equal(first.ok, true);
    assert.equal(first.isProcessor, true);
    assert.equal(yielded.ok, true);
    assert.equal(yielded.isProcessor, false);
    assert.equal(harness.sessionState.gmgnEventCoordinatorState.processor, null);
});

test('processor handover does not replay events already dispatched to offscreen', async () => {
    const harness = createBackgroundHarness();
    const oldTab = { tab: { id: 501 }, documentId: 'doc-501' };
    const newTab = { tab: { id: 502 }, documentId: 'doc-502' };

    const deliveries = [];
    harness.setTabsSendHandler((tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING' || message.type === 'GMGN_PROCESSOR_ROLE') {
            callback({ ok: true });
            return;
        }
        deliveries.push({ tabId, eventId: message.eventId, replayed: message.replayed === true });
        callback({ ok: true, disposition: 'pending', runtimeState: {} });
    });

    const registered = await harness.dispatch({
        type: 'GMGN_REGISTER_MONITOR', visible: true, preferProcessor: true
    }, oldTab);
    const oldEpoch = registered.processor.epoch;
    const ingest = (eventId) => harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId,
        payload: { item: { h: eventId, s: 'buy', cnt: 'processed' } }
    }, oldTab);
    await ingest('wallet_playing');
    await ingest('wallet_queued');

    // 旧 Processor 已把 wallet_playing 送入 Offscreen（正在播）
    const play = await harness.dispatch({
        type: 'OFFSCREEN_PLAY', channel: 'tts', items: [], processorEpoch: oldEpoch,
        eventIds: ['wallet_playing']
    }, oldTab);
    assert.equal(play.ok, true);

    // 用户切到另一个 Tab：前台接管
    const takeover = await harness.dispatch({
        type: 'GMGN_REGISTER_MONITOR', visible: true, preferProcessor: true
    }, newTab);
    assert.equal(takeover.isProcessor, true);

    // 只重放尚未开播的 wallet_queued，正在播的 wallet_playing 不再给新 Tab
    assert.deepEqual(deliveries.filter((d) => d.tabId === 502), [
        { tabId: 502, eventId: 'wallet_queued', replayed: true }
    ]);

    // 旧 Tab 可以播完自己已开播事件的后续分段，但不能开新事件
    const continued = await harness.dispatch({
        type: 'OFFSCREEN_PLAY', channel: 'tts', items: [], processorEpoch: null,
        eventIds: ['wallet_playing']
    }, oldTab);
    const rejected = await harness.dispatch({
        type: 'OFFSCREEN_PLAY', channel: 'tts', items: [], processorEpoch: null,
        eventIds: ['wallet_queued']
    }, oldTab);
    assert.equal(continued.ok, true);
    assert.equal(rejected.error, 'stale_processor');

    // 旧 Tab 播完后的完成回报被接收
    const completed = await harness.dispatch({
        type: 'GMGN_EVENT_COMPLETE', eventIds: ['wallet_playing', 'wallet_queued'], processorEpoch: null
    }, oldTab);
    assert.equal(completed.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const snapshot = harness.sessionState.gmgnEventCoordinatorState;
    assert.deepEqual(snapshot.seen.map(([id]) => id), ['wallet_playing']);
    assert.deepEqual(snapshot.pending.map(([id]) => id), ['wallet_queued']);
});

test('playback retry clears dispatch mark so the event can be replayed again', () => {
    const coordinator = new EventCoordinator();
    coordinator.markPending('e1', 'wallet', { item: {} });
    coordinator.markDispatched(['e1'], 1, 'doc-1');
    // 处理响应晚于 OFFSCREEN_PLAY 到达时，刷新 pending 不能丢开播登记
    coordinator.markPending('e1', 'wallet', { item: {} });
    assert.equal(coordinator.isDispatchedBy('e1', 1, 'doc-1'), true);
    assert.equal(coordinator.isDispatchedBy('e1', 2, 'doc-2'), false);
    coordinator.clearDispatched('e1');
    assert.equal(coordinator.isDispatchedBy('e1', 1, 'doc-1'), false);
});

test('multi-tab: duplicate copies from every tab are answered at the entry without extra deliveries', async () => {
    const harness = createBackgroundHarness();
    const tabs = [1, 2, 3, 4, 5].map((id) => ({ tab: { id: 900 + id }, documentId: `doc-${900 + id}` }));
    for (const sender of tabs) {
        await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: false }, sender);
    }
    const deliveries = [];
    harness.setTabsSendHandler((tabId, message, callback) => {
        if (message.type === 'GMGN_PROCESSOR_PING' || message.type === 'GMGN_PROCESSOR_ROLE') {
            callback({ ok: true });
            return;
        }
        deliveries.push({ tabId, eventId: message.eventId, hasState: message.runtimeState !== undefined });
        callback({ ok: true, disposition: 'pending', runtimeState: { cooldown: deliveries.length } });
    });

    const ingest = (sender, eventId) => harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId,
        payload: { item: { h: eventId, s: 'buy', cnt: 'processed' } }
    }, sender);
    const firstCopies = await Promise.all(tabs.map((sender) => ingest(sender, 'wallet_multi_a')));
    const secondCopies = await Promise.all(tabs.map((sender) => ingest(sender, 'wallet_multi_b')));

    assert.equal(deliveries.length, 2);
    assert.ok(deliveries.every((d) => d.tabId === 901));
    assert.equal(firstCopies.filter((r) => r.duplicate === true).length, 4);
    assert.equal(secondCopies.filter((r) => r.duplicate === true).length, 4);
    // 冷却状态只在 Processor 首次拿到派发时下发，后续同一 Processor 不再整表克隆
    assert.deepEqual(deliveries.map((d) => d.hasState), [false, false]);
});

test('multi-tab: an unresponsive processor is replaced by the reporting tab on the first event', async () => {
    const harness = createBackgroundHarness();
    const frozen = { tab: { id: 801 }, documentId: 'doc-801' };
    const alive = { tab: { id: 802 }, documentId: 'doc-802' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: true }, frozen);
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: false }, alive);

    const deliveries = [];
    harness.setTabsSendHandler((tabId, message, callback) => {
        if (tabId === 801) {
            callback({ ok: false });
            return;
        }
        if (message.type === 'GMGN_PROCESSOR_PING' || message.type === 'GMGN_PROCESSOR_ROLE') {
            callback({ ok: true });
            return;
        }
        deliveries.push({ tabId, eventId: message.eventId, hasState: message.runtimeState !== undefined });
        callback({ ok: true, disposition: 'pending', runtimeState: {} });
    });

    const response = await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'twitter',
        eventId: 'twitter_frozen_processor',
        payload: { triggers: [{ id: 'alice' }] }
    }, alive);

    assert.equal(response.ok, true);
    assert.equal(response.isProcessor, true);
    assert.equal(response.processorTabId, 802);
    assert.deepEqual(deliveries.map((d) => [d.tabId, d.eventId]), [[802, 'twitter_frozen_processor']]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(harness.sessionState.gmgnEventCoordinatorState.processor.tabId, 802);
});

test('slow processor round-trips do not queue later events behind earlier ones', async () => {
    const harness = createBackgroundHarness();
    const sender = { tab: { id: 701 }, documentId: 'doc-701' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: true }, sender);
    const sentAt = {};
    harness.setTabsSendHandler((_tabId, message, callback) => {
        if (message.type !== 'GMGN_PROCESS_EVENT') {
            callback({ ok: true });
            return;
        }
        sentAt[message.eventId] = Date.now();
        // 模拟 GMGN 页面主线程繁忙：每次应答 300ms
        setTimeout(() => callback({ ok: true, disposition: 'pending' }), 300);
    });
    const ingest = (eventId) => harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId,
        payload: { item: { h: eventId, s: 'buy', cnt: 'processed' } }
    }, sender);
    const results = await Promise.all(['wallet_slow_1', 'wallet_slow_2', 'wallet_slow_3'].map(ingest));
    assert.ok(results.every((r) => r.ok === true && r.isProcessor === true));
    const spread = sentAt.wallet_slow_3 - sentAt.wallet_slow_1;
    assert.ok(spread < 150, `later events waited ${spread}ms for earlier round-trips`);
});

test('concurrent failover replays each pending event to the new processor exactly once', async () => {
    const harness = createBackgroundHarness();
    const frozen = { tab: { id: 711 }, documentId: 'doc-711' };
    const backup = { tab: { id: 712 }, documentId: 'doc-712' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: true }, frozen);
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: false }, backup);
    const deliveries = [];
    harness.setTabsSendHandler((tabId, message, callback) => {
        if (tabId === 711) {
            callback({ ok: false });
            return;
        }
        if (message.type === 'GMGN_PROCESS_EVENT') deliveries.push(`${tabId}:${message.eventId}`);
        callback({ ok: true, disposition: 'pending' });
    });
    const ingest = (eventId) => harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'twitter',
        eventId,
        payload: { triggers: [{ id: eventId }] }
    }, frozen);
    const results = await Promise.all(['tw_fail_1', 'tw_fail_2', 'tw_fail_3'].map(ingest));
    assert.ok(results.every((r) => r.ok === true));
    const to712 = deliveries.filter((d) => d.startsWith('712:'));
    assert.deepEqual([...to712].sort(), ['712:tw_fail_1', '712:tw_fail_2', '712:tw_fail_3']);
});

test('a slow but alive processor keeps the role: ping succeeds and delivery is retried', async () => {
    const harness = createBackgroundHarness();
    const busy = { tab: { id: 721 }, documentId: 'doc-721' };
    const other = { tab: { id: 722 }, documentId: 'doc-722' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: true }, busy);
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: false }, other);
    let attempts = 0;
    harness.setTabsSendHandler((tabId, message, callback) => {
        if (message.type !== 'GMGN_PROCESS_EVENT') {
            callback({ ok: true });
            return;
        }
        assert.equal(tabId, 721);
        attempts += 1;
        // 第一次投递被拒（模拟超时），第二次正常
        callback(attempts === 1 ? { ok: false } : { ok: true, disposition: 'pending' });
    });
    const response = await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'wallet',
        eventId: 'wallet_busy_retry',
        payload: { item: { h: '0x721', s: 'buy', cnt: 'processed' } }
    }, other);
    assert.equal(response.ok, true);
    assert.equal(response.forwarded, true);
    assert.equal(response.processorTabId, 721);
    assert.equal(attempts, 2);
});

test('failover prefers a foreground tab over the background reporter', async () => {
    const harness = createBackgroundHarness();
    const dead = { tab: { id: 731 }, documentId: 'doc-731' };
    const reporter = { tab: { id: 732 }, documentId: 'doc-732' };
    const foreground = { tab: { id: 733 }, documentId: 'doc-733' };
    await harness.dispatch({ type: 'GMGN_REGISTER_MONITOR', visible: true }, dead);
    await harness.dispatch({ type: 'GMGN_MONITOR_HEARTBEAT', visible: false }, reporter);
    await harness.dispatch({ type: 'GMGN_MONITOR_HEARTBEAT', visible: true }, foreground);
    harness.setTabsSendHandler((tabId, _message, callback) => {
        callback(tabId === 731 ? { ok: false } : { ok: true, disposition: 'pending' });
    });
    const response = await harness.dispatch({
        type: 'GMGN_INGEST_EVENT',
        kind: 'twitter',
        eventId: 'tw_prefers_foreground',
        payload: { triggers: [{ id: 'fg' }] }
    }, reporter);
    assert.equal(response.ok, true);
    assert.equal(response.processorTabId, 733);
    assert.equal(response.isProcessor, false);
    assert.equal(response.not_processor, true);
});
