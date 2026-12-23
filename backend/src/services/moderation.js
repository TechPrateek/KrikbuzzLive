// Whole-word keyword list for temporary Phase 4A moderation.
// Kept async so Phase 5 can swap in an LLM moderation API without changing callers.
const BLOCKED_KEYWORDS = [
  'abuse',
  'asshole',
  'bastard',
  'bitch',
  'bullshit',
  'crap',
  'cunt',
  'dick',
  'dumbass',
  'fuck',
  'idiot',
  'loser',
  'moron',
  'scam',
  'shit',
  'slut',
  'stupid',
  'trash',
  'whore',
];

const BLOCKED_REGEX = new RegExp(`\\b(${BLOCKED_KEYWORDS.join('|')})\\b`, 'i');

async function moderateChatMessage(text) {
  if (BLOCKED_REGEX.test(text)) {
    return {
      allowed: false,
      reason: 'Message rejected due to inappropriate language',
    };
  }

  return { allowed: true };
}

module.exports = {
  moderateChatMessage,
};
