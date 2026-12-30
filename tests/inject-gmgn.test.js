const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class FakeWebSocket {
    constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.listeners = {};
    }

    addEventListener(type, listener) {
        (this.listeners[type] || (this.listeners[type] = [])).push(listener);
    }

    send(data) {
        (this.sent || (this.sent = [])).push(data);
    }

    emit(data) {
        (this.listeners.message || []).forEach((listener) => listener({ data }));
    }
}

// 每次 loadInject 新建类：inject 会包装 prototype，共用会导致重复包装
function createFakeXhrClass() {
    class FakeXMLHttpRequest {
        constructor() {
            this.listeners = {};
            this.status = 0;
            this.responseType = '';
            this.responseText = '';
        }

        addEventListener(type, listener) {
            const list = this.listeners[type] || (this.listeners[type] = []);
            if (!list.includes(listener)) list.push(listener);
        }

        respond(status, text) {
            this.status = status;
            this.responseText = text;
            (this.listeners.load || []).forEach((listener) => listener.call(this));
        }
    }
    FakeXMLHttpRequest.prototype.open = function (method, url) { this.openedUrl = url; };
    FakeXMLHttpRequest.prototype.send = function (body) { this.sentBody = body; };
    return FakeXMLHttpRequest;
}

function loadInject(extraGlobals = {}) {
    const events = [];
    const windowListeners = {};
    const context = {
        ...extraGlobals,
        WebSocket: FakeWebSocket,
        XMLHttpRequest: createFakeXhrClass(),
        CustomEvent: class {
            constructor(type, init) {
                this.type = type;
                this.detail = init && init.detail;
            }
        },
        URL,
        location: { href: 'https://gmgn.ai/monitor?chain=sol' },
        console: { log() {}, warn() {}, error() {} },
        addEventListener(type, listener) {
            (windowListeners[type] || (windowListeners[type] = [])).push(listener);
        },
        dispatchEvent(event) {
            events.push(event);
            (windowListeners[event.type] || []).forEach((listener) => listener(event));
            return true;
        }
    };
    context.window = context;
    vm.createContext(context);
    for (const file of ['lib/twitter-event.js', 'inject.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
    }
    const ws = new context.WebSocket('wss://ws.gmgn.ai/rrs_ws?device_id=x');
    return { ws, events, context };
}

test('keepalive uses the current GMGN heartbeat format and only fires when the page is idle', () => {
    const { ws, context } = loadInject();
    // 服务端心跳回包（新格式 channel=heartbeat）即标记为推送连接
    ws.emit('{"channel":"heartbeat","conn_id":"c","data":[{"server_ts":1,"client_ts":1}]}');
    context.dispatchEvent(new context.CustomEvent('GMGN_WS_KEEPALIVE'));
    assert.equal(ws.sent.length, 1);
    const frame = JSON.parse(ws.sent[0]);
    assert.equal(frame.action, 'heartbeat');
    assert.equal(typeof frame.client_ts, 'number');
    assert.equal(typeof frame.srv_ts, 'number');
    assert.equal(frame.channel, undefined);

    // 页面刚发过协议帧：不代发，避免与 GMGN 自带 5s 心跳撞车
    ws.send('{"action":"heartbeat","client_ts":2,"srv_ts":2}');
    context.dispatchEvent(new context.CustomEvent('GMGN_WS_KEEPALIVE'));
    assert.equal(ws.sent.length, 2);
});

test('remark sniffer forwards GMGN remark traffic and ignores other XHR', () => {
    const { events, context } = loadInject();
    const body = JSON.stringify({ code: 0, data: { remarks: [{ handle: 'aa_afeng', platform: 0, remark: '阿峰' }] } });
    const remarkXhr = new context.XMLHttpRequest();
    remarkXhr.open('GET', '/vas/api/v1/twitter/user/remark?device_id=x');
    remarkXhr.send(null);
    remarkXhr.respond(200, body);

    const walletEdit = new context.XMLHttpRequest();
    walletEdit.open('POST', 'https://gmgn.ai/api/v1/remark_wallet_v2?x=1');
    walletEdit.send('{"chain":"sol","remark_addresses":[["A","n",""]]}');
    walletEdit.respond(200, '{"code":0}');

    for (const url of ['/api/v1/follow/follow_wallet_list', '/api/v1/show_remark_tokens/sol', '/gmgn-go-follow/api/v1/remark/list', '/vas/api/v1/follow/follow_wallet_trade_list']) {
        const other = new context.XMLHttpRequest();
        other.open('POST', url);
        other.send('{}');
        other.respond(200, '{"code":0}');
        assert.equal(other.listeners.load, undefined, `${url} gets no listener`);
    }

    const traffic = events.filter((event) => event.type === 'GMGN_REMARKS_TRAFFIC');
    assert.equal(traffic.length, 2);
    assert.equal(traffic[0].detail.response, body);
    assert.equal(traffic[1].detail.requestBody, '{"chain":"sol","remark_addresses":[["A","n",""]]}');
});

test('inject endpoint whitelist matches lib/gmgn-remarks.js', () => {
    const { context } = loadInject();
    const { isRemarkApiUrl } = require('../lib/gmgn-remarks.js');
    const urls = [
        '/vas/api/v1/twitter/user/remark?a=1', '/vas/api/v1/twitter/user/remark/operate',
        '/vas/api/v1/twitter/user/remark/import', '/api/v1/remark_wallets_multi_chain',
        '/api/v1/remark_wallet_v2', '/api/v1/batch_remark_wallets', '/api/v1/delete_all_remark_wallets/sol',
        '/api/v1/show_remark_tokens/sol', '/api/v1/remark_tokens', '/gmgn-go-follow/api/v1/remark/update',
        '/api/v1/follow/business_group_multi_chain/list?x=1', '/api/v1/follow/follow_wallet_page_multi_chain',
        '/api/v1/follow/follow_wallet', '/api/v1/follow/unfollow_wallet', '/api/v1/follow/follow_wallet_list',
        '/api/v1/follow/follow_alert', '/gmgn-go-follow/api/v1/following_list', '/vas/api/v1/follow/follow_wallet_trade_list'
    ];
    for (const url of urls) {
        const xhr = new context.XMLHttpRequest();
        xhr.open('GET', url);
        xhr.send(null);
        assert.equal(!!xhr.listeners.load, isRemarkApiUrl(url), url);
    }
});

test('wallet frames keep the GMGN maker nickname (nm)', () => {
    const { ws, events } = loadInject();
    ws.emit(JSON.stringify({
        channel: 'following_wallet_activity',
        data: [{ s: 'buy', n: 'sol', m: 'Maker1', bs: 'TOKEN', h: '0xabc', cnt: 'processed', cu: '12', nm: 'OTTA' }]
    }));
    const wallet = events.filter((event) => event.type === 'GMGN_WALLET_MSG');
    assert.equal(wallet[0].detail.item.nm, 'OTTA');
});

function tweetFrame(item) {
    return JSON.stringify({ channel: 'twitter_user_monitor_basic', data: [item] });
}

test('enriched second frame of the same tweet is dropped inside the tab', () => {
    const { ws, events } = loadInject();
    const light = {
        i: '1c6a1651-c330-4b82-9814-ba4c1311cb07', tw: 'reply', ti: '2132698847952740407',
        u: { s: 'TC8880', n: 'TC' }
    };
    ws.emit(tweetFrame(light));
    ws.emit(tweetFrame({ ...light, cp: 1, si: '1', su: { s: 'x' }, sc: { t: 'quoted' } }));
    ws.emit(tweetFrame({ ...light, i: '7ccf7227-b27c-47a0-af99-f3b18da4c416' }));

    const tweets = events.filter((event) => event.type === 'TWITTER_WS_MSG_RECEIVED');
    assert.equal(tweets.length, 2);
    assert.equal(tweets[0].detail.triggers[0].id, 'tc8880');
    assert.notEqual(tweets[0].detail.eventId, tweets[1].detail.eventId);
});

test('channel prefix fast path ignores large unrelated frames that mention monitored channels', () => {
    const { ws, events } = loadInject();
    // 热搜帧体积 ~100KB，正文里出现监控频道名也不应被当作推特/钱包帧
    const hot = JSON.stringify({
        channel: 'gmgn_go_hot_searches_update',
        data: [{ text: 'twitter_user_monitor_basic following_wallet_activity "s":"buy"'.repeat(2000) }]
    });
    ws.emit(hot);
    ws.emit(JSON.stringify({ channel: 'twitter_monitor_basic', data: [{ i: 'a', tw: 'tweet', u: { s: 'pub' } }] }));
    assert.equal(events.filter((e) => e.type === 'TWITTER_WS_MSG_RECEIVED' || e.type === 'GMGN_WALLET_MSG').length, 0);
});

test('wallet frames and non-prefixed frames still dispatch', () => {
    const { ws, events } = loadInject();
    ws.emit(JSON.stringify({
        channel: 'following_wallet_activity',
        data: [{ s: 'buy', n: 'sol', m: 'Maker1', bs: 'TOKEN', h: '0xabc', cnt: 'processed', cu: '12' }]
    }));
    // 非标准前缀（数字前缀帧）回退到全文匹配
    ws.emit(`42${tweetFrame({ i: 'legacy-1', tw: 'tweet', u: { s: 'legacy' } })}`);

    const wallet = events.filter((event) => event.type === 'GMGN_WALLET_MSG');
    const tweets = events.filter((event) => event.type === 'TWITTER_WS_MSG_RECEIVED');
    assert.equal(wallet.length, 1);
    assert.equal(wallet[0].detail.item.bs, 'TOKEN');
    assert.equal(tweets.length, 1);
    assert.equal(tweets[0].detail.triggers[0].id, 'legacy');
});

test('non-playing tabs still dispatch filtered events (coordinator dedups across tabs)', () => {
    const { ws, events, context } = loadInject();
    context.dispatchEvent(new context.CustomEvent('GMGN_FILTER_SYNC', {
        detail: { ready: true, roleKnown: true, isProcessor: false }
    }));
    ws.emit(JSON.stringify({
        channel: 'following_wallet_activity',
        data: [{ s: 'buy', n: 'sol', m: 'Maker1', bs: 'TOKEN', h: '0xf1', cnt: 'processed', cu: '12' }]
    }));
    ws.emit(tweetFrame({ i: 'follower-1', tw: 'tweet', u: { s: 'someone' } }));
    assert.equal(events.filter((e) => e.type === 'GMGN_WALLET_MSG').length, 1);
    assert.equal(events.filter((e) => e.type === 'TWITTER_WS_MSG_RECEIVED').length, 1);
});

function createSharedWorkerClass(created) {
    return class FakeSharedWorker {
        constructor(url, options) {
            this.url = String(url);
            this.options = options;
            this.port = new EventTarget();
            created.push(this);
        }
    };
}

function postToPort(worker, data) {
    const event = new Event('message');
    event.data = data;
    worker.port.dispatchEvent(event);
}

test('SharedWorker ports of GMGN workers are tapped read-only; other workers are untouched', () => {
    const created = [];
    const { events, context } = loadInject({ SharedWorker: createSharedWorkerClass(created), EventTarget, Event });
    const domain = new context.SharedWorker('/static/next_v1/_next/static/domain-workers/main-service.abc.js', { name: 'main-service' });
    const plugin = new context.SharedWorker('https://gmgn.ai/static/next_v1/_next/static/workers/gmgn.401bc435.js', { name: 'x' });
    const foreign = new context.SharedWorker('https://example.com/workers/other.js');
    assert.equal(created.length, 3);
    assert.equal(domain.options.name, 'main-service');

    postToPort(domain, { k: 'app', m: { type: 'ws.data', channel: 'chain_stat', payload: [{ c: 'sol' }] } });
    postToPort(domain, { k: 'app', m: { type: 'ws.data', channel: 'twitter_user_monitor_basic', payload: [{ i: 'sw-1', tw: 'tweet', u: { s: 'WorkerUser' } }] } });
    postToPort(plugin, { type: 'message', pluginName: 'x', res: { channel: 'following_wallet_activity', data: [{ s: 'sell', n: 'bsc', m: '0xm', bs: 'B', h: '0xsw', cnt: 'confirm' }] } });
    postToPort(foreign, { k: 'app', m: { type: 'ws.data', channel: 'twitter_user_monitor_basic', payload: [{ i: 'sw-2', tw: 'tweet', u: { s: 'nope' } }] } });

    const tweets = events.filter((e) => e.type === 'TWITTER_WS_MSG_RECEIVED');
    const wallets = events.filter((e) => e.type === 'GMGN_WALLET_MSG');
    assert.equal(tweets.length, 1);
    assert.equal(tweets[0].detail.triggers[0].id, 'workeruser');
    assert.equal(wallets.length, 1);
    assert.equal(wallets[0].detail.item.h, '0xsw');
});

test('same tweet arriving via WebSocket and SharedWorker is dispatched once', () => {
    const created = [];
    const { ws, events, context } = loadInject({ SharedWorker: createSharedWorkerClass(created), EventTarget, Event });
    const worker = new context.SharedWorker('https://gmgn.ai/static/next_v1/_next/static/domain-workers/main-service.abc.js');
    const item = { i: 'both-1', tw: 'tweet', u: { s: 'dual' } };
    ws.emit(tweetFrame(item));
    postToPort(worker, { k: 'app', m: { type: 'ws.data', channel: 'twitter_user_monitor_basic', payload: [item] } });
    assert.equal(events.filter((e) => e.type === 'TWITTER_WS_MSG_RECEIVED').length, 1);
});

test('user-service decoded wallet items are mapped back to short fields', () => {
    const created = [];
    const { events, context } = loadInject({ SharedWorker: createSharedWorkerClass(created), EventTarget, Event });
    const worker = new context.SharedWorker('https://gmgn.ai/static/next_v1/_next/static/domain-workers/user-service.937505b5535c31ea.js', { name: 'user-service' });
    postToPort(worker, { k: 'app', m: { type: 'ws.data', channel: 'following_wallet_activity', payload: [
        {
            chain: 'bsc', commitment: 'confirm', side: 'sell', maker: '0xMaker', nick_name: 'Afeng',
            timestamp: 1798612420, transaction_hash: '0xhash', token_address: '0xtok', base_address: '0xtok',
            base_symbol: 'MOON', base_total_supply: 1000000000, token_create_time: 1798612376,
            cost_usd: '253.2', amount_usd: '253.2', price_usd: '0.000018', is_open_or_close: 1,
            id: 'MTQy', si: '1423', avatar: 'https://x/y.jpg'
        },
        { chain: 'bsc', commitment: 'processed', side: 'transferIn', maker: '0xMaker', transaction_hash: '0xt2' }
    ] } });
    const wallets = events.filter((e) => e.type === 'GMGN_WALLET_MSG');
    assert.equal(wallets.length, 1);
    assert.deepEqual({ ...wallets[0].detail.item }, {
        s: 'sell', n: 'bsc', cnt: 'confirm', m: '0xMaker', h: '0xhash', bs: 'MOON', ba: '0xtok', a: '0xtok',
        cu: '253.2', au: '253.2', pu: '0.000018', bts: 1000000000, bct: 1798612376, ts: 1798612420, ooc: 1,
        id: 'MTQy', si: '1423', nm: 'Afeng'
    });
});

test('x-monitor panel deltas: live "mine" items play, snapshots / stale / featured-only items do not', () => {
    const created = [];
    const { events, context } = loadInject({ SharedWorker: createSharedWorkerClass(created), EventTarget, Event });
    const worker = new context.SharedWorker('https://gmgn.ai/static/next_v1/_next/static/domain-workers/x-monitor-service.91295e69a06479f6.js', { name: 'x-monitor-service' });
    const now = Date.now();
    const event = (id, tags, ts, handle = 'AncoBinance') => ({
        key: id,
        event: {
            id, tw_type: 'reply', tw_timestamp: String(ts), tweet_id: `t-${id}`,
            user: { screen_name: handle, name: 'Anco' }, user_tags: tags
        }
    });
    const delta = (full, upserts) => ({ k: 'app', m: { type: 'xm.panelDelta', delta: { panelId: 'p', seq: 2, full, upserts } } });
    postToPort(worker, delta(true, [event('snap', ['user'], now)]));
    postToPort(worker, delta(false, [
        event('live', ['kol', 'user'], now - 1000),
        event('stale', ['user'], now - 10 * 60 * 1000),
        event('featured', ['featured'], now)
    ]));
    postToPort(worker, delta(false, [event('live', ['kol', 'user'], now - 1000)]));

    const tweets = events.filter((e) => e.type === 'TWITTER_WS_MSG_RECEIVED');
    assert.equal(tweets.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(tweets[0].detail.triggers)), [{ id: 'ancobinance', tw: 'reply', name: 'Anco' }]);
});
