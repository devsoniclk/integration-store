/*
 Copyright (c) 2026 WSO2 LLC. (http://www.wso2.com) All Rights Reserved.

 WSO2 LLC. licenses this file to you under the Apache License,
 Version 2.0 (the "License"); you may not use this file except
 in compliance with the License.
 You may obtain a copy of the License at

 http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing,
 software distributed under the License is distributed on an
 "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 KIND, either express or implied.  See the License for the
 specific language governing permissions and limitations
 under the License.
*/

/**
 * Finds and removes mentions of the Ballerina language from package overviews and card
 * summaries, on the store side, so no package README has to be edited one by one.
 *
 * Scope: only the wording that names the Ballerina LANGUAGE in the overview, key features and summary.
 * Package identifiers (`ballerinax/github`), URLs, code, and table rows are never changed.
 *
 * How it works
 *   1. LINKS     "[Ballerina](url) connector" -> "connector" (a link whose text is just
 *                "Ballerina", followed by a word).
 *   2. PROTECT   code, inline code, link targets, bare URLs, HTML tags and table rows are
 *                swapped for placeholders.
 *   3. DROP      a sentence that only talks about the language ("Ballerina is an open-source
 *                language ...", "It is written in Ballerina.") is removed whole.
 *   4. REWRITE   the word is cut out where the sentence still reads fine without it
 *                ("Connects to X from Ballerina" -> "Connects to X",
 *                 "Ballerina GitHub connector" -> "GitHub connector",
 *                 "a client for the Ballerina language" -> "a client").
 *   5. RESTORE   placeholders are put back.
 *
 * Anything this does not recognise is left untouched and reported as `residual`, so a
 * surprising sentence is never silently mangled.
 */

interface Rule {
  id: string;
  description: string;
  example: [before: string, after: string];
}

interface SentenceRule extends Rule {
  test: RegExp;
  /** Optional veto: the sentence looks like the rule's shape but names another subject. */
  decline?: (sentence: string) => boolean;
}

interface ReplaceRule extends Rule {
  pattern: RegExp;
  // Receives the String.replace arguments: (match, ...groups, offset, whole string).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  replace: (...args: any[]) => string;
}

export interface RemovedMention {
  rule: string;
  kind: 'sentence' | 'phrase';
  match: string;
  context: string;
}

export interface KeptMention {
  kind: 'inline-code' | 'url';
  match: string;
}

export interface ResidualMention {
  kind: 'identifier-in-prose' | 'prose';
  match: string;
  context: string;
}

export interface MentionAnalysis {
  text: string;
  found: boolean;
  removed: RemovedMention[];
  kept: KeptMention[];
  residual: ResidualMention[];
}

export interface MentionOptions {
  /** Rule ids (see RULE_IDS) to switch off. */
  disable?: string[];
}

const OPEN = '\uE000';
const CLOSE = '\uE001';
// Abbreviations are masked separately from code and link targets: a rule that sees one
// cannot tell whether the sentence goes on ("etc." then a clause) or coordinates
// ("vs. Java"), so it must leave the phrase alone, while an inline code span or a link
// target after the mention is an ordinary continuation.
const ABBREV_OPEN = '\uE004';
const ABBREV_CLOSE = '\uE005';
const TOKEN_RE = new RegExp(`${OPEN}(\\d+)${CLOSE}`, 'g');
const ABBREV_RE = new RegExp(`${ABBREV_OPEN}(\\d+)${ABBREV_CLOSE}`, 'g');

/**
 * Words that join the mention to something else instead of continuing a phrase about the
 * language: "Connectors for Ballerina and Java" names two languages, while "Base package
 * for Ballerina containing types" goes on to describe the package. Coordinators are a
 * closed grammatical class, so this answers the question by grammar rather than by an open
 * list of the words we happened to think of. Case does not matter: "AND" in a heading is
 * the same word.
 */
const COORDINATORS = new Set([
  'and',
  'or',
  'nor',
  'but',
  'yet',
  'so',
  'plus',
  'as',
  'along',
  'together',
  'versus',
  'vs',
  'alongside',
  'also',
  'both',
  'either',
  'neither',
  '&',
  '+',
]);

