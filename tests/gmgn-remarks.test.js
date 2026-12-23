const test = require('node:test');
const assert = require('node:assert/strict');
const {
    isRemarkApiUrl,
    interpretRemarkTraffic,
    applyRemarkUpdate,
    createEmptyCache,
    normalizeCache,
    resolveWalletName,
    readPageTwitterRemarkCache
} = require('../lib/gmgn-remarks.js');

const ok = (data) => JSON.stringify({ code: 0, message: 'success', data });

test('url filter only matches GMGN remark endpoints', () => {
    assert.equal(isRemarkApiUrl('/vas/api/v1/twitter/user/remark?device_id=x'), true);
    assert.equal(isRemarkApiUrl('https://gmgn.ai/api/v1/remark_wallets_multi_chain?a=1'), true);
    assert.equal(isRemarkApiUrl('/api/v1/remark_wallet_v2'), true);
    assert.equal(isRemarkApiUrl('/api/v1/delete_all_remark_wallets/sol'), true);
    assert.equal(isRemarkApiUrl('/api/v1/show_remark_tokens/sol'), false);
    assert.equal(isRemarkApiUrl('/gmgn-go-follow/api/v1/remark/list'), false);
    assert.equal(isRemarkApiUrl('/api/v1/follow/follow_wallet_list'), false);
});

test('twitter remark list replaces the table; operate merges and deletes', () => {
    const cache = createEmptyCache();
    cache.twitter.stale = '旧备注';
    const list = interpretRemarkTraffic({
        url: '/vas/api/v1/twitter/user/remark?x=1',
        response: ok({ remarks: [
            { handle: 'aa_AFeng', platform: 0, remark: '阿峰' },
            { handle: 'other_platform', platform: 1, remark: '忽略' }
        ] })
    });
    assert.equal(applyRemarkUpdate(cache, list), true);
    assert.deepEqual(cache.twitter, { aa_afeng: '阿峰' });
    assert.equal(applyRemarkUpdate(cache, list), false, 'same list is not a change');

    const add = interpretRemarkTraffic({
        url: '/vas/api/v1/twitter/user/remark/operate',
        requestBody: JSON.stringify({ op: 'add', platform: 0, handle: 'ElonMusk', remark: '马斯克', color: '#F8B951' }),
        response: ok({})
    });
    assert.equal(applyRemarkUpdate(cache, add), true);
    assert.equal(cache.twitter.elonmusk, '马斯克');

    const del = interpretRemarkTraffic({
        url: '/vas/api/v1/twitter/user/remark/operate',
        requestBody: JSON.stringify({ op: 'delete', platform: 0, handle: 'elonmusk' }),
        response: ok({})
    });
    assert.equal(applyRemarkUpdate(cache, del), true);
    assert.equal('elonmusk' in cache.twitter, false);
});

test('operate without remark (non-delete) leaves the table alone; long names are capped', () => {
    const colorOnly = interpretRemarkTraffic({
        url: '/vas/api/v1/twitter/user/remark/operate',
        requestBody: JSON.stringify({ op: 'update', platform: 0, handle: 'aa_afeng', color: '#000' }),
        response: ok({})
    });
    assert.equal(colorOnly, null);

    const longName = 'x'.repeat(500);
    const update = interpretRemarkTraffic({
        url: '/vas/api/v1/twitter/user/remark/operate',
        requestBody: JSON.stringify({ op: 'add', platform: 0, handle: 'long', remark: longName }),
        response: ok({})
    });
    assert.equal(update.entries.long.length, 64);
});

test('failed responses are ignored', () => {
    const update = interpretRemarkTraffic({
        url: '/vas/api/v1/twitter/user/remark/operate',
        requestBody: JSON.stringify({ op: 'add', platform: 0, handle: 'x', remark: 'y' }),
        response: JSON.stringify({ code: 40001, message: 'fail' })
    });
    assert.equal(update, null);
});

