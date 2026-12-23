const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { moderateChatMessage } = require('../src/services/moderation');
const { checkChatRateLimit, resetChatRateLimits } = require('../src/services/chat');

describe('chat moderation and rate limiting', () => {
  beforeEach(() => {
    resetChatRateLimits();
  });

  afterEach(() => {
    resetChatRateLimits();
  });

  it('rejects abusive keywords and allows clean cricket messages', async () => {
    const bad1 = await moderateChatMessage('What a stupid shot');
    assert.equal(bad1.allowed, false);

    const bad2 = await moderateChatMessage('You IDIOT!');
    assert.equal(bad2.allowed, false);

    const good1 = await moderateChatMessage('Classic cover drive by Kohli!');
    assert.equal(good1.allowed, true);

    // Substring "pass" must not match unrelated words.
    const good2 = await moderateChatMessage('Nice pass from the boundary fielder!');
    assert.equal(good2.allowed, true);
  });

  it('enforces max 5 attempts in a rolling 10-second window', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 5; i += 1) {
      assert.equal(checkChatRateLimit(42, t0 + i * 500), true);
    }

    // 6th attempt within 10s must be rejected.
    assert.equal(checkChatRateLimit(42, t0 + 3000), false);

    // Different user has an independent window.
    assert.equal(checkChatRateLimit(99, t0 + 3000), true);

    // Once the oldest timestamp ages past 10s, a new attempt succeeds.
    assert.equal(checkChatRateLimit(42, t0 + 10_001), true);
  });
});
