const test = require('node:test');
const assert = require('node:assert/strict');
const { hasForeignScript, splitByLanguage, planSpeech, resolveVoice } = require('../lib/tts-lang.js');

const XIAOXIAO = 'zh-CN-XiaoxiaoNeural';
const YUNJIAN = 'zh-CN-YunjianNeural';
const AVA = 'en-US-AvaMultilingualNeural';

const plan = (text, voice = XIAOXIAO) => planSpeech(text, voice).map((p) => `${p.voice}|${p.text}`);

test('pure Chinese / English text keeps a single request with the base voice', () => {
    assert.equal(hasForeignScript('技术瓜发推啦'), false);
    assert.deepEqual(plan('技术瓜、Elon Musk 发推啦'), [`${XIAOXIAO}|技术瓜、Elon Musk 发推啦`]);
    assert.deepEqual(plan('SOL 技术瓜买入PEPE'), [`${XIAOXIAO}|SOL 技术瓜买入PEPE`]);
});

test('Korean name in twitter sentence is read by a Korean voice', () => {
    assert.deepEqual(plan('김민수 发推啦'), [
        'ko-KR-SunHiNeural|김민수',
        `${XIAOXIAO}|发推啦`
    ]);
    assert.deepEqual(plan('김민수2条、技术瓜 发推啦'), [
        'ko-KR-SunHiNeural|김민수',
        `${XIAOXIAO}|2条、技术瓜 发推啦`
    ]);
});

test('Japanese kana, and kanji attached to kana, use a Japanese voice', () => {
    assert.deepEqual(plan('山田さくら 发推啦'), [
        'ja-JP-NanamiNeural|山田さくら',
        `${XIAOXIAO}|发推啦`
    ]);
    assert.deepEqual(plan('サクラ発射 发推啦'), [
        'ja-JP-NanamiNeural|サクラ発射',
        `${XIAOXIAO}|发推啦`
    ]);
});

test('Chinese template words glued to kana stay Chinese (wallet sentence)', () => {
    assert.deepEqual(splitByLanguage('买入ちいかわ'), [
        { lang: 'base', text: '买入' },
        { lang: 'ja', text: 'ちいかわ' }
    ]);
    assert.deepEqual(plan('技术瓜清仓ちいかわ'), [
        `${XIAOXIAO}|技术瓜清仓`,
        'ja-JP-NanamiNeural|ちいかわ'
    ]);
    assert.deepEqual(plan('김민수买入비트코인'), [
        'ko-KR-SunHiNeural|김민수',
        `${XIAOXIAO}|买入`,
        'ko-KR-SunHiNeural|비트코인'
    ]);
});

test('multi-wallet buy template with Japanese wallet name and token', () => {
    assert.deepEqual(plan('山田さくら等3个钱包同时买入ちいかわ，请留意'), [
        'ja-JP-NanamiNeural|山田さくら',
        `${XIAOXIAO}|等3个钱包同时买入`,
        'ja-JP-NanamiNeural|ちいかわ，',
        `${XIAOXIAO}|请留意`
    ]);
    assert.deepEqual(plan('さくら2条 发推啦'), [
        'ja-JP-NanamiNeural|さくら',
        `${XIAOXIAO}|2条 发推啦`
    ]);
});

test('mixed Korean and Japanese names in one batch', () => {
    assert.deepEqual(plan('김민수、さくら、技术瓜 发推啦'), [
        'ko-KR-SunHiNeural|김민수、',
        'ja-JP-NanamiNeural|さくら、',
        `${XIAOXIAO}|技术瓜 发推啦`
    ]);
});

test('male base voice maps to male Korean / Japanese voices', () => {
    assert.equal(resolveVoice('ko', YUNJIAN), 'ko-KR-InJoonNeural');
    assert.equal(resolveVoice('ja', YUNJIAN), 'ja-JP-KeitaNeural');
    assert.equal(resolveVoice('base', YUNJIAN), YUNJIAN);
});

test('multilingual base voice reads the whole sentence itself', () => {
    assert.deepEqual(plan('김민수 发推啦', AVA), [`${AVA}|김민수 发推啦`]);
});

test('punctuation-only and empty input produce no requests', () => {
    assert.deepEqual(planSpeech('', XIAOXIAO), []);
    assert.deepEqual(splitByLanguage('、，。'), [{ lang: 'base', text: '、，。' }]);
});

const { synthesize, needsLanguageSplit } = require('../lib/tts-lang.js');

