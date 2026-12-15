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
