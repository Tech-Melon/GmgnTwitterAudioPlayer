const test = require('node:test');
const assert = require('node:assert/strict');
const site = require('../lib/site-wallet.js');
const debot = require('../lib/debot-wallet.js');

const ok = (data) => JSON.stringify({ code: 0, data });
const ADDR = '0x416034792642c11f4402235b4bcdab2056b1a4b9';

test('debot wallet-track keeps alias, groups, sound and follow flags (real push shape)', () => {
    debot.resetState();
    const [item] = debot.normalizeMessage({
        type: 'socket-event',
        kind: 'main',
        event: 'wallet-track',
        args: [{
            data: {
                unix_time: 1798017819, chain: 'bsc', wallet: ADDR,
                token: '0x265f9e7c4f66611a6f1b3f147f685c98a1c27777', token_symbol: '又是币安',
                op: 'buy', volume: '0.441995452', mc: '8013.716147', token_create_time: 1797948563,
                wallet_ext: null, position_action: '',
                tx_hash: '0xf5b7e12f40504c92e19fe37bfaf511b5ed48c859bd4e46eddf86decc8c3925d9'
            },
            user_infos: {
                follows_wallet: true, follows_platform: false, group_id: 87834, group_id_list: [87834],
                wallet_alias: '技术瓜测试', is_sound_enabled: 1
            }
        }]
    });
    assert.equal(item.rk, '技术瓜测试');
    assert.deepEqual(item.gl, ['87834']);
    assert.equal(item.sd, 1);
    assert.equal(item.fw, 1);
    assert.equal(item.nm, undefined);
});

test('debot wallet_ext alias is kept as nickname', () => {
    debot.resetState();
    const [item] = debot.normalizeMessage({
        type: 'socket-event', kind: 'main', event: 'wallet-track',
        args: [{
            data: {
                chain: 'bsc', wallet: ADDR, token: '0xabc', token_symbol: 'T', op: 'buy',
                tx_hash: '0x1', wallet_ext: { alias: 'KOL 小王', twitter_name: 'xw' }
            },
            user_infos: { follows_wallet: true, is_sound_enabled: 0 }
        }]
    });
    assert.equal(item.nm, 'KOL 小王');
    assert.equal(item.sd, 0);
});

test('url whitelist per platform', () => {
    assert.equal(site.isSiteWalletApiUrl('debot', 'https://debot.ai/api/wallet/group/list?request_id=x'), true);
    assert.equal(site.isSiteWalletApiUrl('debot', '/api/wallet/track_and_remark/count'), true);
    assert.equal(site.isSiteWalletApiUrl('debot', '/api/wallet/remark/list'), false);
    assert.equal(site.isSiteWalletApiUrl('okx', 'https://web3.okx.com/priapi/v1/dx/market/v2/address/collect/group/query?walletAddress=0x1'), true);
    assert.equal(site.isSiteWalletApiUrl('okx', '/priapi/v1/dx/market/v2/address/search?groupId=1422081&pageNum=1'), true);
    assert.equal(site.isSiteWalletApiUrl('okx', '/priapi/v1/dx/market/v2/address/search?pageNum=1'), false);
    assert.equal(site.isSiteWalletApiUrl('okx', '/priapi/v1/dx/market/v2/address/emoji/query'), false);
});

test('debot groups + counts; group filter uses push group_id_list', () => {
    const cache = site.createEmptyCache();
    const groups = site.interpretSiteWalletTraffic({
        platform: 'debot',
        url: '/api/wallet/group/list?request_id=x',
        response: ok([{ id: 87834, group_name: '默认分组', type: 2 }, { id: 9, group_name: '聪明钱', type: 1 }])
    });
    assert.equal(site.applySiteWalletUpdate(cache, groups), true);
    const counts = site.interpretSiteWalletTraffic({
        platform: 'debot',
        url: '/api/wallet/track_and_remark/count',
        response: ok({ group_track_wallet_count: { 87834: 1 } })
    });
    assert.equal(site.applySiteWalletUpdate(cache, counts), true);
    assert.deepEqual(cache.debot.groups, { 87834: { n: '默认分组', k: 1 }, 9: { n: '聪明钱', k: 0 } });
    assert.equal(site.applySiteWalletUpdate(cache, groups), false, 're-sync keeps counts, no change');

    assert.equal(site.isWalletInSelectedGroups('debot', { gl: ['87834'] }, cache, []), true);
    assert.equal(site.isWalletInSelectedGroups('debot', { gl: ['87834'] }, cache, ['9']), false);
    assert.equal(site.isWalletInSelectedGroups('debot', { gl: ['87834'] }, cache, ['87834']), true);
    assert.equal(site.isWalletInSelectedGroups('debot', {}, cache, ['87834']), false);
});

test('okx groups + members; unsynced groups do not filter', () => {
    const cache = site.createEmptyCache();
    site.applySiteWalletUpdate(cache, site.interpretSiteWalletTraffic({
        platform: 'okx',
        url: 'https://web3.okx.com/priapi/v1/dx/market/v2/address/collect/group/query?walletAddress=0x7d',
        response: ok([{ collectNum: 1, groupName: '默认', id: 1422081 }, { collectNum: 0, groupName: '狙击', id: 7 }])
    }));
    assert.deepEqual(cache.okx.groups, { 1422081: { n: '默认', k: 1 }, 7: { n: '狙击', k: 0 } });

    assert.equal(site.isWalletInSelectedGroups('okx', { m: '0xother' }, cache, ['1422081']), true, 'not synced yet');
    assert.deepEqual(site.listOkxGroupWallets(cache, ['1422081']), []);

    const members = site.interpretSiteWalletTraffic({
        platform: 'okx',
        url: 'https://web3.okx.com/priapi/v1/dx/market/v2/address/search?isAsc=false&pageNum=1&pageSize=100&groupId=1422081',
        response: ok({ addresses: [{ collectAddress: '0x416034792642C11F4402235B4BCDAB2056B1A4B9' }], hasNext: false })
    });
    assert.equal(members.mode, 'replace');
    assert.equal(site.applySiteWalletUpdate(cache, members), true);
    assert.equal(site.isWalletInSelectedGroups('okx', { m: ADDR.toUpperCase() }, cache, ['1422081']), true);
    assert.equal(site.isWalletInSelectedGroups('okx', { m: '0xother' }, cache, ['1422081']), false);
    assert.deepEqual(site.listOkxGroupWallets(cache, ['1422081', '7']), [ADDR]);

    const restored = site.normalizeCache(JSON.parse(JSON.stringify(cache)));
    assert.deepEqual(restored, cache);
});

test('failed or unrelated responses are ignored', () => {
    assert.equal(site.interpretSiteWalletTraffic({ platform: 'debot', url: '/api/wallet/group/list', response: '{"code":1}' }), null);
    assert.equal(site.interpretSiteWalletTraffic({ platform: 'okx', url: '/priapi/x', response: ok([]) }), null);
    assert.deepEqual(site.normalizeCache(null), site.createEmptyCache());
});
