import { describe, expect, it } from 'vitest';
import { sendConcurrency } from './campaigns';

describe('sendConcurrency', () => {
  it('keeps enough calls in flight to reach the number speed, capped at 32', () => {
    expect(sendConcurrency(1)).toBe(1);
    expect(sendConcurrency(20)).toBe(5);
    expect(sendConcurrency(80)).toBe(20);
    expect(sendConcurrency(1000)).toBe(32);
  });
});
