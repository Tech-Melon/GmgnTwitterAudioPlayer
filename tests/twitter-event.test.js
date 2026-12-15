const test = require('node:test');
const assert = require('node:assert/strict');

const {
    stableStringify,
    buildEventId,
    buildSemanticKey,
    normalizeHandle
} = require('../lib/twitter-event.js');

test('twitter event id ignores outer WSS envelope and object key order', () => {
    const firstData = [{ id: '190001', tw: 'tweet', u: { s: 'binancezh', n: 'Binance' } }];
    const secondData = [{ u: { n: 'Binance', s: 'binancezh' }, tw: 'tweet', id: '190001' }];

    assert.equal(stableStringify(firstData), stableStringify(secondData));
    assert.equal(buildEventId(firstData), buildEventId(secondData));
});

test('different tweet ids from the same account remain distinct', () => {
    const first = [{ id: '190001', tw: 'tweet', u: { s: 'binancezh' } }];
    const second = [{ id: '190002', tw: 'tweet', u: { s: 'binancezh' } }];

    assert.notEqual(buildEventId(first), buildEventId(second));
    assert.equal(
        buildSemanticKey([{ id: 'binancezh', tw: 'tweet' }]),
        buildSemanticKey([{ id: 'binancezh', tw: 'tweet' }])
    );
});

test('normalizeHandle strips @ and lowercases', () => {
    assert.equal(normalizeHandle('@BinanceZH'), 'binancezh');
});

test('semantic key treats @Handle and handle as the same account', () => {
    assert.equal(
        buildSemanticKey([{ id: '@BinanceZH', tw: 'tweet' }]),
        buildSemanticKey([{ id: 'binancezh', tw: 'tweet' }])
    );
});

test('GMGN light and enriched frames of the same tweet share one event id (field i)', () => {
    // 实测 twitter_user_monitor_basic：同一推文先推精简帧，2-700ms 后再推带 si/su/sc 的补全帧
    const light = [{
        i: '1c6a1651-c330-4b82-9814-ba4c1311cb07', pf: 0, tw: 'reply', ti: '2132698847952740407',
        ts: '1797309791225', u: { uid: '1', s: 'TC8880', n: 'TC', f: 100 }, ut: ['kol'], c: { t: 'gm' }
    }];
    const enriched = [{
        ...light[0], cp: 1, si: '2132690000000000000', su: { s: 'other' }, sc: { t: 'quoted' },
        u: { uid: '1', s: 'TC8880', n: 'TC', f: 101 }
    }];
    const another = [{ ...light[0], i: '7ccf7227-b27c-47a0-af99-f3b18da4c416', ti: '2132698847952740999' }];
    assert.equal(buildEventId(light), buildEventId(enriched));
    assert.notEqual(buildEventId(light), buildEventId(another));
});
