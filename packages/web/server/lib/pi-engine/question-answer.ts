import type { JsonObject } from '../shared/json-values.js';
import { asNonEmptyString, isBoolean, isNumber, isString } from '../shared/object-guards.js';

interface QuestionAnswerResult {
  text: string;
  details: JsonObject;
}

export const buildQuestionAnswer = (
  fields: ReadonlyArray<JsonObject>,
  questionTexts: ReadonlyArray<string>,
  answer: JsonObject,
): QuestionAnswerResult => {
  const recorded = Array.isArray(answer.answers) ? answer.answers : null;
  const answers: string[][] = fields.map((field, index) => {
    const recordedAnswer = recorded?.[index];
    if (Array.isArray(recordedAnswer)) {
      return recordedAnswer.filter(isString);
    }
    const key = asNonEmptyString(field.key) ?? '';
    const value = answer[key];
    if (Array.isArray(value)) return value.filter(isString);
    if (isString(value) && value) return [value];
    if (isNumber(value) || isBoolean(value)) return [String(value)];
    return [];
  });
  const pairs = questionTexts
    .map((question, index) => `"${question.replaceAll('"', '\\"')}"="${(answers[index] ?? []).join(', ').replaceAll('"', '\\"')}"`)
    .join(', ');
  return {
    text: `User has answered your questions: ${pairs}. You can now continue with the user's answers in mind.`,
    details: { answers },
  };
};
