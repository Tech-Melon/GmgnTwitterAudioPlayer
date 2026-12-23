/**
 * Debot / OKX「直接用网站的关注钱包、备注和分组」（与 GMGN 的 gmgnWalletRemark 行为一致）
 *
 * 备注：推送自带，不需要维护备注表
 * - Debot wallet-track：user_infos.wallet_alias（备注）、data.wallet_ext.alias / twitter_name（昵称）
 *   user_infos.group_id_list（所属分组）、user_infos.is_sound_enabled（Debot 上该钱包的声音开关）
 * - OKX dex-market-tracker-activity：addressAlias（备注）；推送不带分组
 *
 * 分组：只被动嗅探网站自己发出的请求，插件不额外请求
 * - Debot：GET /api/wallet/group/list → data[{id, group_name}]
 *          GET /api/wallet/track_and_remark/count → data.group_track_wallet_count {id: 数量}
 * - OKX：  GET /priapi/v1/dx/market/v2/address/collect/group/query → data[{id, groupName, collectNum}]
 *          GET /priapi/v1/dx/market/v2/address/search?groupId=X → data.addresses[{collectAddress}]（该分组成员）
 *
 * 缓存结构（chrome.storage.local siteWalletCache）：
 *   { debot: { groups: { [id]: { n, k } } }, okx: { groups: { [id]: { n, k } }, members: { [id]: [addressLower] } } }
 */
