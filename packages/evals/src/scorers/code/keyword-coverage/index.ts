import { createScorer } from '@mastra/core/evals';
import keyword_extractor from 'keyword-extractor';
import { getTextContentFromMastraDBMessage } from '../../utils';
import { getInputText, getStepOutputText, isAgentRun } from '../step-text';

const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu;

// Fixed locale so scores don't depend on the machine's default locale, matching the completeness scorer.
const wordSegmenter = new Intl.Segmenter('en', { granularity: 'word' });

// Particles and function words that would otherwise match unrelated CJK sentences.
const CJK_STOP_WORDS = new Set([
  // Japanese
  'の',
  'は',
  'が',
  'を',
  'に',
  'で',
  'と',
  'も',
  'か',
  'へ',
  'や',
  'ね',
  'よ',
  'な',
  'て',
  'だ',
  'です',
  'ます',
  'でした',
  'ました',
  'など',
  'から',
  'まで',
  'より',
  'する',
  'した',
  'して',
  'あり',
  'ある',
  'いる',
  'しま',
  // Chinese
  '的',
  '了',
  '和',
  '是',
  '在',
  '有',
  '我',
  '你',
  '他',
  '她',
  '它',
  '们',
  '这',
  '那',
  '就',
  '都',
  '也',
  '很',
  '还',
  '要',
  '会',
  '对',
  '把',
  '被',
  '给',
  '让',
  '从',
  '到',
  '与',
  '及',
  '或',
  '而',
  '但',
  '并',
  '且',
  '之',
  '其',
  '什么',
  '怎么',
  '如何',
  '哪些',
  '哪个',
  '可以',
  '能',
  '吗',
  '呢',
  '吧',
  '啊',
  '呀',
]);

function extractWhitespaceKeywords(text: string): string[] {
  return keyword_extractor.extract(text, {
    language: 'english',
    remove_digits: true,
    return_changed_case: true,
    remove_duplicates: true,
  });
}

function extractKeywords(text: string): string[] {
  const keywords: string[] = [];
  let lastIndex = 0;

  // CJK text has no spaces between words, so keyword-extractor would keep a whole
  // sentence as one keyword. Segment those runs with Intl.Segmenter and leave the
  // rest on keyword-extractor so other languages keep their existing behavior.
  for (const match of text.matchAll(CJK_RUN)) {
    const index = match.index ?? 0;
    const before = text.slice(lastIndex, index);
    if (/\p{L}/u.test(before)) keywords.push(...extractWhitespaceKeywords(before));

    for (const part of wordSegmenter.segment(match[0])) {
      const keyword = part.segment.toLowerCase();
      if (!CJK_STOP_WORDS.has(keyword)) keywords.push(keyword);
    }

    lastIndex = index + match[0].length;
  }

  const rest = text.slice(lastIndex);
  if (/\p{L}/u.test(rest)) keywords.push(...extractWhitespaceKeywords(rest));

  return [...new Set(keywords)];
}

export function createKeywordCoverageScorer() {
  return createScorer({
    id: 'keyword-coverage-scorer',
    name: 'Keyword Coverage Scorer',
    description:
      'Leverage the nlp method from "compromise" to extract elements from the input and output and calculate the coverage.',
    type: 'agent',
  })
    .preprocess(async ({ run }) => {
      const agentRun = isAgentRun(run);
      const input = getInputText(run.input);
      const output = agentRun
        ? run.output.map(i => getTextContentFromMastraDBMessage(i)).join(', ')
        : getStepOutputText(run.output);

      if (!input && !output) {
        return {
          result: {
            referenceKeywords: new Set<string>(),
            responseKeywords: new Set<string>(),
          },
        };
      }

      const referenceKeywords = new Set(extractKeywords(input));
      const responseKeywords = new Set(extractKeywords(output));
      return {
        referenceKeywords,
        responseKeywords,
      };
    })
    .analyze(async ({ results }) => {
      if (
        !results.preprocessStepResult?.referenceKeywords?.size &&
        !results.preprocessStepResult?.responseKeywords?.size
      ) {
        return {
          totalKeywordsLength: 0,
          matchedKeywordsLength: 0,
        };
      }

      const matchedKeywords = [...results.preprocessStepResult?.referenceKeywords].filter(k =>
        results.preprocessStepResult?.responseKeywords?.has(k),
      );

      return {
        totalKeywordsLength: Array.from(results.preprocessStepResult?.referenceKeywords).length ?? 0,
        matchedKeywordsLength: matchedKeywords.length ?? 0,
      };
    })
    .generateScore(({ results }) => {
      if (!results.analyzeStepResult?.totalKeywordsLength) {
        return 1;
      }

      const totalKeywords = results.analyzeStepResult?.totalKeywordsLength!;
      const matchedKeywords = results.analyzeStepResult?.matchedKeywordsLength!;
      return totalKeywords > 0 ? matchedKeywords / totalKeywords : 0;
    });
}
