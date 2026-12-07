/** Largest per-day new-word target a user can set; also caps one "more words" top-up. */
export const MAX_DAILY_NEW_COUNT = 30

/** Largest due-card queue a user can ask `/cards/due` and the review page to load. */
export const MAX_DUE_CARDS = 200

/**
 * Longest review duration (ms) taken as real. Beyond it the client sends null:
 * the card was most likely left idle. Keep in sync with `app/src/pages/ReviewPage.vue`.
 */
export const MAX_REVIEW_DURATION_MS = 10 * 60000

/** Examples the LLM is asked for per card and CEFR level. */
export const EXAMPLES_PER_LEVEL_TARGET = 2

/** Examples kept per card and CEFR level; older ones beyond this are pruned. */
export const EXAMPLES_PER_LEVEL_MAX = 3

/** Longest example sentence (and its translation) accepted from an LLM. */
export const SENTENCE_MAX_LENGTH = 300

/** Times per day a user may ask to fill a deck that came up short of its target. */
export const MAX_DAILY_TOP_UPS = 3

/**
 * Both go into the "avoid these words" line of the candidate request. This one: words turned
 * down in the last day because the user already had them.
 */
export const MAX_REJECTED_WORDS_TO_AVOID = 30

/** Words the user has learned (newest first). Capped to keep the prompt small. */
export const MAX_LEARNED_WORDS_TO_AVOID = 200

/**
 * A new deck is filled in two steps: the LLM first suggests candidate words, then writes up the
 * ones the user doesn't have yet. This is the fewest candidates asked for, because it often
 * opens with words the user has already learned.
 */
export const MIN_CANDIDATE_WORDS = 30

/** When many words are needed, candidates asked for per word: 20 new words → 60 candidates. */
export const CANDIDATE_WORDS_PER_NEW_WORD = 3

/** Already-learned words listed in the page's "try again?" dialog when a deck comes up short. */
export const MAX_LEARNED_WORDS_SHOWN = 8

/** Consecutive short decks after which the UI suggests raising the CEFR level. */
export const SHORT_STREAK_HINT_THRESHOLD = 3
