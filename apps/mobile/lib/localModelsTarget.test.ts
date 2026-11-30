import { describe, expect, it } from 'vitest';
import { deletePickerNote, enableFirstNote, pickerAudience, pickerStatusText, targetOffers, targetTitle } from './localModelsTarget';

describe('what a machine’s model screen offers', () => {
  it('offers the host everything', () => {
    expect(targetOffers('host')).toEqual({ customRuntimes: true, extraOptions: true, hfToken: true, contextStages: true });
  });

  it('offers a device nothing it refuses from the host, and no context stages', () => {
    expect(targetOffers('device')).toEqual({ customRuntimes: false, extraOptions: false, hfToken: false, contextStages: false });
  });
});

describe('the screen’s title', () => {
  it('names the host screen', () => {
    expect(targetTitle('host', null)).toBe('Host Models');
  });

  it('names a device from the owner’s own list, and says "your device" until it has loaded', () => {
    expect(targetTitle('device', { name: 'Studio Mac', shared: false })).toBe('Models on Studio Mac');
    expect(targetTitle('device', null)).toBe('Models on your device');
  });
});

describe('whose picker a model is in', () => {
  it('is everyone’s on the host', () => {
    expect(pickerAudience('host', null)).toBe('everyone');
    expect(pickerStatusText('everyone', true)).toBe('In everyone’s picker');
    expect(pickerStatusText('everyone', false)).toBe('Not offered to users');
    expect(deletePickerNote('everyone')).toBe('everyone’s model picker');
    expect(enableFirstNote('everyone')).toBe('Enable it for everyone first.');
  });

  it('is the owner’s alone on a device they have not shared', () => {
    expect(pickerAudience('device', { name: 'Mac', shared: false })).toBe('owner');
    expect(pickerStatusText('owner', true)).toBe('In your picker');
    expect(pickerStatusText('owner', false)).toBe('Not in your picker');
    expect(deletePickerNote('owner')).toBe('your model picker');
    expect(enableFirstNote('owner')).toBe('Switch it on first.');
  });

  it('is everyone’s on a shared device', () => {
    expect(pickerAudience('device', { name: 'Mac', shared: true })).toBe('everyone');
  });

  it('claims no more than the owner’s own while the device list has not loaded', () => {
    expect(pickerAudience('device', null)).toBe('owner');
  });
});
