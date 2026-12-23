/**
 * GMGN 备注同步（仅 GMGN 平台使用；Debot / OKX 不加载语义）
 *
 * 数据来源全部是 GMGN 页面自己发出的请求（被动嗅探，插件不额外发请求）：
 * - 推特备注全量：GET  /vas/api/v1/twitter/user/remark            → data.remarks[{handle, platform, remark}]
 * - 推特备注增改删：POST /vas/api/v1/twitter/user/remark/operate   ← {op, platform, handle, remark?}
 * - 推特备注导入：POST /vas/api/v1/twitter/user/remark/import    ← {remarks:[{platform, handle, remark}]}
 * - 钱包备注全量：POST /api/v1/remark_wallets_multi_chain         → data.remark_wallets[{chain, remark_address, remark_name}]
 * - 钱包备注增改删：POST /api/v1/remark_wallet_v2 | batch_remark_wallets ← {chain, remark_addresses:[[addr, name, color]], operation_type}
 * - 钱包备注清空：POST /api/v1/delete_all_remark_wallets/{chain}
 * - 钱包分组列表：POST /api/v1/follow/business_group_multi_chain/list ← {chain:[...], business_type:'wallet'}
 *                 → data.list[{group_id, group_name, chain, wallet_nums}]
 * - 关注钱包全量：POST /api/v1/follow/follow_wallet_page_multi_chain ← {chain:[...]} → data.list[{following_address, chain, group_ids}]
 * - 分组成员变更：POST /api/v1/follow/follow_wallet ← {chain, wallet_addresses, group_ids}
 *                 POST /api/v1/follow/unfollow_wallet ← {chain, wallet_addresses, group_id?}
 *
 * 缓存结构（插件自维护，chrome.storage.local + 内存）：
 *   { twitter: { [handleLower]: remark }, wallet: { [addressLower]: { n: remark, c: chain } },
 *     groups: { [groupId]: { n: name, c: chain, k: walletCount } },
 *     walletGroups: { [addressLower]: { c: chain, g: [groupId] } } }
 */
