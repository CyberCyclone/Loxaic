import { describe, expect, it } from 'vitest';
import {
  checkedBy,
  effectNote,
  notReadNote,
  permissionBadge,
  permissionBarView,
  permissionCheckNote,
  permissionEffect,
  recommendView,
  riskView,
  runModeNote,
  scriptViews,
  scriptsNote,
  servesNote,
  splitMcpTool,
  unsureNote,
} from './permissionBar';
import type { PermissionCheckScript } from '@loxaic/api-client';

const ME = 'user-me';

describe('splitMcpTool', () => {
  it('splits a namespaced MCP tool and leaves a builtin alone', () => {
    expect(splitMcpTool('github__create_issue')).toEqual({ server: 'github', tool: 'create_issue' });
    expect(splitMcpTool('fs_write')).toBeNull();
    expect(splitMcpTool('__odd')).toBeNull();
  });
});

describe('permissionBarView', () => {
  it('offers Allow always to the run\'s sender, with Allow once filled, in a manual run', () => {
    for (const tool of ['fs_write', 'github__create_issue']) {
      const view = permissionBarView({ tool, mode: 'manual', granterUserId: ME }, ME);
      expect(view).toMatchObject({ canAllowAlways: true, primary: 'once', note: null });
    }
  });

  it('fills Allow always and says why, for an MCP tool in an auto run', () => {
    const view = permissionBarView({ tool: 'github__create_issue', mode: 'auto', granterUserId: ME }, ME);
    expect(view.canAllowAlways).toBe(true);
    expect(view.primary).toBe('always');
    expect(view.note).toContain('create_issue from github');
    expect(view.note).toContain('every conversation and mode');
  });

  it('offers no standing grant to someone who did not send the run', () => {
    for (const mode of ['manual', 'auto'] as const) {
      const view = permissionBarView({ tool: 'github__create_issue', mode, granterUserId: 'the-owner' }, ME);
      expect(view).toMatchObject({ canAllowAlways: false, primary: 'once', note: null });
    }
  });

  it('offers none against a server that does not say whose grant it is', () => {
    expect(permissionBarView({ tool: 'github__create_issue' }, ME)).toMatchObject({
      canAllowAlways: false,
      primary: 'once',
      note: null,
    });
    // Nor when this device does not know who is signed in.
    expect(permissionBarView({ tool: 'fs_write', mode: 'manual', granterUserId: ME }, null).canAllowAlways).toBe(false);
  });

  it('offers none for a fetch or write the permission check sent: it approves that one call', () => {
    const check = { by: 'classifier' as const, outcome: 'ask' as const };
    for (const tool of ['web_fetch', 'fs_write', 'fs_edit']) {
      expect(permissionBarView({ tool, mode: 'auto', granterUserId: ME, check }, ME).canAllowAlways).toBe(false);
    }
    // The same tool asking in manual mode, with no check, still offers it.
    expect(permissionBarView({ tool: 'web_fetch', mode: 'manual', granterUserId: ME }, ME).canAllowAlways).toBe(true);
  });
});