/** The word that follows `offset`, or "" when none does. */
const nextWord = (str: string, offset: number): string => {
  const m = /^\s*([A-Za-z][A-Za-z'\u2019/+-]*|&|\+)/.exec(str.slice(offset));
  return m ? m[1] : '';
};

/**
 * True when the word after a match joins the mention to another subject. A rule that would
 * cut the phrase out declines instead, so the sentence keeps its meaning and the mention is
 * reported as residual, which is this module's contract for anything it does not recognise.
 */
/**
 * True when what follows belongs to the mention itself ("the Ballerina language", which
 * for-the-language owns) or joins it to another subject. Either way a narrower rule must
 * leave the phrase alone rather than cut part of it out.
 */
const keepsMentionWhole = (str: string, offset: number): boolean => {
  // What decides is the next WORD, not the next token: an inline code span or a link
  // target sits between the mention and the word that follows it, and the coordination
  // is often one span later ("for Ballerina `core` and Java").
  const rest = str.slice(offset).replace(/^(?:\s|\uE000\d+\uE001|\uE004\d+\uE005)+/, '');
  // A comma can introduce either another list member or a modifying clause.
  // A word ending in "ing" is not enough to tell them apart.
  if (rest.startsWith(',')) return true;
  const next = /^([A-Za-z][A-Za-z'\u2019/+-]*|&|\+)/.exec(rest);
  if (!next) return false;
  const word = next[1].toLowerCase();
  return word.split('/').some((part) => COORDINATORS.has(part)) || word === 'language';
};

/** Sentences about the language itself: dropped whole. Tested against the masked sentence. */
const SENTENCE_RULES: SentenceRule[] = [
  {
    id: 'written-in',
    example: ['Sends email. It is written in Ballerina.', 'Sends email.'],
    description:
      'a short sentence that only says it is written in Ballerina ("It is written in Ballerina.")',
    test: /^\s*(?:It|This|The\s+\w+)\s+(?:is|was)\s+(?:written|implemented|built|developed)\s+(?:in|using|with)\s+(?:the\s+)?Ballerina\b[^.]{0,30}\.?\s*$/i,
    decline: (sentence) => {
      const mention = /\bBallerina\b/i.exec(sentence);
      return mention ? keepsMentionWhole(sentence, mention.index + mention[0].length) : false;
    },
  },
  {
    id: 'about-language',
    example: ['Ballerina is an open-source language. Sends email.', 'Sends email.'],
    description: 'says what the Ballerina language or platform itself is ("Ballerina is ...")',
    // Only the boilerplate shape, where the sentence predicates a language or platform of
    // the mention. "Ballerina provides Kafka support." starts the same way but carries
    // content about the package, so it is left alone and reported as residual.
    // Two positive shapes: the sentence predicates a language or platform of the mention
    // ("Ballerina is an open-source language"), or it says what the language is in a single
    // short clause ("Ballerina is great"). A sentence that goes on to describe something
    // else ("Ballerina provides Kafka support") is left alone and reported as residual.
    test: new RegExp(
      `^[^A-Za-z]*(?:the\\s+)?Ballerina(?:\\s+(?:programming\\s+)?(?:language|platform))?\\s+` +
        `(?:is|was)\\s+(?:` +
        `(?:an?\\s+|the\\s+)?[\\w\\s-]{0,40}\\b(?:language|platform)\\b` +
        `|(?:(?!,|;)[^.!?]){1,40}` +
        `)\\s*\\.?\\s*$`,
      'i'
    ),
  },
  {
    id: 'link-to-ballerina',
    example: ['Made with [Ballerina](https://ballerina.io). Sends email.', 'Sends email.'],
    description: 'contains a link whose text is just "Ballerina" / "Ballerina docs" / ...',
    test: new RegExp(
      `\\[\\s*(?:the\\s+)?Ballerina(?:\\s+(?:programming\\s+)?` +
        `(?:language|Central|docs?|documentation|website|home\\s*page))?\\s*\\]${OPEN}`,
      'i'
    ),
    // "Connectors for [Ballerina](url) and Java." links the language as one of two
    // subjects, so the sentence is not only about the language and must not be dropped.
    decline: (sentence: string) => {
      const link = new RegExp(`\\[\\s*(?:the\\s+)?Ballerina[^\\]]*\\]${OPEN}\\d+${CLOSE}`).exec(
        sentence
      );
      return link ? keepsMentionWhole(sentence, link.index + link[0].length) : false;
    },
  },
];

const NOUNS =
  '(?:connector|module|package|library|client|extension|integration|standard library|stdlib|SDK|' +
  'program|application|app|project|code|service)s?';

// Does the text at `offset` start a sentence? After a list marker / heading, after a full stop
// on the same line, or at the start of a line that follows a paragraph break or a finished
// sentence. A line that only continues a wrapped sentence does not.
const startsSentence = (str: string, offset: number): boolean => {
  const lineStart = str.lastIndexOf('\n', offset - 1) + 1;
  const prefix = str.slice(lineStart, offset);
  if (/^[ \t]*(?:[-*+]|\d+\.|#{1,6})[ \t]+$/.test(prefix)) return true;
  if (/[.!?][ \t]+$/.test(prefix)) return true;
  if (!/^[ \t]*$/.test(prefix)) return false;
  const before = str.slice(0, lineStart);
  return (
    before === '' ||
    /\n[ \t]*\n$/.test(before) ||
    /[.!?:]\s*$/.test(before) ||
    /(?:^|\n)[ \t]*#{1,6}[ \t][^\n]*\n$/.test(before)
  );
};
const capitalise = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Phrases cut out of sentences that stay. Applied in order to the masked text. */
const REPLACE_RULES: ReplaceRule[] = [
  {
    id: 'for-the-language',
    example: ['A client for the Ballerina language.', 'A client.'],
    description: '"(for|in|with|using ...) the Ballerina language"',
    pattern:
      /(?:\s+(?:for|in|with|using|on|via|by))?\s+(?:the\s+)?Ballerina(?:\s+programming)?\s+language\b/gi,
    replace: (m: string, offset: number, str: string) =>
      keepsMentionWhole(str, offset + m.length) ? m : '',
  },
  {
    id: 'written-in-phrase',
    example: ['A HL7 client implemented in Ballerina.', 'A HL7 client.'],
    description: '"... implemented / written / built in Ballerina" at the end of a clause',
    pattern:
      /\s+(?:written|implemented|built|developed|designed)\s+(?:in|using|with)\s+(?:the\s+)?Ballerina(?=[.,;:!?)]|$)/gim,
    replace: (m: string, offset: number, str: string) =>
      keepsMentionWhole(str, offset + m.length) ? m : '',
  },
  {
    id: 'trailing-preposition',
    example: ['Connects to Zoom API from Ballerina.', 'Connects to Zoom API.'],
    description: '"... for / in / with / using / from / through Ballerina" at the end of a clause',
    // The lead is a space, or the end of a masked link target ("[API](url)from Ballerina"),
    // which has no space in front of the preposition. That placeholder is kept.
    pattern:
      /(\s+|\uE001)(?:for|in|with|using|on|via|from|through|by)\s+(?:the\s+)?Ballerina(?=[.,;:!?)]|$)/gim,
    replace: (m: string, lead: string, offset: number, str: string) => {
      if (keepsMentionWhole(str, offset + m.length)) return m;
      return lead === CLOSE ? CLOSE : '';
    },
  },
  {
    id: 'possessive',
    example: ["It uses Ballerina's HTTP client.", 'It uses HTTP client.'],
    description: '"Ballerina\'s ..."',
    pattern: /\bBallerina['’]s\s+/gi,
    replace: () => '',
  },
  {
    id: 'hyphenated-modifier',
    example: ['Uses Ballerina-based services.', 'Uses services.'],
    description: '"Ballerina-based / -native / -specific ..."',
    pattern: /\bBallerina-(?:based|native|specific|compatible|ready|powered)\s+(\S)/gi,
    // m ends with the first letter of the following word, so the word starts one
    // character earlier than the end of the match.
    replace: (m: string, next: string, offset: number, str: string) => {
      if (keepsMentionWhole(str, offset + m.length - 1)) return m;
      // At the start of a sentence "Ballerina <word>" is either a noun phrase ("Ballerina
      // records are typed") or a statement about the language ("Ballerina interoperates
      // with Java"). The noun phrase is the one where what follows the word is a form of
      // be, have or a modal; a verb followed by a preposition is the language speaking
      // about itself. Anything else is ambiguous and stays, reported as residual.
      if (startsSentence(str, offset)) {
        const word = nextWord(str, offset + m.length - 1);
        const after = str.slice(offset + m.length - 1 + word.length).trimStart();
        const nounPhrase =
          new RegExp(`^${NOUNS}$`, 'i').test(word) ||
          /^(?:are|is|was|were|has|have|can|will|may|might|must|should|would|could)\b/i.test(after);
        if (!nounPhrase) return m;
      }
      return startsSentence(str, offset) ? next.toUpperCase() : next;
    },
  },
  {
    id: 'adjective-before-name',
    example: ['The Ballerina GitHub connector.', 'The GitHub connector.'],
    description: '"Ballerina GitHub connector" -> "GitHub connector"',
    pattern: new RegExp(`\\bBallerina\\s+(?!Central\\b|Swan\\s*Lake\\b)(?=[A-Z0-9${OPEN}])`, 'g'),
    // "for Ballerina AND Java" names two subjects, unlike the adjective in "Ballerina
    // GitHub connector"; a capital letter alone does not tell the two apart.
    replace: (m: string, offset: number, str: string) =>
      keepsMentionWhole(str, offset + m.length) ? m : '',
  },
  {
    id: 'adjective-before-noun',
    example: ['Use the Ballerina module.', 'Use the module.'],
    description: '"Ballerina connector / module / package / program ..." -> "connector ..."',
    pattern: new RegExp(`\\b[Bb]allerina\\s+(${NOUNS}\\b)`, 'g'),
    replace: (_m, noun, offset, str) => (startsSentence(str, offset) ? capitalise(noun) : noun),
  },
  {
    id: 'preposition-before-word',
    example: ['Base package for Ballerina containing types.', 'Base package containing types.'],
    description:
      '"for Ballerina containing ..." -> "containing ...", but "for Ballerina and ..." is left whole',
    // A coordinator after "Ballerina" ("for Ballerina and Java", "with Ballerina plus Java",
    // "for Ballerina AND Java") joins two subjects rather than continuing the sentence, so
    // cutting the phrase out would strand the preposition and change the meaning. Those are
    // left whole for the residual report.
    pattern:
      /\s+(?:for|in|with|using|on|via|from)\s+(?:the\s+)?Ballerina\s+(?=(?!language\b)[a-z])/g,
    replace: (m: string, offset: number, str: string) => {
      if (keepsMentionWhole(str, offset + m.length)) return m;
      // Cut only where a positive rule says the phrase is boilerplate: a participle
      // ("for Ballerina containing data types") or one of the module's nouns continues
      // it. "in Ballerina in addition to Java" starts another prepositional phrase, so it
      // stays and is reported as residual.
      const word = nextWord(str, offset + m.length);
      const continues = /(?:ing|ed)$/.test(word) || new RegExp(`^${NOUNS}$`, 'i').test(word);
      return continues ? ' ' : m;
    },
  },
  {
    id: 'adjective-generic',
    example: ['Convert into native Ballerina records.', 'Convert into native records.'],
    description:
      'any other "Ballerina <word>" ("Ballerina records", "a Ballerina job") -> "<word>"',
    pattern: new RegExp(
      `\\b[Bb]allerina\\s+(?!(?:Central|Swan|and|or|is|are|was|were|can|will|to|for|in|with|as|by|the|a|an|on|of|from|at|but|that|which)\\b)([A-Za-z])`,
      'g'
    ),
    // m ends with the first letter of the following word, so the word starts one
    // character earlier than the end of the match.
    replace: (m: string, next: string, offset: number, str: string) => {
      if (keepsMentionWhole(str, offset + m.length - 1)) return m;
      // At the start of a sentence "Ballerina <word>" is either a noun phrase ("Ballerina
      // records are typed") or a statement about the language ("Ballerina interoperates
      // with Java"). The noun phrase is the one where what follows the word is a form of
      // be, have or a modal; a verb followed by a preposition is the language speaking
      // about itself. Anything else is ambiguous and stays, reported as residual.
      if (startsSentence(str, offset)) {
        const word = nextWord(str, offset + m.length - 1);
        const after = str.slice(offset + m.length - 1 + word.length).trimStart();
        const nounPhrase =
          new RegExp(`^${NOUNS}$`, 'i').test(word) ||
          /^(?:are|is|was|were|has|have|can|will|may|might|must|should|would|could)\b/i.test(after);
        if (!nounPhrase) return m;
      }
      return startsSentence(str, offset) ? next.toUpperCase() : next;
    },
  },
];

/**
 * Rules that run first, on the raw text (fenced code blocks set aside), because they rewrite
 * links, which the later stages protect.
 */
const PRE_RULES: ReplaceRule[] = [
  {
    id: 'link-after-using',
    example: [
      'Access data via the JDBC API using [Ballerina](https://ballerina.io/).',
      'Access data via the JDBC API.',
    ],
    description: '"... API using [Ballerina](url)." -> "... API." (drops the phrase)',
    pattern:
      /\s+using\s+\[\s*(?:the\s+)?Ballerina(?:\s+(?:programming\s+)?language)?\s*\]\([^)\n]*\)(?=[.,;:!?)]|\s*$)/gim,
    replace: (m: string, offset: number, str: string) =>
      keepsMentionWhole(str, offset + m.length) ? m : '',
  },
  {
    id: 'link-before-word',
    example: [
      'It is a [Ballerina](https://ballerina.io/) connector for Zoom.',
      'It is a connector for Zoom.',
    ],
    description: '"a [Ballerina](url) connector for X" -> "a connector for X" (drops the link)',
    pattern:
      /\[\s*(?:the\s+)?Ballerina(?:\s+Swan\s*Lake)?(?:\s+(?:programming\s+)?language)?\s*\]\([^)\n]*\)\s*(?=[A-Za-z`[])/gi,
    // "[Ballerina](url) and Java" is a coordinated subject too: dropping the link would
    // leave "Connectors for and Java".
    replace: (m: string, offset: number, str: string) =>
      keepsMentionWhole(str, offset + m.length) ? m : '',
  },
  // The two rules below rewrite a sentence that starts with a package identifier in code
  // ("The `ballerinax/zoom` is a connector ..."). They only touch the start of a sentence, so
  // identifiers anywhere else (install lines, links, code) are left alone.
  {
    id: 'identifier-is-a',
    example: ['The `ballerinax/zoom` is a connector for Zoom.', 'A connector for Zoom.'],
    description:
      '"The `ballerinax/x` is a connector ..." at the start of a sentence -> "A connector ..."',
    pattern: /\b[Tt]he\s+`ballerinax?\/[\w.-]+`\s+(?:is|are)\s+(an?)\s+/g,
    replace: (m: string, article: string, offset: number, str: string) =>
      startsSentence(str, offset) ? `${capitalise(article)} ` : m,
  },
  {
    id: 'identifier-package',
    example: ['The `ballerinax/zoom` package offers a client.', 'This package offers a client.'],
    description:
      '"The `ballerinax/x` package / module / connector ..." -> "This package / module / connector ..."',
    pattern:
      /\b[Tt]he\s+`ballerinax?\/[\w.-]+`\s+(package|module|connector|library|client|SDK|extension)\b/g,
    replace: (m: string, noun: string, offset: number, str: string) =>
      startsSentence(str, offset) ? `This ${noun}` : m,
  },
];

export const RULE_IDS = [...PRE_RULES, ...SENTENCE_RULES, ...REPLACE_RULES].map((r) => r.id);

function maskProtected(text: string): { masked: string; store: string[] } {
  const store: string[] = [];
  const keep = (m: string): string => {
    store.push(m);
    return `${OPEN}${store.length - 1}${CLOSE}`;
  };
  const masked = text
    .replace(/```[\s\S]*?```/g, keep)
    .replace(/`[^`\n]+`/g, keep)
    .replace(/\]\([^)\n]*\)/g, (m: string) => `]${keep(m.slice(1))}`)
    .replace(/<[^>\n]+>/g, keep)
    .replace(/https?:\/\/[^\s<>)\]]+/g, keep)
    // Only the full stop is masked: the sentence splitter must not see it, but the
    // rules still need to read the word ("vs." is a coordinator, "etc." is not).
    .replace(/\b((?:e\.g|i\.e|etc|vs))\./gi, (_m: string, word: string) => `${word}${keep('.')}`)
    .replace(/^[ \t]*\|.*$/gm, keep);
  return { masked, store };
}

const restore = (text: string, store: string[]): string =>
  text
    .replace(TOKEN_RE, (_m: string, i: string) => store[Number(i)])
    .replace(ABBREV_RE, (_m: string, i: string) => store[Number(i)]);

const contextAround = (str: string, index: number, length: number, store: string[]): string =>
  restore(str.slice(Math.max(0, index - 40), index + length + 40), store)
    .replace(/\s+/g, ' ')
    .trim();

/** Mentions that are kept on purpose: package identifiers in inline code, and URLs. */
function findKeptMentions(text: string): KeptMention[] {
  const kept: KeptMention[] = [];
  for (const m of text.matchAll(/`[^`\n]*ballerina[^`\n]*`/gi)) {
    kept.push({ kind: 'inline-code', match: m[0] });
  }
  for (const m of text.matchAll(/https?:\/\/[^\s<>)\]]*ballerina[^\s<>)\]]*/gi)) {
    kept.push({ kind: 'url', match: m[0] });
  }
  return kept;
}

