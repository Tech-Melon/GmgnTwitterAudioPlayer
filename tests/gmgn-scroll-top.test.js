const test = require('node:test');
const assert = require('node:assert/strict');
const { STORAGE_KEY, isEnabledValue, nextVisible } = require('../lib/gmgn-scroll-top.js');

test('scroll-top button is enabled by default', () => {
    assert.equal(STORAGE_KEY, 'enableScrollTopButton');
    assert.equal(isEnabledValue(undefined), true);
    assert.equal(isEnabledValue(true), true);
    assert.equal(isEnabledValue(false), false);
});

test('shows after one screen and hides near the top (hysteresis)', () => {
    assert.equal(nextVisible(700, 716, false), false);
    assert.equal(nextVisible(800, 716, false), true);
    assert.equal(nextVisible(300, 200, false), false, 'minimum 400px before showing');
    assert.equal(nextVisible(500, 716, true), true, 'stays visible above hide line');
    assert.equal(nextVisible(150, 716, true), false);
    assert.equal(nextVisible(0, 716, true), false);
});