describe('bash approvals', () => {
  it('offers Allow always only with the server-proposed rules, and names them', () => {
    const view = permissionBarView({ tool: 'bash', mode: 'manual', granterUserId: ME, rules: ['gh pr create *'] }, ME);
    expect(view).toMatchObject({ canAllowAlways: true, alwaysLabel: 'Always allow `gh pr create *`', checkNote: null });
    expect(permissionBarView({ tool: 'bash', mode: 'manual', granterUserId: ME, rules: ['make *', 'npm test *'] }, ME).alwaysLabel).toBe(
      'Always allow `make *` and `npm test *`',
    );
  });

  it('offers no standing grant for the whole tool: no rules, no Allow always', () => {
    for (const rules of [undefined, []]) {
      expect(permissionBarView({ tool: 'bash', mode: 'manual', granterUserId: ME, rules }, ME)).toMatchObject({
        canAllowAlways: false,
        alwaysLabel: null,
      });
    }
  });

  it('says in an auto run that a rule informs the check, and promises nothing in a manual one', () => {
    const view = (mode: 'manual' | 'auto', viewer = ME) =>
      permissionBarView({ tool: 'bash', mode, granterUserId: ME, rules: ['make *'] }, viewer);
    expect(view('auto').note).toContain('can still ask');
    expect(view('manual').note).toBeNull();
    expect(view('auto', 'someone-else').note).toBeNull();
  });

  it('says why the command rules ask, unless the check has its own reason', () => {
    const askReason = 'Your rule `gh *` allows this command, but not where it redirects.';
    expect(permissionBarView({ tool: 'bash', mode: 'manual', askReason }, ME).askNote).toBe(askReason);
    expect(permissionBarView({ tool: 'bash', mode: 'manual', askReason: ' ' }, ME).askNote).toBeNull();
    expect(permissionBarView({ tool: 'bash', mode: 'manual' }, ME).askNote).toBeNull();
    const check = { by: 'classifier' as const, outcome: 'ask' as const };
    expect(permissionBarView({ tool: 'bash', mode: 'auto', askReason, check }, ME)).toMatchObject({
      askNote: null,
      checkNote: expect.stringContaining('permission check') as string,
    });
  });

  it('offers it to nobody but the granter', () => {
    expect(permissionBarView({ tool: 'bash', granterUserId: 'other', rules: ['make *'] }, ME).canAllowAlways).toBe(false);
  });

  it('says why auto mode is asking', () => {
    const note = (check: Parameters<typeof permissionCheckNote>[0]) => permissionCheckNote(check);
    expect(note({ by: 'classifier', outcome: 'ask', reason: 'It pushes.' })).toBe("Auto mode's permission check asked you: It pushes.");
    // A high risk asks over the check's own ALLOW: the rule first, and the
    // check's reason shown as the check's, never hidden.
    expect(note({ by: 'classifier', outcome: 'ask', risk: 'high', reason: 'Looks fine.' })).toBe(
      "High risk: auto mode always asks you. The check's reason: Looks fine.",
    );
    expect(note({ by: 'classifier', outcome: 'ask', risk: 'high' })).toBe('High risk: auto mode always asks you.');
    expect(note({ by: 'classifier', outcome: 'ask', risk: 'medium', reason: 'It pushes.' })).toContain('It pushes.');
    // Asked after calls it sent back to the agent: says how many.
    expect(note({ by: 'classifier', outcome: 'ask', risk: 'medium', reason: 'It pushes.', refusals: 2 })).toBe(
      "Auto mode's permission check asked you: It pushes. It had already sent 2 of the agent's calls back to it.",
    );
    // No answer: says why, and that there is no recommendation.
    expect(note({ by: 'classifier', outcome: 'timeout', reason: 'It gave no answer within 90 s.' })).toBe(
      "Auto mode's permission check took too long, so it is asking you, with no recommendation. It gave no answer within 90 s.",
    );
    expect(note({ by: 'classifier', outcome: 'cancelled' })).toBe(
      "Auto mode's permission check was stopped, so it is asking you, with no recommendation.",
    );
    expect(note({ by: 'classifier', outcome: 'unparseable', reason: 'It was asked twice, and last replied: “ALLOW”' })).toBe(
      "Auto mode's permission check gave an answer that couldn't be read, so it is asking you, with no recommendation. It was asked twice, and last replied: “ALLOW”",
    );
    expect(note({ by: 'classifier', outcome: 'error', reason: 'Not sent to their device.' })).toContain('could not run');
    expect(note(undefined)).toBeNull();
    expect(permissionBarView({ tool: 'fs_write', check: { by: 'classifier', outcome: 'ask' } }, ME).checkNote).toContain('asking you');
  });

  it('names the asking run’s mode when the selector says another (#311), and keeps the check line', () => {
    const view = permissionBarView(
      { tool: 'bash', mode: 'manual', granterUserId: ME, check: { by: 'classifier', outcome: 'ask' } },
      ME,
      'planning',
    );
    expect(view.modeNote).toBe('This run is in Manual mode. Planning applies from your next message.');
    expect(view.checkNote).toContain('asking you');
    expect(permissionBarView({ tool: 'github__create_issue', mode: 'auto', granterUserId: ME }, ME, 'manual').modeNote).toBe(
      'This run is in Auto mode. Manual applies from your next message.',
    );
  });

  it('says nothing about the mode when the two agree, or either is unknown', () => {
    expect(permissionBarView({ tool: 'bash', mode: 'auto' }, ME, 'auto').modeNote).toBeNull();
    // An older server, which names no mode: never guessed from the selector.
    expect(permissionBarView({ tool: 'bash' }, ME, 'auto').modeNote).toBeNull();
    expect(permissionBarView({ tool: 'fs_write', mode: 'manual' }, ME).modeNote).toBeNull();
    expect(runModeNote('manual', undefined)).toBeNull();
  });
});