(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    root.GmgnSiteWallet = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
    'use strict';

    const STORAGE_KEY = 'siteWalletCache';
    const MAX_NAME_LENGTH = 64;
    const PATH_DEBOT_GROUPS = '/api/wallet/group/list';
    const PATH_DEBOT_COUNT = '/api/wallet/track_and_remark/count';
    const PATH_OKX_GROUPS = '/priapi/v1/dx/market/v2/address/collect/group/query';
    const PATH_OKX_SEARCH = '/priapi/v1/dx/market/v2/address/search';

    /** inject 层只对这些路径挂监听（OKX 搜索必须带 groupId 才是分组成员） */
    function isSiteWalletApiUrl(platform, url) {
        const text = String(url == null ? '' : url);
        if (platform === 'debot') {
            if (text.indexOf('/wallet/') === -1) return false;
            const path = readUrl(text).pathname;
            return path === PATH_DEBOT_GROUPS || path === PATH_DEBOT_COUNT;
        }
        if (platform === 'okx') {
            if (text.indexOf('/address/') === -1) return false;
            const parsed = readUrl(text);
            if (parsed.pathname === PATH_OKX_GROUPS) return true;
            return parsed.pathname === PATH_OKX_SEARCH && !!parsed.searchParams.get('groupId');
        }
        return false;
    }

    function readUrl(text) {
        try {
            return new URL(text, 'https://web3.okx.com');
        } catch (error) {
            return { pathname: text.split('?')[0], searchParams: new URLSearchParams('') };
        }
    }

    function cleanText(value) {
        return String(value == null ? '' : value).trim().slice(0, MAX_NAME_LENGTH);
    }

    function normalizeAddress(value) {
        return String(value == null ? '' : value).trim().toLowerCase();
    }

    function toId(value) {
        return value === undefined || value === null || value === '' ? '' : String(value).trim();
    }

    function parseJson(value) {
        if (value && typeof value === 'object') return value;
        if (typeof value !== 'string' || !value) return null;
        try {
            return JSON.parse(value);
        } catch (error) {
            return null;
        }
    }

    function createEmptyCache() {
        return { debot: { groups: {} }, okx: { groups: {}, members: {} } };
    }

    function normalizeGroups(raw) {
        const out = {};
        if (!raw || typeof raw !== 'object') return out;
        for (const [id, entry] of Object.entries(raw)) {
            const name = cleanText(entry && entry.n);
            if (toId(id) && name) out[toId(id)] = { n: name, k: Number(entry.k) || 0 };
        }
        return out;
    }

    function normalizeCache(raw) {
        const cache = createEmptyCache();
        if (!raw || typeof raw !== 'object') return cache;
        cache.debot.groups = normalizeGroups(raw.debot && raw.debot.groups);
        cache.okx.groups = normalizeGroups(raw.okx && raw.okx.groups);
        const members = raw.okx && raw.okx.members;
        if (members && typeof members === 'object') {
            for (const [id, list] of Object.entries(members)) {
                if (!toId(id) || !Array.isArray(list)) continue;
                cache.okx.members[toId(id)] = Array.from(new Set(list.map(normalizeAddress).filter(Boolean)));
            }
        }
        return cache;
    }

    /**
     * 网站请求 → 缓存更新指令；无关 / 失败返回 null
     * @param {{platform: string, url: string, response: string|object}} traffic
     */
    function interpretSiteWalletTraffic(traffic) {
        if (!traffic) return null;
        const body = parseJson(traffic.response);
        if (!body || Number(body.code) !== 0) return null;
        const parsed = readUrl(String(traffic.url || ''));
        const data = body.data;

        if (traffic.platform === 'debot') {
            if (parsed.pathname === PATH_DEBOT_GROUPS && Array.isArray(data)) {
                const entries = {};
                data.forEach((row) => {
                    const id = toId(row && row.id);
                    if (!id) return;
                    entries[id] = { n: cleanText(row.group_name) || (row.type === 2 ? '默认分组' : id), k: null };
                });
                return { platform: 'debot', kind: 'groups', entries };
            }
            if (parsed.pathname === PATH_DEBOT_COUNT && data && data.group_track_wallet_count) {
                return { platform: 'debot', kind: 'counts', counts: data.group_track_wallet_count };
            }
            return null;
        }

        if (traffic.platform === 'okx') {
            if (parsed.pathname === PATH_OKX_GROUPS && Array.isArray(data)) {
                const entries = {};
                data.forEach((row) => {
                    const id = toId(row && row.id);
                    if (!id) return;
                    entries[id] = { n: cleanText(row.groupName) || id, k: Number(row.collectNum) || 0 };
                });
                return { platform: 'okx', kind: 'groups', entries };
            }
            if (parsed.pathname === PATH_OKX_SEARCH && data && Array.isArray(data.addresses)) {
                const groupId = toId(parsed.searchParams.get('groupId'));
                if (!groupId) return null;
                const addresses = data.addresses.map((row) => normalizeAddress(row && row.collectAddress)).filter(Boolean);
                const pageNum = Number(parsed.searchParams.get('pageNum')) || 1;
                const complete = pageNum === 1 && data.hasNext !== true;
                return { platform: 'okx', kind: 'members', groupId, addresses, mode: complete ? 'replace' : 'merge' };
            }
        }
        return null;
    }

    function sameJson(left, right) {
        return JSON.stringify(left) === JSON.stringify(right);
    }

    /** 原地应用更新；返回内容是否变化（未变化不写 storage） */
    function applySiteWalletUpdate(cache, update) {
        if (!cache || !update) return false;
        const bucket = cache[update.platform];
        if (!bucket) return false;
        if (update.kind === 'groups') {
            const next = {};
            for (const [id, entry] of Object.entries(update.entries || {})) {
                const prev = bucket.groups[id];
                next[id] = { n: entry.n, k: entry.k === null ? ((prev && prev.k) || 0) : entry.k };
            }
            if (sameJson(bucket.groups, next)) return false;
            bucket.groups = next;
            return true;
        }
        if (update.kind === 'counts') {
            let changed = false;
            for (const [id, count] of Object.entries(update.counts || {})) {
                const group = bucket.groups[toId(id)];
                if (group && group.k !== Number(count)) {
                    group.k = Number(count) || 0;
                    changed = true;
                }
            }
            return changed;
        }
        if (update.kind === 'members' && bucket.members) {
            const prev = bucket.members[update.groupId] || [];
            const next = update.mode === 'replace'
                ? Array.from(new Set(update.addresses))
                : Array.from(new Set(prev.concat(update.addresses)));
            if (sameJson(prev, next) && bucket.members[update.groupId]) return false;
            bucket.members[update.groupId] = next;
            return true;
        }
        return false;
    }

    function selectedIdList(selected) {
        return Array.isArray(selected) ? selected.map(toId).filter(Boolean) : [];
    }

    /**
     * 分组过滤：未选分组 = 不过滤
     * - Debot：推送自带 group_id_list（item.gl）
     * - OKX：用嗅探到的分组成员；所选分组都还没同步成员时不过滤（避免整片静音）
     */
    function isWalletInSelectedGroups(platform, item, cache, selected) {
        const ids = selectedIdList(selected);
        if (!ids.length) return true;
        if (platform === 'debot') {
            const groups = Array.isArray(item && item.gl) ? item.gl.map(toId) : [];
            return groups.some((id) => ids.includes(id));
        }
        if (platform === 'okx') {
            const members = cache && cache.okx && cache.okx.members ? cache.okx.members : {};
            const synced = ids.filter((id) => Array.isArray(members[id]));
            if (!synced.length) return true;
            const address = normalizeAddress(item && item.m);
            return synced.some((id) => members[id].includes(address));
        }
        return true;
    }

    /** OKX inject 层白名单：所选且已同步分组的成员；无法确定时返回空数组（= 不过滤） */
    function listOkxGroupWallets(cache, selected) {
        const ids = selectedIdList(selected);
        const members = cache && cache.okx && cache.okx.members ? cache.okx.members : {};
        const synced = ids.filter((id) => Array.isArray(members[id]));
        if (!synced.length) return [];
        return Array.from(new Set([].concat(...synced.map((id) => members[id]))));
    }

    return {
        STORAGE_KEY,
        isSiteWalletApiUrl,
        createEmptyCache,
        normalizeCache,
        interpretSiteWalletTraffic,
        applySiteWalletUpdate,
        isWalletInSelectedGroups,
        listOkxGroupWallets
    };
});
