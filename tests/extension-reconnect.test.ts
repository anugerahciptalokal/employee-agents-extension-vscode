import { describe, expect, it } from 'vitest';
import {
  computeReconnectDelayMs,
  hasExtensionUpdateIndicator,
  isTransientHttpStatus
} from '../src/client';

describe('extension reconnect helpers', () => {
  it('classifies deploy/restart HTTP statuses (5xx, 408, 429, network error) as transient', () => {
    expect(isTransientHttpStatus(undefined)).toBe(true);
    expect(isTransientHttpStatus(500)).toBe(true);
    expect(isTransientHttpStatus(502)).toBe(true);
    expect(isTransientHttpStatus(503)).toBe(true);
    expect(isTransientHttpStatus(504)).toBe(true);
    expect(isTransientHttpStatus(408)).toBe(true);
    expect(isTransientHttpStatus(429)).toBe(true);

    expect(isTransientHttpStatus(401)).toBe(false);
    expect(isTransientHttpStatus(403)).toBe(false);
    expect(isTransientHttpStatus(404)).toBe(false);
  });

  it('computes bounded exponential backoff for WebSocket reconnects', () => {
    expect(computeReconnectDelayMs(0)).toBe(2000);
    expect(computeReconnectDelayMs(1)).toBe(4000);
    expect(computeReconnectDelayMs(2)).toBe(8000);
    expect(computeReconnectDelayMs(3)).toBe(15000);
    expect(computeReconnectDelayMs(10)).toBe(15000);
    expect(computeReconnectDelayMs(-1)).toBe(2000);
  });

  it('keeps update indicator active when an update is available or reload is pending', () => {
    expect(hasExtensionUpdateIndicator({ availableVersion: null, installedNeedsReload: false })).toBe(false);
    expect(hasExtensionUpdateIndicator({ availableVersion: '0.1.26', installedNeedsReload: false })).toBe(true);
    expect(hasExtensionUpdateIndicator({ availableVersion: null, installedNeedsReload: true })).toBe(true);
    expect(hasExtensionUpdateIndicator({ availableVersion: '  ', installedNeedsReload: false })).toBe(false);
  });
});