describe('permissionBadge', () => {
  it.each([
    [{ by: 'readonly' as const }, 'Read-only command · ran without asking'],
    [{ by: 'rule' as const, rule: 'npm test' }, 'Allowed by your rule `npm test`'],
    [{ by: 'isolated' as const }, 'Ran without asking · sandbox has no network'],
    [{ by: 'classifier' as const, reason: 'Runs tests.' }, "Allowed by auto mode's check · Runs tests."],
    // The reason, not the effect: the effect has a line of its own.
    [{ by: 'classifier' as const, reason: 'Local.', effect: 'Deletes ./build.', risk: 'medium' as const }, "Allowed by auto mode's check · Local."],
    [{ by: 'classifier' as const }, "Allowed by auto mode's check"],
    [
      { by: 'checked-refused' as const, reason: 'It pushes.', risk: 'medium' as const },
      "Blocked by auto mode's check, and sent back to the agent · It pushes.",
    ],
    [
      { by: 'asked' as const, answer: 'allowed' as const, outcome: 'ask' as const, reason: 'Starts a server.' },
      "Auto mode's check asked you · Starts a server. · you allowed it",
    ],
    [{ by: 'asked' as const, answer: 'denied' as const, outcome: 'ask' as const }, "Auto mode's check asked you · you denied it"],
    [
      { by: 'asked' as const, answer: 'unanswered' as const, outcome: 'timeout' as const, reason: 'It gave no answer within 90 s.' },
      "Auto mode's check could not decide · It gave no answer within 90 s. · nobody answered",
    ],
    [
      { by: 'asked' as const, answer: 'allowed' as const, outcome: 'answered' as const },
      "Answered before auto mode's check had decided · you allowed it",
    ],
    [{ by: 'asked' as const, answer: 'denied' as const, outcome: 'cancelled' as const }, "Auto mode's check was stopped · you denied it"],
    [
      { by: 'asked' as const, answer: 'allowed' as const, outcome: 'unparseable' as const, reason: 'It was asked twice, and last replied: “ALLOW”' },
      "Auto mode's check gave an answer that couldn't be read · It was asked twice, and last replied: “ALLOW” · you allowed it",
    ],
    [{ by: 'denied' as const, rule: 'rm *' }, 'Denied by your rule `rm *`'],
    [{ by: 'refused' as const }, 'Refused · planning mode runs only read-only commands'],
  ])('%j', (permission, text) => {
    expect(permissionBadge(permission)).toBe(text);
  });

  it('says nothing for a call someone approved, or a kind this build does not know', () => {
    expect(permissionBadge(undefined)).toBeNull();
    expect(permissionBadge({ by: 'invented-later' } as unknown as Parameters<typeof permissionBadge>[0])).toBeNull();
  });

  it("shows the check's predicted effect under a call it judged, as fact once it ran", () => {
    expect(permissionEffect({ by: 'classifier', effect: 'Deletes ./build.' })).toBe('Effect: Deletes ./build.');
    expect(permissionEffect({ by: 'asked', answer: 'allowed', effect: 'Starts Postgres.' })).toBe('Effect: Starts Postgres.');
    expect(permissionEffect({ by: 'asked', answer: 'denied', effect: 'Starts Postgres.' })).toBe('If allowed: Starts Postgres.');
    expect(permissionEffect({ by: 'checked-refused', effect: 'Pushes.' })).toBe('If allowed: Pushes.');
    expect(permissionEffect({ by: 'classifier' })).toBeNull();
    expect(permissionEffect({ by: 'rule', effect: 'x' })).toBeNull();
    expect(permissionEffect(undefined)).toBeNull();
  });
});