(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    root.GmgnRemarks = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
    'use strict';

    const STORAGE_KEY = 'gmgnRemarkCache';
    const TWITTER_PLATFORM = 0;

    const PATH_TWITTER_LIST = '/vas/api/v1/twitter/user/remark';
    const PATH_TWITTER_OPERATE = '/vas/api/v1/twitter/user/remark/operate';
    const PATH_TWITTER_IMPORT = '/vas/api/v1/twitter/user/remark/import';
    const PATH_WALLET_LIST = '/api/v1/remark_wallets_multi_chain';
    const PATH_WALLET_EDIT = new Set(['/api/v1/remark_wallet_v2', '/api/v1/batch_remark_wallets']);
    const PATH_WALLET_CLEAR_PREFIX = '/api/v1/delete_all_remark_wallets/';
    const PATH_GROUP_LIST = '/api/v1/follow/business_group_multi_chain/list';
    const PATH_FOLLOW_PAGE = '/api/v1/follow/follow_wallet_page_multi_chain';
    const PATH_FOLLOW = '/api/v1/follow/follow_wallet';
    const PATH_UNFOLLOW = '/api/v1/follow/unfollow_wallet';

    function hasOwn(obj, key) {
        return Object.prototype.hasOwnProperty.call(obj, key);
    }

    function normalizeHandle(value) {
        return String(value == null ? '' : value).trim().replace(/^@+/, '').toLowerCase();
    }

    function normalizeAddress(value) {
        return String(value == null ? '' : value).trim().toLowerCase();
    }

    function normalizeChain(value) {
        return String(value == null ? '' : value).trim().toLowerCase();
    }

    // 备注 / 昵称只用于念名：截断超长值，防止异常数据撑大 storage 或 TTS 文本
    const MAX_NAME_LENGTH = 64;

    function cleanText(value) {
        return String(value == null ? '' : value).trim().slice(0, MAX_NAME_LENGTH);
    }

    /** 名字里至少有一个字母/数字/汉字才值得念（"_"、纯符号视为无名） */
    function isSpeakable(value) {
        const text = cleanText(value);
        if (!text) return false;
        try {
            return /[\p{L}\p{N}]/u.test(text);
        } catch (error) {
            return /[A-Za-z0-9\u4e00-\u9fff]/.test(text);
        }
    }

    /** 无备注无昵称时念地址前 4 位（EVM 去掉 0x） */
    function shortAddress(address) {
        const text = cleanText(address).replace(/^0x/i, '');
        return text.slice(0, 4);
    }

    /** 钱包播报名：GMGN 备注 > GMGN 实名昵称（WS nm）> 地址前 4 位 */
    function resolveWalletName({ remark, nickname, address } = {}) {
        if (isSpeakable(remark)) return cleanText(remark);
        if (isSpeakable(nickname)) return cleanText(nickname);
        return shortAddress(address);
    }

    function createEmptyCache() {
        return { twitter: {}, wallet: {}, groups: {}, walletGroups: {} };
    }

    function cleanIdList(value) {
        if (!Array.isArray(value)) return [];
        return Array.from(new Set(value.map((id) => String(id == null ? '' : id).trim()).filter(Boolean)));
    }

    /** storage 读出的值做一次结构校验，坏数据直接丢弃 */
    function normalizeCache(raw) {
        const cache = createEmptyCache();
        if (!raw || typeof raw !== 'object') return cache;
        if (raw.twitter && typeof raw.twitter === 'object') {
            for (const [handle, remark] of Object.entries(raw.twitter)) {
                const key = normalizeHandle(handle);
                const text = cleanText(remark);
                if (key && text) cache.twitter[key] = text;
            }
        }
        if (raw.wallet && typeof raw.wallet === 'object') {
            for (const [address, entry] of Object.entries(raw.wallet)) {
                const key = normalizeAddress(address);
                const name = cleanText(entry && entry.n);
                if (key && name) cache.wallet[key] = { n: name, c: normalizeChain(entry.c) };
            }
        }
        if (raw.groups && typeof raw.groups === 'object') {
            for (const [groupId, entry] of Object.entries(raw.groups)) {
                const name = cleanText(entry && entry.n);
                if (groupId && name) {
                    cache.groups[groupId] = { n: name, c: normalizeChain(entry.c), k: Number(entry.k) || 0 };
                }
            }
        }
        if (raw.walletGroups && typeof raw.walletGroups === 'object') {
            for (const [address, entry] of Object.entries(raw.walletGroups)) {
                const key = normalizeAddress(address);
                const ids = cleanIdList(entry && entry.g);
                if (key && ids.length) cache.walletGroups[key] = { c: normalizeChain(entry.c), g: ids };
            }
        }
        return cache;
    }

    function readPathname(url) {
        const text = String(url == null ? '' : url);
        try {
            return new URL(text, 'https://gmgn.ai').pathname;
        } catch (error) {
            return text.split('?')[0];
        }
    }

    /** 端点白名单；与 inject.js 的 REMARK_API_PATH_RE 保持一致（MAIN 世界不加载本文件） */
    function isRemarkApiUrl(url) {
        const text = String(url == null ? '' : url);
        if (text.indexOf('remark') === -1 && text.indexOf('follow') === -1) return false;
        const path = readPathname(text);
        return path === PATH_TWITTER_LIST
            || path === PATH_TWITTER_OPERATE
            || path === PATH_TWITTER_IMPORT
            || path === PATH_WALLET_LIST
            || PATH_WALLET_EDIT.has(path)
            || path.startsWith(PATH_WALLET_CLEAR_PREFIX)
            || path === PATH_GROUP_LIST
            || path === PATH_FOLLOW_PAGE
            || path === PATH_FOLLOW
            || path === PATH_UNFOLLOW;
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

    function isSuccess(response) {
        return !!response && typeof response === 'object' && Number(response.code) === 0;
    }

    function toChainList(value) {
        const list = Array.isArray(value) ? value : (value ? [value] : []);
        return list.map(normalizeChain).filter(Boolean);
    }

    function interpretTwitterList(response) {
        const remarks = response.data && response.data.remarks;
        if (!Array.isArray(remarks)) return null;
        const entries = {};
        remarks.forEach((row) => {
            if (!row || Number(row.platform) !== TWITTER_PLATFORM) return;
            const handle = normalizeHandle(row.handle);
            const remark = cleanText(row.remark);
            if (handle && remark) entries[handle] = remark;
        });
        return { kind: 'twitter', mode: 'replace', entries };
    }

    function interpretTwitterOperate(request) {
        if (!request || Number(request.platform) !== TWITTER_PLATFORM) return null;
        const handle = normalizeHandle(request.handle);
        if (!handle) return null;
        if (request.op === 'delete') return { kind: 'twitter', mode: 'merge', entries: { [handle]: '' } };
        // 非删除操作缺 remark（如只改颜色）时不动备注，避免误删
        const remark = cleanText(request.remark);
        if (!remark) return null;
        return { kind: 'twitter', mode: 'merge', entries: { [handle]: remark } };
    }

    function interpretTwitterImport(request) {
        const rows = request && Array.isArray(request.remarks) ? request.remarks : null;
        if (!rows) return null;
        const entries = {};
        rows.forEach((row) => {
            if (!row || Number(row.platform) !== TWITTER_PLATFORM) return;
            const handle = normalizeHandle(row.handle);
            const remark = cleanText(row.remark);
            if (handle && remark) entries[handle] = remark;
        });
        return Object.keys(entries).length ? { kind: 'twitter', mode: 'merge', entries } : null;
    }

    function interpretWalletList(request, response) {
        const data = response.data || {};
        if (!Array.isArray(data.remark_wallets)) return null;
        const entries = {};
        const seenChains = new Set();
        data.remark_wallets.forEach((row) => {
            if (!row) return;
            const address = normalizeAddress(row.remark_address);
            const name = cleanText(row.remark_name);
            const chain = normalizeChain(row.chain);
            if (chain) seenChains.add(chain);
            if (address && name) entries[address] = { n: name, c: chain };
        });
        // 只有「首页且没有下一页」才是该链的完整列表，可以用来识别删除；分页时只合并
        const firstPage = !request || !request.next_cursor;
        const complete = firstPage && data.has_more !== true && !data.next_cursor;
        const requestChains = toChainList(request && request.chain);
        const chains = requestChains.length ? requestChains : Array.from(seenChains);
        if (complete && chains.length) return { kind: 'wallet', mode: 'replace', chains, entries };
        return { kind: 'wallet', mode: 'merge', entries };
    }

    function interpretWalletEdit(request) {
        if (!request || !Array.isArray(request.remark_addresses)) return null;
        const op = request.operation_type;
        // emoji / image 操作不影响备注名
        if (op !== undefined && op !== null && op !== '' && op !== 'name') return null;
        const chain = normalizeChain(request.chain);
        const entries = {};
        request.remark_addresses.forEach((row) => {
            let address = '';
            let name = '';
            if (Array.isArray(row)) {
                address = row[0];
                name = row[1];
            } else if (row && typeof row === 'object') {
                address = row.remark_address || row.address;
                name = row.remark_name || row.name;
            }
            const key = normalizeAddress(address);
            if (key) entries[key] = { n: cleanText(name), c: chain };
        });
        return Object.keys(entries).length ? { kind: 'wallet', mode: 'merge', entries } : null;
    }

    function interpretGroupList(request, response) {
        const data = response.data || {};
        if (data.business_type && data.business_type !== 'wallet') return null;
        if (request && request.business_type && request.business_type !== 'wallet') return null;
        if (!Array.isArray(data.list)) return null;
        const entries = {};
        const seenChains = new Set();
        data.list.forEach((row) => {
            if (!row || !row.group_id) return;
            const chain = normalizeChain(row.chain);
            if (chain) seenChains.add(chain);
            const name = cleanText(row.group_name) || String(row.group_id);
            entries[String(row.group_id)] = { n: name, c: chain, k: Number(row.wallet_nums) || 0 };
        });
        const requestChains = toChainList(request && request.chain);
        const chains = requestChains.length ? requestChains : Array.from(seenChains);
        if (!chains.length) return null;
        return { kind: 'groups', mode: 'replace', chains, entries };
    }

    function interpretFollowPage(request, response) {
        const data = response.data || {};
        if (!Array.isArray(data.list)) return null;
        const entries = {};
        const seenChains = new Set();
        data.list.forEach((row) => {
            if (!row) return;
            const address = normalizeAddress(row.following_address || row.address);
            const chain = normalizeChain(row.chain);
            if (chain) seenChains.add(chain);
            if (address) entries[address] = { c: chain, g: cleanIdList(row.group_ids) };
        });
        const firstPage = !request || !request.next_cursor;
        const complete = firstPage && data.has_more !== true && !data.next_cursor;
        const requestChains = toChainList(request && request.chain);
        const chains = requestChains.length ? requestChains : Array.from(seenChains);
        if (complete && chains.length) return { kind: 'walletGroups', mode: 'replace', chains, entries };
        return { kind: 'walletGroups', mode: 'merge', entries };
    }

    /** 关注 / 改分组：请求体里的 group_ids 就是该钱包变更后的完整分组 */
    function interpretFollow(request) {
        if (!request || !Array.isArray(request.wallet_addresses) || !Array.isArray(request.group_ids)) return null;
        const chain = normalizeChain(request.chain || request.network);
        const groups = cleanIdList(request.group_ids);
        const entries = {};
        request.wallet_addresses.forEach((address) => {
            const key = normalizeAddress(address);
            if (key) entries[key] = { c: chain, g: groups };
        });
        return Object.keys(entries).length ? { kind: 'walletGroups', mode: 'merge', entries } : null;
    }

    /** 取关：带 group_id 时只移出该分组，否则整个钱包移除 */
    function interpretUnfollow(request) {
        if (!request || !Array.isArray(request.wallet_addresses)) return null;
        const addresses = request.wallet_addresses.map(normalizeAddress).filter(Boolean);
        if (!addresses.length) return null;
        const groupId = request.group_id ? String(request.group_id) : '';
        return { kind: 'walletGroups', mode: groupId ? 'removeGroup' : 'remove', groupId, addresses };
    }

    /**
     * 把一次 GMGN 备注相关 XHR 翻译成缓存更新指令；无关或失败的请求返回 null。
     * @param {{url: string, requestBody?: string|object, response?: string|object}} traffic
     */
    function interpretRemarkTraffic(traffic) {
        if (!traffic) return null;
        const path = readPathname(traffic.url);
        const response = parseJson(traffic.response);
        if (!isSuccess(response)) return null;
        const request = parseJson(traffic.requestBody);

        if (path === PATH_TWITTER_LIST) return interpretTwitterList(response);
        if (path === PATH_TWITTER_OPERATE) return interpretTwitterOperate(request);
        if (path === PATH_TWITTER_IMPORT) return interpretTwitterImport(request);
        if (path === PATH_WALLET_LIST) return interpretWalletList(request, response);
        if (PATH_WALLET_EDIT.has(path)) return interpretWalletEdit(request);
        if (path === PATH_GROUP_LIST) return interpretGroupList(request, response);
        if (path === PATH_FOLLOW_PAGE) return interpretFollowPage(request, response);
        if (path === PATH_FOLLOW) return interpretFollow(request);
        if (path === PATH_UNFOLLOW) return interpretUnfollow(request);
        if (path.startsWith(PATH_WALLET_CLEAR_PREFIX)) {
            const chain = normalizeChain(decodeURIComponent(path.slice(PATH_WALLET_CLEAR_PREFIX.length)).split('/')[0]);
            return chain ? { kind: 'wallet', mode: 'clearChain', chains: [chain] } : null;
        }
        return null;
    }

    function sameWalletEntry(left, right) {
        return !!left && !!right && left.n === right.n && left.c === right.c;
    }

    function sameJson(left, right) {
        return JSON.stringify(left) === JSON.stringify(right);
    }

    /** groups / walletGroups 的 replace（按链）与 merge */
    function applyChainTable(table, update, sanitize) {
        let changed = false;
        const entries = update.entries && typeof update.entries === 'object' ? update.entries : {};
        if (update.mode === 'replace') {
            const chains = new Set(toChainList(update.chains));
            for (const [key, entry] of Object.entries(table)) {
                if (chains.has(entry.c) && !hasOwn(entries, key)) {
                    delete table[key];
                    changed = true;
                }
            }
        }
        for (const [key, raw] of Object.entries(entries)) {
            const next = sanitize(raw, table[key]);
            if (!next) {
                if (hasOwn(table, key)) {
                    delete table[key];
                    changed = true;
                }
            } else if (!sameJson(table[key], next)) {
                table[key] = next;
                changed = true;
            }
        }
        return changed;
    }

    function applyWalletGroupsUpdate(table, update) {
        if (update.mode === 'remove' || update.mode === 'removeGroup') {
            let changed = false;
            (update.addresses || []).forEach((address) => {
                const entry = table[address];
                if (!entry) return;
                const rest = update.mode === 'remove' ? [] : entry.g.filter((id) => id !== update.groupId);
                if (rest.length === entry.g.length) return;
                if (rest.length) table[address] = { c: entry.c, g: rest };
                else delete table[address];
                changed = true;
            });
            return changed;
        }
        return applyChainTable(table, update, (raw, prev) => {
            const ids = cleanIdList(raw && raw.g);
            if (!ids.length) return null;
            return { c: normalizeChain(raw.c) || (prev && prev.c) || '', g: ids };
        });
    }

    /**
     * 把更新指令应用到缓存（原地修改）。
     * @returns {boolean} 内容是否真的变化（未变化时调用方不写 storage）
     */
    function applyRemarkUpdate(cache, update) {
        if (!cache || !update || typeof update !== 'object') return false;
        if (!cache.twitter) cache.twitter = {};
        if (!cache.wallet) cache.wallet = {};
        if (!cache.groups) cache.groups = {};
        if (!cache.walletGroups) cache.walletGroups = {};
        const entries = update.entries && typeof update.entries === 'object' ? update.entries : {};
        let changed = false;

        if (update.kind === 'groups') {
            return applyChainTable(cache.groups, update, (raw) => {
                const name = cleanText(raw && raw.n);
                return name ? { n: name, c: normalizeChain(raw.c), k: Number(raw.k) || 0 } : null;
            });
        }
        if (update.kind === 'walletGroups') return applyWalletGroupsUpdate(cache.walletGroups, update);

        if (update.kind === 'twitter') {
            const table = cache.twitter;
            if (update.mode === 'replace') {
                for (const handle of Object.keys(table)) {
                    if (!hasOwn(entries, handle)) {
                        delete table[handle];
                        changed = true;
                    }
                }
            }
            for (const [rawHandle, rawRemark] of Object.entries(entries)) {
                const handle = normalizeHandle(rawHandle);
                const remark = cleanText(rawRemark);
                if (!handle) continue;
                if (!remark) {
                    if (hasOwn(table, handle)) {
                        delete table[handle];
                        changed = true;
                    }
                } else if (table[handle] !== remark) {
                    table[handle] = remark;
                    changed = true;
                }
            }
            return changed;
        }

        if (update.kind === 'wallet') {
            const table = cache.wallet;
            const chains = new Set(toChainList(update.chains));
            if (update.mode === 'replace' || update.mode === 'clearChain') {
                for (const [address, entry] of Object.entries(table)) {
                    if (!chains.has(entry.c)) continue;
                    if (update.mode === 'replace' && hasOwn(entries, address)) continue;
                    delete table[address];
                    changed = true;
                }
                if (update.mode === 'clearChain') return changed;
            }
            for (const [rawAddress, rawEntry] of Object.entries(entries)) {
                const address = normalizeAddress(rawAddress);
                if (!address) continue;
                const name = cleanText(rawEntry && rawEntry.n);
                if (!name) {
                    if (hasOwn(table, address)) {
                        delete table[address];
                        changed = true;
                    }
                    continue;
                }
                const next = { n: name, c: normalizeChain(rawEntry.c) || (table[address] && table[address].c) || '' };
                if (!sameWalletEntry(table[address], next)) {
                    table[address] = next;
                    changed = true;
                }
            }
            return changed;
        }
        return false;
    }

    /**
     * 冷启动兜底：读 GMGN 页面自己的 localStorage 推特备注缓存（最多 100 条）。
     * 只在插件表为空时使用，返回 merge 指令或 null。
     */
    function readPageTwitterRemarkCache(storage) {
        if (!storage || typeof storage.getItem !== 'function') return null;
        try {
            const owner = parseJson(storage.getItem('x-user-remark-cache-owner'));
            const raw = (typeof owner === 'string' && owner)
                ? storage.getItem(`x-user-remark-cache:${owner}`)
                : null;
            const table = parseJson(raw || storage.getItem('x-user-remark-cache'));
            if (!table || typeof table !== 'object') return null;
            const entries = {};
            Object.values(table).forEach((row) => {
                if (!row || Number(row.platform) !== TWITTER_PLATFORM) return;
                const handle = normalizeHandle(row.handle);
                const remark = cleanText(row.remark);
                if (handle && remark) entries[handle] = remark;
            });
            return Object.keys(entries).length ? { kind: 'twitter', mode: 'merge', entries } : null;
        } catch (error) {
            return null;
        }
    }

    /** 是否属于所选分组；未选任何分组视为不过滤 */
    function isWalletInGroups(cache, address, selectedIds) {
        const ids = cleanIdList(selectedIds);
        if (!ids.length) return true;
        const entry = cache && cache.walletGroups && cache.walletGroups[normalizeAddress(address)];
        return !!entry && entry.g.some((id) => ids.includes(id));
    }

    /** 所选分组内的全部钱包地址（供 inject 层提前丢弃分组外推送） */
    function listWalletsInGroups(cache, selectedIds) {
        const ids = cleanIdList(selectedIds);
        if (!ids.length || !cache || !cache.walletGroups) return [];
        return Object.keys(cache.walletGroups).filter((address) => (
            cache.walletGroups[address].g.some((id) => ids.includes(id))
        ));
    }

    return {
        STORAGE_KEY,
        isWalletInGroups,
        listWalletsInGroups,
        normalizeHandle,
        normalizeAddress,
        isSpeakable,
        shortAddress,
        resolveWalletName,
        createEmptyCache,
        normalizeCache,
        isRemarkApiUrl,
        interpretRemarkTraffic,
        applyRemarkUpdate,
        readPageTwitterRemarkCache
    };
});