test('synthesize requests each language segment with its voice and stitches in order', async () => {
    const calls = [];
    const synthOne = async (text, voice) => {
        calls.push(`${voice}|${text}`);
        return new Blob([text]);
    };
    let stitchedCount = 0;
    const stitch = async (blobs) => {
        stitchedCount = blobs.length;
        return new Blob(['merged']);
    };
    const result = await synthesize('김민수 发推啦', XIAOXIAO, synthOne, stitch);
    assert.deepEqual(calls, ['ko-KR-SunHiNeural|김민수', `${XIAOXIAO}|发推啦`]);
    assert.equal(stitchedCount, 2);
    assert.equal(await result.text(), 'merged');
});

test('synthesize keeps remaining segments when one language segment fails', async () => {
    const synthOne = async (text, voice) => {
        if (voice.startsWith('ko-KR')) throw new Error('upstream 502');
        return new Blob([text]);
    };
    const result = await synthesize('김민수 发推啦', XIAOXIAO, synthOne, async () => null);
    assert.equal(await result.text(), '发推啦');
    await assert.rejects(
        synthesize('김민수', XIAOXIAO, async () => { throw new Error('down'); }),
        /down/
    );
});

test('synthesize falls back to MP3 concatenation when stitching throws', async () => {
    const result = await synthesize('さくら 发推啦', XIAOXIAO, async (text) => new Blob([text]), async () => {
        throw new Error('decode failed');
    });
    assert.equal(result.type, 'audio/mpeg');
    assert.equal(await result.text(), 'さくら发推啦');
});

test('needsLanguageSplit is false for plain text so existing cache keys stay valid', () => {
    assert.equal(needsLanguageSplit('技术瓜发推啦', XIAOXIAO), false);
    assert.equal(needsLanguageSplit('김민수', XIAOXIAO), true);
    assert.equal(needsLanguageSplit('김민수 发推啦', AVA), false);
});

const { markSlot, stripMarks, SLOT_MARK, MAX_PLAN_SEGMENTS, MULTILINGUAL_FALLBACK_VOICE } = require('../lib/tts-lang.js');
const { buildSingleSpeechParts, formatCompactSpeechGroups } = require('../lib/wallet-event.js');
const { renderTemplate } = require('../lib/multi-wallet-buy.js');

test('markSlot only marks foreign values; plain text and cache keys stay unchanged', () => {
    assert.equal(markSlot('技术瓜'), '技术瓜');
    assert.equal(markSlot('Elon Musk'), 'Elon Musk');
    assert.equal(markSlot(null), '');
    assert.equal(markSlot('김민수'), `${SLOT_MARK}김민수${SLOT_MARK}`);
    assert.equal(markSlot(markSlot('さくら')), `${SLOT_MARK}さくら${SLOT_MARK}`);
    assert.equal(stripMarks(markSlot('さくら')), 'さくら');
});

test('no request text ever contains slot marks', () => {
    const texts = [
        `${markSlot('김민수')} 发推啦`,
        `${markSlot('山田さくら')}买入${markSlot('ちいかわ')}`,
        `${markSlot('김민수')} 发推啦`
    ];
    for (const voice of [XIAOXIAO, AVA]) {
        texts.forEach((text) => planSpeech(text, voice).forEach((part) => {
            assert.equal(part.text.includes(SLOT_MARK), false, `${voice} ${part.text}`);
        }));
    }
});

test('custom multi-buy template: Chinese right next to a Japanese token is not read as Japanese', () => {
    // 启发式无法判断「被」属于谁；插槽标记给出准确边界
    const text = renderTemplate('{token}被{count}个钱包买入，{wallets}', {
        token: markSlot('ちいかわ'),
        count: 3,
        walletNames: ['技术瓜', markSlot('山田さくら'), markSlot('김민수')]
    });
    assert.deepEqual(plan(text), [
        'ja-JP-NanamiNeural|ちいかわ',
        `${XIAOXIAO}|被3个钱包买入，技术瓜、`,
        'ja-JP-NanamiNeural|山田さくら、',
        'ko-KR-SunHiNeural|김민수'
    ]);
});

test('default multi-buy template with foreign wallet + token', () => {
    const text = renderTemplate('{chain}{wallet}等{count}个钱包同时买入{token}，请留意', {
        chain: 'SOL',
        wallet: markSlot('김민수'),
        count: 2,
        token: markSlot('ちいかわ')
    });
    assert.deepEqual(plan(text), [
        `${XIAOXIAO}|SOL`,
        'ko-KR-SunHiNeural|김민수',
        `${XIAOXIAO}|等2个钱包同时买入`,
        'ja-JP-NanamiNeural|ちいかわ，',
        `${XIAOXIAO}|请留意`
    ]);
});