describe("the permission check's risk and effect", () => {
  it.each([
    ['high', { level: 'high', label: 'High risk', tone: 'error' }],
    ['medium', { level: 'medium', label: 'Medium risk', tone: 'warning' }],
    ['low', { level: 'low', label: 'Low risk', tone: 'success' }],
  ])('shows %s', (risk, view) => {
    expect(riskView(risk)).toEqual(view);
  });

  it.each([undefined, '', 'extreme', 'LOW'])('shows no badge for %j, never Low', (risk) => {
    expect(riskView(risk)).toBeNull();
  });

  it('says what the call would do, or nothing', () => {
    expect(effectNote('Deletes ./build.')).toBe('If allowed: Deletes ./build.');
    expect(effectNote('  ')).toBeNull();
    expect(effectNote(undefined)).toBeNull();
  });

  it('puts both on every kind of approval the check sent', () => {
    const check = { by: 'classifier' as const, outcome: 'ask' as const, effect: 'Uploads a key.', risk: 'high' as const };
    for (const tool of ['bash', 'fs_write', 'srv__tool']) {
      const view = permissionBarView({ tool, mode: 'auto', granterUserId: ME, check }, ME);
      expect(view.effectNote).toBe('If allowed: Uploads a key.');
      expect(view.risk).toMatchObject({ level: 'high', tone: 'error' });
    }
    expect(permissionBarView({ tool: 'bash' }, ME)).toMatchObject({ effectNote: null, risk: null });
  });
});

describe("what the check says to the person", () => {
  it('says which request it serves, warns only when it said none, and says nothing when silent', () => {
    expect(servesNote({ serves: 'stand up the dev database' })).toEqual({ text: 'Serves your request: stand up the dev database', warn: false });
    expect(servesNote({ unrelated: true })).toEqual({ text: 'The check found nothing you asked for that this serves.', warn: true });
    expect(servesNote({})).toBeNull();
    expect(servesNote(undefined)).toBeNull();
  });

  it('says what it is unsure of, or nothing', () => {
    expect(unsureNote('Whether port 5432 is free.')).toBe('Not sure: Whether port 5432 is free.');
    expect(unsureNote(' ')).toBeNull();
  });

  it('recommends, or says nothing rather than guess', () => {
    const check = (recommend?: { action: 'allow' | 'deny'; text?: string }) => ({ by: 'classifier' as const, outcome: 'ask' as const, recommend });
    expect(recommendView(check({ action: 'deny', text: 'It reads ~/.ssh.' }))).toEqual({ action: 'deny', text: 'Recommends: Deny — It reads ~/.ssh.' });
    expect(recommendView(check({ action: 'allow' }))).toEqual({ action: 'allow', text: 'Recommends: Allow' });
    expect(recommendView(check())).toBeNull();
    expect(recommendView(undefined)).toBeNull();
  });

  it('fills Deny when the check recommends it, and only then', () => {
    const deny = { by: 'classifier' as const, outcome: 'ask' as const, recommend: { action: 'deny' as const } };
    const allow = { by: 'classifier' as const, outcome: 'ask' as const, recommend: { action: 'allow' as const } };
    expect(permissionBarView({ tool: 'bash', granterUserId: ME, rules: ['make *'], check: deny }, ME).primary).toBe('deny');
    expect(permissionBarView({ tool: 'fs_write', check: deny }, ME).primary).toBe('deny');
    expect(permissionBarView({ tool: 'srv__tool', mode: 'auto', granterUserId: ME, check: deny }, ME).primary).toBe('deny');
    expect(permissionBarView({ tool: 'bash', check: allow }, ME).primary).toBe('once');
    expect(permissionBarView({ tool: 'srv__tool', mode: 'auto', granterUserId: ME, check: allow }, ME).primary).toBe('always');
    expect(permissionBarView({ tool: 'bash', check: { by: 'classifier', outcome: 'timeout' } }, ME).primary).toBe('once');
  });
});

describe('checkedBy', () => {
  it('names the model, without its internal prefix, and the effort it was asked for', () => {
    expect(checkedBy({ model: 'casey-pc::qwen4', effort: 'Low' })).toBe('Checked by qwen4 · Low effort');
    expect(checkedBy({ model: 'qwen4', effort: 'Off' })).toBe('Checked by qwen4 · thinking off');
    expect(checkedBy({ model: 'qwen4', effort: 'On' })).toBe('Checked by qwen4 · thinking on');
    // A model that takes no level: no effort is claimed for it.
    expect(checkedBy({ model: 'qwen4' })).toBe('Checked by qwen4');
    // One a person stopped checked nothing.
    expect(checkedBy({ model: 'qwen4', effort: 'Low', outcome: 'cancelled' })).toBe('It was checking with qwen4 · Low effort');
  });

  it('says nothing when no model was asked, or an older server did not say', () => {
    expect(checkedBy(undefined)).toBeNull();
    expect(checkedBy({})).toBeNull();
    expect(checkedBy({ effort: 'Low' })).toBeNull();
  });

  it('is on the approval a check sent', () => {
    const check = { by: 'classifier' as const, outcome: 'ask' as const, model: 'qwen4', effort: 'Low' };
    expect(permissionBarView({ tool: 'bash', check }, 'u').checkedBy).toBe('Checked by qwen4 · Low effort');
    expect(permissionBarView({ tool: 'bash' }, 'u').checkedBy).toBeNull();
  });
});

