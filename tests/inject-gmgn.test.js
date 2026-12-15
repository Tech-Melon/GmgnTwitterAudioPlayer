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

    send() {}

    emit(data) {
        (this.listeners.message || []).forEach((listener) => listener({ data }));
    }
}

function loadInject() {
    const events = [];
    const context = {
        WebSocket: FakeWebSocket,
        CustomEvent: class {
            constructor(type, init) {
                this.type = type;
                this.detail = init && init.detail;
            }
        },
        URL,
        console: { log() {}, warn() {}, error() {} },
        addEventListener() {},
        dispatchEvent(event) {
            events.push(event);
            return true;
        }
    };
    context.window = context;
    vm.createContext(context);
    for (const file of ['lib/twitter-event.js', 'inject.js']) {
        vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
    }
    const ws = new context.WebSocket('wss://ws.gmgn.ai/rrs_ws?device_id=x');
    return { ws, events };
}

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