test('wallet list replaces only the requested chains', () => {
    const cache = createEmptyCache();
    cache.wallet['0xbsc'] = { n: 'BSC 钱包', c: 'bsc' };
    cache.wallet.oldsol = { n: '已删除', c: 'sol' };
    const update = interpretRemarkTraffic({
        url: '/api/v1/remark_wallets_multi_chain?x=1',
        requestBody: JSON.stringify({ chain: ['sol'], page_size: 2000 }),
        response: ok({
            remark_wallets: [{ chain: 'sol', remark_address: '2QygD8bDsfK1', remark_name: '阴谋哥高手' }],
            next_cursor: '',
            has_more: false
        })
    });
    assert.equal(update.mode, 'replace');
    assert.equal(applyRemarkUpdate(cache, update), true);
    assert.deepEqual(cache.wallet, {
        '0xbsc': { n: 'BSC 钱包', c: 'bsc' },
        '2qygd8bdsfk1': { n: '阴谋哥高手', c: 'sol' }
    });
});

test('paged wallet list only merges', () => {
    const update = interpretRemarkTraffic({
        url: '/api/v1/remark_wallets_multi_chain',
        requestBody: JSON.stringify({ chain: ['sol'], page_size: 2000 }),
        response: ok({ remark_wallets: [], next_cursor: 'abc', has_more: true })
    });
    assert.equal(update.mode, 'merge');
});

test('wallet edit, emoji edit and clear-all', () => {
    const cache = createEmptyCache();
    const edit = interpretRemarkTraffic({
        url: '/api/v1/remark_wallet_v2',
        requestBody: JSON.stringify({ chain: 'sol', remark_addresses: [['AddrA', '新备注', '#fff']], operation_type: 'name' }),
        response: ok({ remark_wallets: [] })
    });
    assert.equal(applyRemarkUpdate(cache, edit), true);
    assert.deepEqual(cache.wallet.addra, { n: '新备注', c: 'sol' });

    const emoji = interpretRemarkTraffic({
        url: '/api/v1/remark_wallet_v2',
        requestBody: JSON.stringify({ chain: 'sol', remark_addresses: [['AddrA', '😀']], operation_type: 'emoji' }),
        response: ok({})
    });
    assert.equal(emoji, null);

    const remove = interpretRemarkTraffic({
        url: '/api/v1/remark_wallet_v2',
        requestBody: JSON.stringify({ chain: 'sol', remark_addresses: [['AddrA', '', '']], operation_type: 'name' }),
        response: ok({})
    });
    assert.equal(applyRemarkUpdate(cache, remove), true);
    assert.equal('addra' in cache.wallet, false);

    cache.wallet.s1 = { n: 'a', c: 'sol' };
    cache.wallet.b1 = { n: 'b', c: 'bsc' };
    const clear = interpretRemarkTraffic({ url: '/api/v1/delete_all_remark_wallets/sol', response: ok({}) });
    assert.equal(applyRemarkUpdate(cache, clear), true);
    assert.deepEqual(Object.keys(cache.wallet), ['b1']);
});

test('wallet speaker name: remark > real-name nickname > address prefix', () => {
    assert.equal(resolveWalletName({ remark: '阴谋哥高手', nickname: 'McMoney', address: '2Qyg' }), '阴谋哥高手');
    assert.equal(resolveWalletName({ remark: '', nickname: 'OTTA 💰', address: 'As7H' }), 'OTTA 💰');
    assert.equal(resolveWalletName({ nickname: '_', address: '86AE1EdD' }), '86AE');
    assert.equal(resolveWalletName({ address: '0xAbCdEf12' }), 'AbCd');
});

test('page localStorage cold start reads the owner-scoped GMGN cache', () => {
    const store = {
        'x-user-remark-cache-owner': JSON.stringify('uid-1'),
        'x-user-remark-cache:uid-1': JSON.stringify({
            '1303033822339104770@0': { handle: 'aa_afeng', platform: 0, remark: '阿峰' }
        })
    };
    const update = readPageTwitterRemarkCache({ getItem: (k) => (k in store ? store[k] : null) });
    assert.deepEqual(update, { kind: 'twitter', mode: 'merge', entries: { aa_afeng: '阿峰' } });
    assert.equal(readPageTwitterRemarkCache({ getItem: () => null }), null);
});