function dropSentences(
  masked: string,
  store: string[],
  disabled: Set<string>,
  removed: RemovedMention[]
): string {
  const rules = SENTENCE_RULES.filter((r) => !disabled.has(r.id));
  const lines = masked.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    if (!/ballerina|swan\s*lake|\bbal\s/i.test(line)) {
      out.push(line);
      continue;
    }
    const m = line.match(/^([ \t]*(?:(?:[-*+]|\d+\.)[ \t]+|#{1,6}[ \t]+)?)([\s\S]*)$/);
    if (!m) {
      out.push(line);
      continue;
    }
    const prefix = m[1];
    const sentences = m[2].replace(/([.!?]+)(\s+)/g, '$1$2\u0001').split('\u0001');
    const kept: string[] = [];
    for (const sentence of sentences) {
      const rule = rules.find((r) => r.test.test(sentence) && !(r.decline && r.decline(sentence)));
      if (rule) {
        removed.push({
          rule: rule.id,
          kind: 'sentence',
          match: restore(sentence, store).trim(),
          context: restore(line, store).trim(),
        });
      } else {
        kept.push(sentence);
      }
    }
    if (kept.length === sentences.length) {
      out.push(line);
      continue;
    }
    const rest = kept.join('').trim();
    if (rest) out.push(prefix + rest);
    // else: every sentence on the line was about the language, so the line goes.
  }
  return out.join('\n');
}

function applyRules(
  text: string,
  rules: ReplaceRule[],
  store: string[],
  disabled: Set<string>,
  removed: RemovedMention[]
): string {
  let out = text;
  for (const rule of rules) {
    if (disabled.has(rule.id)) continue;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    out = out.replace(rule.pattern, (...args: any[]) => {
      const replacement = rule.replace(...args);
      if (replacement === args[0]) return replacement; // rule declined this match
      // args = [match, ...groups, offset, whole string]
      const offset = args[args.length - 2];
      const whole = args[args.length - 1];
      removed.push({
        rule: rule.id,
        kind: 'phrase',
        match: restore(args[0], store).trim(),
        context: contextAround(whole, offset, args[0].length, store),
      });
      return replacement;
    });
  }
  return out;
}

/** Analyse and clean one overview or summary. */
export function analyzeBallerinaMentions(
  markdown: string,
  options: MentionOptions = {}
): MentionAnalysis {
  const input = typeof markdown === 'string' ? markdown : '';
  const disabled = new Set(options.disable || []);
  const result: MentionAnalysis = {
    text: input,
    found: /ballerina/i.test(input),
    removed: [],
    kept: [],
    residual: [],
  };
  if (!result.found) return result;

  // 1. rewrite links and identifiers on the raw text (fenced code set aside)
  const fences: string[] = [];
  const withoutFences = input.replace(/```[\s\S]*?```/g, (m: string) => {
    fences.push(m);
    return `\uE002${fences.length - 1}\uE003`;
  });
  const pre = applyRules(withoutFences, PRE_RULES, [], disabled, result.removed);

  // 2. protect, drop language-only sentences, rewrite phrases
  const { masked, store } = maskProtected(pre);
  let working = dropSentences(masked, store, disabled, result.removed);
  working = applyRules(working, REPLACE_RULES, store, disabled, result.removed);

  working = working
    .replace(/(\S)[ \t]{2,}/g, '$1 ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  for (const m of working.matchAll(/ballerinax?\b/gi)) {
    const index = m.index ?? 0;
    const after = working.slice(index + m[0].length, index + m[0].length + 40);
    result.residual.push({
      kind: /^\/[\w.-]+/.test(after) ? 'identifier-in-prose' : 'prose',
      match: m[0],
      context: contextAround(working, index, m[0].length, store),
    });
  }

  result.text = restore(working, store).replace(
    /\uE002(\d+)\uE003/g,
    (_m: string, i: string) => fences[Number(i)]
  );
  result.kept = findKeptMentions(result.text);
  return result;
}

/** The text the store should show: the overview or summary with Ballerina mentions removed. */
export function stripBallerinaMentions(markdown: string, options?: MentionOptions): string {
  return analyzeBallerinaMentions(markdown, options).text;
}

/** Every rule, in the order it runs. */
export const ALL_RULES = [...PRE_RULES, ...SENTENCE_RULES, ...REPLACE_RULES];