describe('the scripts a call runs', () => {
  const script = (over: Partial<PermissionCheckScript>): PermissionCheckScript => ({
    path: '/tmp/patch.js',
    via: 'node',
    written_by: 'agent',
    written_with: 'fs_write',
    modified_before: false,
    content: 'console.log(1)',
    truncated: false,
    missing: false,
    ...over,
  });

  it('shows each with where it came from and what is in it', () => {
    expect(scriptViews([script({})])).toEqual([
      {
        key: '/tmp/patch.js:',
        title: '/tmp/patch.js · run by node',
        origin: 'Written by the agent in this conversation (fs_write)',
        byAgent: true,
        changedFirst: null,
        content: 'console.log(1)',
        hasContent: true,
      },
    ]);
  });

  it('says when it is cut, changed first, missing, unreadable or not the agent’s', () => {
    expect(scriptViews([script({ truncated: true })])[0].content).toBe('console.log(1)\n[… only the first 8 KB is shown]');
    expect(scriptViews([script({ modified_before: true })])[0].changedFirst).toBe('This command changes it before running it, or may do.');
    expect(scriptViews([script({ content: undefined, missing: true })])[0]).toMatchObject({ content: 'It does not exist yet.', hasContent: false });
    expect(scriptViews([script({ content: undefined })])[0]).toMatchObject({ content: 'It could not be read.', hasContent: false });
    expect(scriptViews([script({ path: '.env', content: undefined, withheld: true })])[0]).toMatchObject({
      content: 'Not shown: its name or place says it may hold credentials or private settings, so it was not read.',
      hasContent: false,
    });
    expect(scriptViews([script({ content: undefined, unresolved: true })])[0]).toMatchObject({
      content: 'Not read: its path, or a folder the command changes to first, cannot be worked out, so which file runs is unknown.',
      hasContent: false,
    });
    expect(scriptViews([script({ path: 'package.json', content: undefined, too_large: true })])[0]).toMatchObject({
      content: 'Not read: package.json is too large to look this script up in.',
      hasContent: false,
    });
    expect(scriptViews([script({ written_by: 'unknown', written_with: undefined })])[0]).toMatchObject({
      origin: 'Not written by the agent in its recent calls',
      byAgent: false,
    });
  });

  it('names a project script by its command', () => {
    const view = scriptViews([script({ path: 'package.json', via: 'npm run', package_script: 'build', written_by: 'unknown' })])[0];
    expect(view.title).toBe('npm run build');
    expect(scriptsNote([script({ path: 'package.json', via: 'npm run', package_script: 'build', written_by: 'unknown' })])).toBe(
      'Runs npm run build. Details shows what is in it.',
    );
  });

  it('says how many more were not read', () => {
    expect(notReadNote(1)).toBe('It runs 1 more script that was not read.');
    expect(notReadNote(3)).toBe('It runs 3 more scripts that were not read.');
    expect(notReadNote(0)).toBeNull();
    expect(permissionBarView({ tool: 'bash', check: { by: 'classifier', outcome: 'ask', scripts_not_read: 2 } }, ME).notReadNote).toContain('2 more');
    expect(permissionBarView({ tool: 'bash' }, ME).notReadNote).toBeNull();
  });

  it('names them on the bar in one line, or not at all', () => {
    expect(scriptsNote([script({}), script({ path: 'b.sh', via: 'bash', written_by: 'unknown' })])).toBe(
      'Runs /tmp/patch.js, b.sh, written by the agent. Details shows what is in it.',
    );
    expect(scriptsNote([])).toBeNull();
    expect(scriptsNote(undefined)).toBeNull();
    expect(permissionBarView({ tool: 'bash' }, ME)).toMatchObject({ scripts: [], scriptsNote: null, servesNote: null, unsureNote: null, recommend: null });
  });
});