test('wallet speech parts: marked rename / token are read in their own language', () => {
    const parts = buildSingleSpeechParts({
        action: 'buy', rename: markSlot('김민수'), tokenSymbol: markSlot('ちいかわ'), chainSpeakAs: 'BSC'
    });
    assert.deepEqual(parts.map((part) => plan(part)), [
        [`${XIAOXIAO}|BSC`],
        ['ko-KR-SunHiNeural|김민수'],
        [`${XIAOXIAO}|买入`, 'ja-JP-NanamiNeural|ちいかわ']
    ]);
    const clear = buildSingleSpeechParts({ action: 'sell', ooc: 1, rename: '技术瓜', tokenSymbol: markSlot('비트코인') });
    assert.deepEqual(plan(clear[1]), [`${XIAOXIAO}|清仓`, 'ko-KR-SunHiNeural|비트코인']);
});

test('compact wallet summary with mixed names, counts and omitted items', () => {
    const groups = [{
        groupAction: 'buy',
        tokenSymbol: markSlot('ちいかわ'),
        nameCounts: new Map([[markSlot('김민수'), 2], ['技术瓜', 1]]),
        itemCount: 3,
        lastQueuedAt: 2
    }];
    const text = formatCompactSpeechGroups(groups, 5);
    assert.deepEqual(plan(text), [
        'ko-KR-SunHiNeural|김민수',
        `${XIAOXIAO}|2笔、技术瓜买入`,
        'ja-JP-NanamiNeural|ちいかわ，',
        `${XIAOXIAO}|另2笔异动`
    ]);
});

test('slot values mixing Chinese and Korean are split at character level', () => {
    assert.deepEqual(plan(`${markSlot('韩国小哥김민수')} 发推啦`), [
        `${XIAOXIAO}|韩国小哥`,
        'ko-KR-SunHiNeural|김민수',
        `${XIAOXIAO}|发推啦`
    ]);
    // 插槽内含假名：整槽日语（包括汉字与字母）
    assert.deepEqual(plan(`${markSlot('AI山田さくら')} 发推啦`), [
        'ja-JP-NanamiNeural|AI山田さくら',
        `${XIAOXIAO}|发推啦`
    ]);
});

test('script variants: spaced Hangul, jamo, half-width katakana, prolonged mark, iteration mark', () => {
    assert.deepEqual(plan('김 민수 发推啦'), ['ko-KR-SunHiNeural|김 민수', `${XIAOXIAO}|发推啦`]);
    assert.deepEqual(plan('ㅋㅋㅋ 发推啦'), ['ko-KR-SunHiNeural|ㅋㅋㅋ', `${XIAOXIAO}|发推啦`]);
    assert.deepEqual(plan('ｻｸﾗ 发推啦'), ['ja-JP-NanamiNeural|ｻｸﾗ', `${XIAOXIAO}|发推啦`]);
    assert.deepEqual(plan('ラーメン 发推啦'), ['ja-JP-NanamiNeural|ラーメン', `${XIAOXIAO}|发推啦`]);
    assert.deepEqual(plan(`${markSlot('佐々木さん')}发推啦`), ['ja-JP-NanamiNeural|佐々木さん', `${XIAOXIAO}|发推啦`]);
});

test('latin letters and emoji glued to foreign text follow that text', () => {
    assert.deepEqual(plan('BTS방탄 发推啦'), ['ko-KR-SunHiNeural|BTS방탄', `${XIAOXIAO}|发推啦`]);
    assert.deepEqual(plan('🐂김민수 发推啦'), ['ko-KR-SunHiNeural|🐂김민수', `${XIAOXIAO}|发推啦`]);
});

test('kanji-only Japanese names cannot be told apart from Chinese and stay Chinese', () => {
    assert.deepEqual(plan(`${markSlot('山田太郎')} 发推啦`), [`${XIAOXIAO}|山田太郎 发推啦`]);
});

test('over-fragmented text falls back to one multilingual request', () => {
    const fragmented = '가中나中다中라中마中바中사';
    const planned = planSpeech(fragmented, XIAOXIAO);
    assert.equal(planned.length, 1);
    assert.equal(planned[0].voice, MULTILINGUAL_FALLBACK_VOICE);
    assert.equal(planned[0].text, fragmented);
    // 阈值内仍逐段换声
    assert.equal(planSpeech('가中나中다', XIAOXIAO).length <= MAX_PLAN_SEGMENTS, true);
});

test('unbalanced or stray marks never crash and never leak', () => {
    const planned = planSpeech(`${SLOT_MARK}김민수 发推啦`, XIAOXIAO);
    assert.equal(planned.some((part) => part.text.includes(SLOT_MARK)), false);
    assert.deepEqual(planSpeech(`${SLOT_MARK}${SLOT_MARK}`, XIAOXIAO), []);
});
