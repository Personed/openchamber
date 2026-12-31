import { describe, expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { Radio } from './radio';

describe('Radio', () => {
  // The mobile touch-target floor exempts choice controls by role; a radio that
  // can be unselected has no radio role and is exempted by this class instead.
  test('names itself as a choice radio with and without the radio role', () => {
    for (const deselectable of [false, true]) {
      const markup = renderToStaticMarkup(<Radio checked={false} onChange={() => {}} deselectable={deselectable} />);
      expect(markup.includes('oc-choice-radio')).toBe(true);
      expect(markup.includes('role="radio"')).toBe(!deselectable);
    }
  });

  test('presentational mark renders no nested button', () => {
    const markup = renderToStaticMarkup(<Radio checked onChange={() => {}} deselectable presentational />);
    expect(markup.includes('<button')).toBe(false);
    expect(markup.includes('data-choice-mark')).toBe(true);
  });
});
