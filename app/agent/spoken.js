'use strict';
// How the board's replies are written when they may be read aloud (helper/mouth.js). The voice
// says what's written: an abbreviation is said as written ("Dec" → "deck") and a word in capitals
// is spelled out letter by letter. So the model writes for the ear, for any page, instead of us
// fixing words afterwards.
const SPOKEN = 'Write it to be read aloud, the way a person would say it: no abbreviations (December, not Dec; Monday, not Mon; minutes, not min), times as said (7:30 in the morning or 7:30 AM is fine), and titles or names that a page writes in capital letters in normal capitalization (Strunk and White, not STRUNK & WHITE), keeping capitals only for real initialisms said letter by letter (AP, DNA, NASA). Use "and" rather than "&". Plain, warm, conversational sentences with contractions; no lists, symbols or markdown.';
module.exports = { SPOKEN };