test('wallet groups: list replaces per chain, follow page builds membership, filter helpers', () => {
    const { isWalletInGroups, listWalletsInGroups } = require('../lib/gmgn-remarks.js');
    const cache = createEmptyCache();
    cache.groups.bscgroup = { n: 'BSC 组', c: 'bsc', k: 1 };
    cache.groups.oldsol = { n: '已删除', c: 'sol', k: 0 };

    const groups = interpretRemarkTraffic({
        url: '/api/v1/follow/business_group_multi_chain/list?x=1',
        requestBody: JSON.stringify({ chain: ['sol'], business_type: 'wallet' }),
        response: ok({ business_type: 'wallet', list: [
            { group_id: 'g-alpha', group_name: 'alpha群大神', chain: 'sol', wallet_nums: 12 },
            { group_id: 'g-default', group_name: 'default', chain: 'sol', wallet_nums: 262 }
        ] })
    });
    assert.equal(applyRemarkUpdate(cache, groups), true);
    assert.deepEqual(Object.keys(cache.groups).sort(), ['bscgroup', 'g-alpha', 'g-default']);
    assert.deepEqual(cache.groups['g-alpha'], { n: 'alpha群大神', c: 'sol', k: 12 });

    const tokenGroups = interpretRemarkTraffic({
        url: '/api/v1/follow/business_group_multi_chain/list',
        requestBody: JSON.stringify({ chain: ['sol'], business_type: 'token' }),
        response: ok({ business_type: 'token', list: [] })
    });
    assert.equal(tokenGroups, null, 'token groups ignored');

    const page = interpretRemarkTraffic({
        url: '/api/v1/follow/follow_wallet_page_multi_chain',
        requestBody: JSON.stringify({ chain: ['sol'], page_size: 2000 }),
        response: ok({ list: [
            { following_address: 'AddrA', chain: 'sol', group_ids: ['g-alpha'] },
            { following_address: 'AddrB', chain: 'sol', group_ids: ['g-default'] }
        ], next_cursor: '', has_more: false })
    });
    assert.equal(page.mode, 'replace');
    assert.equal(applyRemarkUpdate(cache, page), true);
    assert.equal(isWalletInGroups(cache, 'ADDRA', ['g-alpha']), true);
    assert.equal(isWalletInGroups(cache, 'addrb', ['g-alpha']), false);
    assert.equal(isWalletInGroups(cache, 'unknown', ['g-alpha']), false);
    assert.equal(isWalletInGroups(cache, 'unknown', []), true, 'no selection = no filter');
    assert.deepEqual(listWalletsInGroups(cache, ['g-alpha']), ['addra']);

    // 移入分组：follow_wallet 请求体 group_ids 为完整分组
    const move = interpretRemarkTraffic({
        url: '/api/v1/follow/follow_wallet',
        requestBody: JSON.stringify({ chain: 'sol', wallet_addresses: ['AddrB'], group_ids: ['g-alpha', 'g-default'] }),
        response: ok({})
    });
    assert.equal(applyRemarkUpdate(cache, move), true);
    assert.equal(isWalletInGroups(cache, 'addrb', ['g-alpha']), true);

    // 移出单个分组 / 取关
    const leave = interpretRemarkTraffic({
        url: '/api/v1/follow/unfollow_wallet',
        requestBody: JSON.stringify({ chain: 'sol', wallet_addresses: ['AddrB'], group_id: 'g-alpha' }),
        response: ok({})
    });
    assert.equal(applyRemarkUpdate(cache, leave), true);
    assert.deepEqual(cache.walletGroups.addrb.g, ['g-default']);
    const unfollow = interpretRemarkTraffic({
        url: '/api/v1/follow/unfollow_wallet',
        requestBody: JSON.stringify({ chain: 'sol', wallet_addresses: ['AddrA'] }),
        response: ok({})
    });
    assert.equal(applyRemarkUpdate(cache, unfollow), true);
    assert.equal('addra' in cache.walletGroups, false);

    const restored = normalizeCache(JSON.parse(JSON.stringify(cache)));
    assert.deepEqual(restored.walletGroups, cache.walletGroups);
    assert.deepEqual(restored.groups, cache.groups);
});

test('normalizeCache drops malformed storage data', () => {
    const cache = normalizeCache({ twitter: { '@Foo': ' 备注 ', bad: '' }, wallet: { A: { n: 'x', c: 'SOL' }, B: null } });
    assert.deepEqual(cache, { twitter: { foo: '备注' }, wallet: { a: { n: 'x', c: 'sol' } }, groups: {}, walletGroups: {} });
    assert.deepEqual(normalizeCache(null), { twitter: {}, wallet: {}, groups: {}, walletGroups: {} });
});
