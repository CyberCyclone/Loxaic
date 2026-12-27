import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '@loxaic/api-client';
import type { ModelThinking } from '@loxaic/types';
import { defaultModelLabel, effortView, reviewerModelName, reviewerModels } from './reviewerChoice';

const model = (over: Partial<ModelInfo>): ModelInfo => ({ id: 'm', display_name: 'Model M', location: 'server', ...over }) as ModelInfo;
const graded: ModelThinking = { levels: ['None', 'Low', 'High'], toggle: false, dialect: 'llama', wire: {} };
/** A model that cannot be told not to think. */
const noOff: ModelThinking = { levels: ['Low', 'Medium', 'High'], toggle: false, dialect: 'llama', wire: {} };
const toggle: ModelThinking = { levels: ['None', 'Medium'], toggle: true, dialect: 'llama', wire: {} };
const labels = (v: { chips: { label: string }[] }) => v.chips.map((c) => c.label);

describe('reviewerModels', () => {
  const host = model({ id: 'host' });
  const mine = model({ id: 'mine', location: 'device', device_instance_id: 'i' });
  const theirs = model({ id: 'theirs', location: 'device' });
  const cloud = model({ id: 'cloud', location: 'remote' });

  it("offers a person their own devices, never someone else's", () => {
    expect(reviewerModels([host, mine, theirs, cloud], 'person').map((m) => m.id)).toEqual(['host', 'mine', 'cloud']);
  });

  it("offers no device at all for the server's own default", () => {
    expect(reviewerModels([host, mine, theirs, cloud], 'server').map((m) => m.id)).toEqual(['host', 'cloud']);
  });
});

describe('naming the model', () => {
  it('uses the listed name, and never shows the internal prefix of one that has gone', () => {
    expect(reviewerModelName('m', [model({})])).toBe('Model M');
    expect(reviewerModelName('casey-pc::qwen4', [])).toBe('qwen4');
  });

  it('says what no choice means', () => {
    expect(defaultModelLabel(null, [])).toBe("The run's own model");
    expect(defaultModelLabel(undefined, [])).toBe("The run's own model");
    expect(defaultModelLabel('m', [model({})])).toBe('Server default (Model M)');
  });
});

describe('effortView', () => {
  it('names the lowest the model has, once', () => {
    expect(labels(effortView({ effort: null, thinking: graded }))).toEqual(['Lowest (Off)', 'Low', 'High']);
    expect(labels(effortView({ effort: null, thinking: noOff }))).toEqual(['Lowest (Low)', 'Medium', 'High']);
    expect(labels(effortView({ effort: null, thinking: toggle }))).toEqual(['Lowest (Off)', 'On']);
  });

  it('shows the level really used, clamped to the model', () => {
    expect(effortView({ effort: 'Max', thinking: graded }).value).toBe('High');
    expect(effortView({ effort: 'High', thinking: toggle }).value).toBe('Medium');
    // Off, on a model that has none, is its lowest: the default chip.
    expect(effortView({ effort: 'None', thinking: noOff }).value).toBeNull();
    expect(effortView({ effort: null, thinking: graded }).value).toBeNull();
  });

  it('offers every level when which model it will be is not known', () => {
    const view = effortView({ effort: 'High', thinking: undefined });
    expect(labels(view)).toEqual(['Lowest', 'Minimal', 'Low', 'Medium', 'High', 'Xhigh', 'Max']);
    expect(view.value).toBe('High');
    expect(view.help).toContain('nearest');
  });

  it("keeps the lowest as a choice of its own beside the server's default", () => {
    const view = effortView({ effort: null, thinking: graded, serverEffort: 'High' });
    expect(labels(view)).toEqual(['Server default (High)', 'Off', 'Low', 'High']);
    expect(view.value).toBeNull();
    expect(effortView({ effort: 'None', thinking: graded, serverEffort: 'High' }).value).toBe('None');
  });

  it('offers nothing for a model that takes no level, and says so', () => {
    expect(effortView({ effort: 'High', thinking: null })).toEqual({ chips: [], value: null, help: "This model doesn't take a thinking level" });
  });
});
