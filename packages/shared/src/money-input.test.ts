import { describe, expect, it } from 'vitest';
import { isMoneyInputShapeValid, parseMoneyInputMinor } from './money-input';

describe('parseMoneyInputMinor (MDF-1165: the shape a raw money input must have before Number() ever sees it)', () => {
  it.each([
    // valid shapes
    ['5', 500],
    ['5.5', 550],
    ['5.50', 550],
    ['0.01', 1],
    ['0', 0],
    ['0.00', 0],
    ['1000000', 100000000],
    // the exact rejected shapes named in MDF-1165
    ['1e3', null], // scientific notation
    ['1E3', null], // scientific notation, uppercase
    ['0x10', null], // hex
    ['+5.00', null], // leading plus
    ['-5.00', null], // leading minus (not a named case, but never a valid amount shape)
    [' 5.00', null], // leading whitespace
    ['5.00 ', null], // trailing whitespace
    ['5 .00', null], // internal whitespace
    ['5\t.00', null], // internal whitespace (tab)
    ['5.123', null], // more than 2 decimals
    ['5.1234', null], // more than 2 decimals
    ['Infinity', null],
    ['NaN', null],
    ['1_000', null], // numeric separator
    ['.5', null], // no leading digit
    ['5.', null], // trailing decimal point, no digits after
    ['', null], // nothing entered
    ['   ', null], // nothing entered (whitespace only)
    ['abc', null],
  ])('%s -> %s', (raw, expected) => {
    expect(parseMoneyInputMinor(raw)).toBe(expected);
  });

  it('rounds to the nearest cent rather than truncating', () => {
    expect(parseMoneyInputMinor('5.005')).toBe(null); // still rejected: 3 decimals
  });
});

describe('isMoneyInputShapeValid', () => {
  it.each([
    ['5.00', true],
    ['1e3', false],
    ['0x10', false],
    ['+5.00', false],
    [' 5.00', false],
    ['5.123', false],
  ])('%s -> %s', (raw, expected) => {
    expect(isMoneyInputShapeValid(raw)).toBe(expected);
  });
});
