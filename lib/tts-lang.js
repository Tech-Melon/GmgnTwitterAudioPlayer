(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    root.GmgnTtsLang = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
    'use strict';

    /**
     * 韩文 / 日文智能识别：把一段播报文本切成按语言分组的片段，再为每段选择对应的微软音色。
     *
     * 实测（Edge TTS）：中文音色遇到纯韩文/纯假名直接合成失败（502），
     * 中韩混排时韩文部分被静默吞掉；韩语/日语音色可正常朗读。
     *
     * 识别规则（字符级，见 classifyWordRuns）：
     * - 谚文（Hangul）→ 韩语；平假名/片假名 → 日语
     * - 与假名同词相邻的汉字随日语读（「山田さくら」），插件中文模板词除外（「买入ちいかわ」）
     * - 其它汉字、拉丁字母、数字、emoji → 主音色（中文）
     * - 纯汉字的日文名无法与中文区分，按中文读
     * 标点与空白跟随前一个片段，避免切出只有标点的请求。
     */

    const HANGUL_RE = /[\u1100-\u11FF\u3130-\u318F\uA960-\uA97F\uAC00-\uD7AF\uD7B0-\uD7FF]/;
    const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/;
    // 词分隔：空白 + 常见中英日标点（长音符「ー」属于假名，不在此列）
    const SEPARATOR_RE = /[\s,.;:!?，。、；：！？…·・「」『』（）()【】\[\]{}<>《》“”"'‘’~～\-—_/|]/;

    const MAX_PLAN_SEGMENTS = 6;
    const MULTILINGUAL_FALLBACK_VOICE = 'en-US-AvaMultilingualNeural';
    const DEFAULT_FEMALE = { ko: 'ko-KR-SunHiNeural', ja: 'ja-JP-NanamiNeural' };
    const DEFAULT_MALE = { ko: 'ko-KR-InJoonNeural', ja: 'ja-JP-KeitaNeural' };
    // 插件内置中文音色的性别，换语种时保持同性别
    const MALE_VOICES = new Set([
        'zh-CN-YunjianNeural', 'zh-CN-YunxiNeural', 'zh-CN-YunyangNeural', 'zh-CN-YunxiaNeural'
    ]);

    function hasForeignScript(text) {
        const value = String(text == null ? '' : text);
        return HANGUL_RE.test(value) || KANA_RE.test(value);
    }

    const HAN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3005\u3006]/;
    // 插件自己拼进句子的中文模板词：紧贴假名时也必须用中文音色读（如「买入ちいかわ」）
    // 按长度降序，优先匹配长词
    const CHINESE_TEMPLATE_WORDS = [
        '一起发推啦', '同时买入', '个钱包', '发推啦', '请留意', '买入', '减仓', '清仓', '发推', '等'
    ];

    function charClass(ch) {
        if (HANGUL_RE.test(ch)) return 'H';
        if (KANA_RE.test(ch)) return 'K';
        if (HAN_RE.test(ch)) return 'C';
        return 'N';
    }

    function toRuns(word) {
        const runs = [];
        for (const ch of word) {
            const cls = charClass(ch);
            const last = runs[runs.length - 1];
            if (last && last.cls === cls) last.text += ch;
            else runs.push({ cls, text: ch });
        }
        return runs;
    }

    /**
     * 拆分紧贴假名的汉字段。模板词正好贴着假名时，说明这里是「中文句子 + 日文名」的拼接边界，
     * 该侧归中文；没有模板词隔开、仍直接贴着假名的部分归日文。
     * @returns {Array<{lang: string, text: string}>}
     */
    function splitHanNearKana(text, kanaOnLeft, kanaOnRight) {
        let head = '';
        let tail = '';
        let body = text;
        if (kanaOnLeft) {
            const word = CHINESE_TEMPLATE_WORDS.find((w) => body.startsWith(w));
            if (word) {
                head = word;
                body = body.slice(word.length);
            }
        }
        if (kanaOnRight && body) {
            const word = CHINESE_TEMPLATE_WORDS.find((w) => body.endsWith(w));
            if (word) {
                tail = word;
                body = body.slice(0, -word.length);
            }
        }
        const bodyGluedToKana = (kanaOnLeft && !head) || (kanaOnRight && !tail);
        return [
            { lang: 'base', text: head },
            { lang: bodyGluedToKana ? 'ja' : 'base', text: body },
            { lang: 'base', text: tail }
        ].filter((piece) => piece.text);
    }

    /**
     * 一个词内按字符段判定语言：
     * - 谚文 → ko，假名 → ja
     * - 汉字紧邻假名 → ja（日文名「山田さくら」），但首尾的中文模板词剥离为中文
     * - 其它汉字 → 中文；字母/数字/符号跟随相邻片段
     */
    function classifyWordRuns(word) {
        const runs = toRuns(word);
        const pieces = [];
        runs.forEach((run, index) => {
            if (run.cls === 'H') {
                pieces.push({ lang: 'ko', text: run.text });
            } else if (run.cls === 'K') {
                pieces.push({ lang: 'ja', text: run.text });
            } else if (run.cls === 'C') {
                const kanaOnLeft = !!(runs[index - 1] && runs[index - 1].cls === 'K');
                const kanaOnRight = !!(runs[index + 1] && runs[index + 1].cls === 'K');
                if (!kanaOnLeft && !kanaOnRight) {
                    pieces.push({ lang: 'base', text: run.text });
                    return;
                }
                pieces.push(...splitHanNearKana(run.text, kanaOnLeft, kanaOnRight));
            } else {
                pieces.push({ lang: null, text: run.text });
            }
        });
        // 中性字符（字母/数字/emoji）：后接中文时并入中文（「김민수2条」→ 中文念「2条」），否则跟随前一段
        for (let i = 0; i < pieces.length; i += 1) {
            if (pieces[i].lang !== null) continue;
            const prev = pieces.slice(0, i).reverse().find((piece) => piece.lang !== null);
            const next = pieces.slice(i + 1).find((piece) => piece.lang !== null);
            if (next && next.lang === 'base') pieces[i].lang = 'base';
            else pieces[i].lang = prev ? prev.lang : (next ? next.lang : 'base');
        }
        return pieces;
    }

    // ── 插槽标记 ──────────────────────────────────────────────
    // 插件拼句子时用不可见分隔符 U+2063 包住「名字 / 代币名」等插槽值。
    // 插槽外是插件或用户写的模板文字（中文），插槽内按插槽整体判定语言，
    // 从而准确区分「模板词」与「外文名字」的边界，不依赖模板词表。
    const SLOT_MARK = '\u2063';
    const SLOT_MARK_RE = /\u2063/g;

    function stripMarks(text) {
        return String(text == null ? '' : text).replace(SLOT_MARK_RE, '');
    }

    /** 只给含韩文/假名的值加标记：纯中英文文本保持不变，原有 TTS 缓存键继续有效 */
    function markSlot(value) {
        const text = stripMarks(value);
        if (!text || !hasForeignScript(text)) return text;
        return `${SLOT_MARK}${text}${SLOT_MARK}`;
    }

    /** 插槽值整体判定：含假名（无谚文）→ 整个插槽用日语（日文名里的汉字按日语读） */
    function slotPieces(text) {
        const hasHangul = HANGUL_RE.test(text);
        const hasKana = KANA_RE.test(text);
        if (hasKana && !hasHangul) return [{ lang: 'ja', text }];
        if (!hasKana && !hasHangul) return [{ lang: 'base', text }];
        // 含谚文（或谚文假名混排）：字符级切分，谚文→韩语、汉字→中文
        return heuristicPieces(text);
    }

    /** 拆成交替的 [词, 分隔符] 序列，保留原文所有字符 */
    function tokenize(text) {
        const tokens = [];
        let current = '';
        let currentIsSep = null;
        for (const ch of String(text)) {
            const isSep = SEPARATOR_RE.test(ch);
            if (currentIsSep === null || isSep === currentIsSep) {
                current += ch;
            } else {
                tokens.push({ text: current, sep: currentIsSep });
                current = ch;
            }
            currentIsSep = isSep;
        }
        if (current) tokens.push({ text: current, sep: currentIsSep });
        return tokens;
    }

    /**
     * @param {string} text
     * @returns {Array<{lang: 'base'|'ko'|'ja', text: string}>}
     */
    /** 无标记文本的字符级启发式切分；分隔符以 lang=null 保留，交给 mergePieces 归并 */
    function heuristicPieces(text) {
        const pieces = [];
        for (const token of tokenize(text)) {
            if (token.sep) pieces.push({ lang: null, text: token.text });
            else pieces.push(...classifyWordRuns(token.text));
        }
        return pieces;
    }

    /** 分隔符并入前一段（开头的并入后一段），同语言相邻段合并，去掉只剩标点的段 */
    function mergePieces(pieces) {
        const segments = [];
        let pendingSep = '';
        pieces.forEach((piece) => {
            if (!piece.text) return;
            if (piece.lang === null) {
                if (segments.length > 0) segments[segments.length - 1].text += piece.text;
                else pendingSep += piece.text;
                return;
            }
            const last = segments[segments.length - 1];
            if (last && last.lang === piece.lang) {
                last.text += piece.text;
            } else {
                segments.push({ lang: piece.lang, text: pendingSep + piece.text });
                pendingSep = '';
            }
        });
        return segments
            .map((segment) => ({ lang: segment.lang, text: segment.text.replace(/\s+/g, ' ').trim() }))
            .filter((segment) => segment.text && !/^[\s\p{P}\p{S}]*$/u.test(segment.text));
    }

    /**
     * @param {string} text 可含 markSlot 插槽标记
     * @returns {Array<{lang: 'base'|'ko'|'ja', text: string}>}
     */
    function splitByLanguage(text) {
        const source = String(text == null ? '' : text);
        const plain = stripMarks(source);
        if (!plain.trim()) return [];
        if (!hasForeignScript(plain)) return [{ lang: 'base', text: plain.trim() }];
        if (source.indexOf(SLOT_MARK) === -1) return mergePieces(heuristicPieces(source));

        // 插槽模式：标记成对出现，奇数段为插槽值；插槽外的模板文字仍做启发式（用户模板可能自带外文）
        const pieces = [];
        source.split(SLOT_MARK).forEach((part, index) => {
            if (!part) return;
            if (index % 2 === 1) pieces.push(...slotPieces(part));
            else pieces.push(...heuristicPieces(part));
        });
        return mergePieces(pieces);
    }

    function isMultilingualVoice(voice) {
        return /Multilingual/i.test(String(voice || ''));
    }

    /** 为片段语言选音色：主语言或多语种音色保持不变；韩/日按主音色性别匹配 */
    function resolveVoice(lang, baseVoice) {
        if (lang !== 'ko' && lang !== 'ja') return baseVoice;
        if (isMultilingualVoice(baseVoice)) return baseVoice;
        const table = MALE_VOICES.has(String(baseVoice || '')) ? DEFAULT_MALE : DEFAULT_FEMALE;
        return table[lang];
    }

    /**
     * 规划一段文本的合成请求。
     * @returns {Array<{text: string, voice: string, lang: string}>}
     *   长度为 1 且 voice === baseVoice 时，调用方按原逻辑单次请求即可。
     */
    function planSpeech(text, baseVoice) {
        const source = String(text == null ? '' : text);
        const plain = stripMarks(source).replace(/\s+/g, ' ').trim();
        if (!plain) return [];
        // 多语种音色（如 Ava）自身能读韩/日文，整句交给它，避免切段换声
        if (isMultilingualVoice(baseVoice) || !hasForeignScript(plain)) {
            return [{ text: plain, voice: baseVoice, lang: 'base' }];
        }
        const planned = [];
        splitByLanguage(source).forEach((segment) => {
            const voice = resolveVoice(segment.lang, baseVoice);
            const last = planned[planned.length - 1];
            if (last && last.voice === voice) {
                last.text = `${last.text} ${segment.text}`;
            } else {
                planned.push({ text: segment.text, voice, lang: segment.lang });
            }
        });
        // 过度碎片化（如中韩逐字交替）：段数太多会放大请求数与换声次数，整句交给多语种音色
        if (planned.length > MAX_PLAN_SEGMENTS) {
            return [{ text: plain, voice: MULTILINGUAL_FALLBACK_VOICE, lang: 'mixed' }];
        }
        return planned;
    }

    /** 计划是否偏离「单段 + 主音色」（偏离时需要分段合成，且不能复用旧缓存） */
    function needsLanguageSplit(text, baseVoice) {
        const planned = planSpeech(text, baseVoice);
        return planned.length > 1 || (planned.length === 1 && planned[0].voice !== baseVoice);
    }

    /**
     * 按语言分段合成并拼成一个音频。
     * @param {string} text
     * @param {string} baseVoice
     * @param {(text: string, voice: string) => Promise<Blob>} synthOne 单段合成
     * @param {(blobs: Blob[]) => Promise<Blob|null>} [stitch] 无缝拼接（失败时回退 MP3 直接串接）
     */
    async function synthesize(text, baseVoice, synthOne, stitch) {
        const planned = planSpeech(text, baseVoice);
        if (planned.length === 0) throw new Error('empty_tts_text');
        if (planned.length === 1) return synthOne(planned[0].text, planned[0].voice);

        const settled = await Promise.allSettled(planned.map((part) => synthOne(part.text, part.voice)));
        const blobs = settled
            .filter((result) => result.status === 'fulfilled' && result.value)
            .map((result) => result.value);
        // 个别语种段失败时保留其余段（至少念出中文部分），全部失败才抛错走降级提示音
        if (blobs.length === 0) {
            const firstError = settled.find((result) => result.status === 'rejected');
            throw (firstError && firstError.reason) || new Error('tts_all_segments_failed');
        }
        if (blobs.length === 1) return blobs[0];
        if (typeof stitch === 'function') {
            try {
                const merged = await stitch(blobs);
                if (merged) return merged;
            } catch (error) {
                // 解码/拼接失败：回退为 MP3 帧直接串接（同为 24kHz mono mp3，可顺序播放）
            }
        }
        return new Blob(blobs, { type: 'audio/mpeg' });
    }

    return {
        SLOT_MARK,
        MAX_PLAN_SEGMENTS,
        MULTILINGUAL_FALLBACK_VOICE,
        markSlot,
        stripMarks,
        hasForeignScript,
        splitByLanguage,
        resolveVoice,
        planSpeech,
        needsLanguageSplit,
        synthesize,
        isMultilingualVoice
    };
});
