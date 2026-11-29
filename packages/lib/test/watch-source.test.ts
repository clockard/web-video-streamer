import { describe, expect, it } from 'vitest';
import { parseStatusMessage } from '../src/watch-source';

describe('parseStatusMessage', () => {
  it('reads the connected flag of status messages', () => {
    expect(parseStatusMessage('{"type":"status","connected":true}')).toBe(true);
    expect(parseStatusMessage('{"type":"status","connected":false}')).toBe(false);
    expect(parseStatusMessage('{"type":"status"}')).toBe(false);
  });

  it('ignores other and malformed messages', () => {
    expect(parseStatusMessage('{"ok":true}')).toBeUndefined();
    expect(parseStatusMessage('not json')).toBeUndefined();
  });
});
