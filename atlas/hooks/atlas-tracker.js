#!/usr/bin/env node
// ATLAS — UserPromptSubmit hook.
//
// Three jobs:
//   1. parse /atlas commands and natural-language switches
//   2. keep the four dials in the flag file
//   3. re-state the active state each turn, because the SessionStart rules fade
//      once other instructions arrive every turn
//
// Always exits 0. A hook that fails must not cost the user a prompt.

const fs = require('fs');
const path = require('path');
const cfg = require('./atlas-config');

// Natural-language switches.
//
// Every pattern below is anchored to the START of the message, and quoted spans
// are blanked before matching. Both guards exist because of a real failure: a
// message *about* the plugin — "if I write stop atlas, that gets read as a
// command" — switched it off mid-conversation. Mentioning a command must not
// execute it.
//
// Anchoring, not whole-message matching, is deliberate. A dropped deactivation
// is the dangerous direction: the user is left inside a mode with no way out and
// no explanation. So "turn off atlas and write the release notes" still works —
// it opens with the command — while the same words buried in a sentence do not.

// English only, and deliberately so. Supporting exactly one second language is
// arbitrary: the plugin is published in English, and every other language has the
// same claim on a slot here. What covers all of them is `atlas off` — a name, not
// a sentence — plus the rule telling the model to recognise the intent in any
// language and hand that command back. These patterns are a convenience for the
// language the file is written in, not the mechanism.
// `(?![\w-])` after the name, not `\b`: a hyphen is a word boundary, so `\b` read
// "stop atlas-recap" as "stop atlas" and "use atlas-finder" as "use atlas". The name of a
// command or a subagent is talked about, not typed as a switch.
const OFF_PATTERNS = [
  /^(please\s+)?(stop|disable|deactivate|turn\s+off)\s+(the\s+)?atlas(?![\w-])/,
  /^atlas\s+(off|stop)(?![\w-])/,
  /^(?:please\s+)?(?:(?:go|switch|return)\s+(?:back\s+)?to\s+)?normal\s+mode\b/,
];

// Each captures an optional dial after "atlas", because "enable atlas high" named
// a level and used to get the default instead: the phrase matched, the word after
// it was dropped, and the plugin came on one level below what was asked for.
const ON_PATTERNS = [
  /^(?:please\s+)?(?:activate|enable|turn\s+on|start|use)\s+atlas(?![\w-])(?:\s+(low|high|ask|check|silent)(?![\w-]))?/,
  /^atlas\s*[.!]?$/,
];

// "atlas status" asks what is on. It changes nothing, and it answers with the
// dials that are ON and nothing else: a list that spells out three things that are
// off is longer than the state it describes.
const STATUS_PATTERNS = [
  /^(?:\/atlas(?:(?:-[\w-]+)?:atlas)?|atlas)\s+status\s*[?.!]?$/,
];

// "atlas usage" prints the count kept by atlas-usage.js: which skills and subagents were
// called, and which never were. It changes nothing.
const USAGE_PATTERNS = [
  /^(?:\/atlas(?:(?:-[\w-]+)?:atlas)?|atlas)\s+usage\s*[?.!]?$/,
];

// "atlas doctor" prints what atlas-doctor.js finds wrong with this install. It changes nothing.
const DOCTOR_PATTERNS = [
  /^(?:\/atlas(?:(?:-[\w-]+)?:atlas)?|atlas)\s+doctor\s*[?.!]?$/,
];

// A request that opens with the context command (`atlas context`, `/atlas-code:atlas-context`)
// gets this session's counts with it: atlas-friction.js reads them off the session's own
// transcript, which a skill has no way to find. Only at the start of the message, and only in
// a build that ships the counter. `atlas friction` was the word for the bare counts until 0.1.4.
const CONTEXT_PATTERNS = [
  /^(?:\/atlas(?:-[\w-]+)?:atlas-context\b|\/atlas-context\b|atlas[ -]context\b)/,
];
const COUNTS_HEAD = '[ATLAS] Session counts for atlas-context, counted from this session\'s own transcript ' +
  '(sizes and tool names, no content). They are the material of context/session.md:';

function statusLine(state) {
  const on = [];
  if (state.level !== 'off') on.push(`atlas ${state.level} on`);
  if (state.rigour === 'ask') on.push('atlas ask on');
  if (state.check === 'on') on.push('atlas check on');
  if (state.silent === 'on') on.push('atlas silent on');
  return on.length ? on.join('\n') : 'atlas off';
}

// A question about ATLAS is not a command to change it.
const QUESTION = /^(what|how|why|when|does|do|is|are|can|could|tell me|explain)\b/;

// Text inside double quotes or backticks is being talked about, not typed as a
// command. Blanked before matching, never before use.
// Two plain patterns rather than one with a backreference: same behaviour, and
// nothing here can be mangled by a tool that rewrites escape sequences.
const QUOTED_SPANS = [/"[^"]*"/g, /`[^`]*`/g];

function blankQuoted(text) {
  return QUOTED_SPANS.reduce((acc, re) => acc.replace(re, ' '), text);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('error', () => resolve(''));
    process.stdin.on('end', () => resolve(data));
  });
}

/**
 * Returns the state change requested by `prompt`, or null when it asks for none.
 * `null` means leave the flag exactly as it is — never overwrite on a guess.
 */
function parseCommand(prompt, current) {
  const p = prompt.trim().toLowerCase().replace(/\s+/g, ' ');
  // Quoted text is discussed, not commanded. Blanked for matching only.
  const nl = blankQuoted(p);

  if (OFF_PATTERNS.some((re) => re.test(nl))) return { level: 'off', rigour: 'off', check: 'off', silent: 'off' };

  // Slash commands only exist in the Claude Code terminal. Elsewhere the surface
  // rejects them before the prompt reaches this hook, so the same words are
  // accepted without the slash — but only when they are the entire message, so
  // ordinary sentences mentioning "atlas" never move the dials.
  // Installed from a marketplace the command carries the plugin's name: `/atlas:atlas high`
  // in the atlas build, `/atlas-mem:atlas high` in atlas-mem, and the hook receives the
  // prompt as typed. A build suffix is accepted only before `:atlas`, so `/atlas-help` (a
  // skill, not this command) is not read as "atlas on".
  const slash =
    /^\/atlas(?:(?:-[\w-]+)?:atlas)?(?:\s+(.*))?$/.exec(p) ||
    /^atlas\s+(low|high|ask|check|silent|off)(\s+off)?$/.exec(p);
  if (slash) {
    const arg = (slash[1] || '').trim() + (slash[2] || '');
    if (!arg) return cfg.defaultState();
    if (arg === 'off') return { level: 'off', rigour: 'off', check: 'off', silent: 'off' };

    const [first, second] = arg.split(' ');
    // Each dial moves on its own; the other keeps its value. That is what makes
    // "/atlas high" then "/atlas ask" equal to a combined mode without ever
    // needing a combined name.
    if (cfg.LEVELS.includes(first)) return { ...current, level: first };
    if (cfg.RIGOURS.includes(first)) return { ...current, rigour: second === 'off' ? 'off' : first };
    if (first === 'check') return { ...current, check: second === 'off' ? 'off' : 'on' };
    if (first === 'silent') return { ...current, silent: second === 'off' ? 'off' : 'on' };
    return null; // unknown argument: touch nothing
  }

  if (!QUESTION.test(nl)) {
    for (const re of ON_PATTERNS) {
      const m = re.exec(nl);
      if (!m) continue;
      const base = cfg.defaultState();
      const dial = m[1];
      if (!dial) return base;
      if (cfg.LEVELS.includes(dial)) return { ...base, level: dial };
      if (cfg.RIGOURS.includes(dial)) return { ...base, rigour: dial };
      if (dial === 'check') return { ...base, check: 'on' };
      if (dial === 'silent') return { ...base, silent: 'on' };
      return base;
    }
  }

  return null;
}

// The reminder, repeated every turn. It names rules, not only the state: a bare
// label like "level=high" is cheaper but stops working after twenty turns, when the
// session-start rules are far back in context and articles and pleasantries creep
// back. Every token here is paid once per turn, and real sessions are long — 295
// turns on average in the transcripts this was tuned on — so the wording is as short
// as it can be while still naming the rules that slip first. The "no" is written once
// and governs the whole list: "no filler, articles, tables" cannot be read as
// permission. The two structural rules — one word when it answers, answer first and
// only what was asked — are here because their failure costs more than the reminder.
// Measured on 2026-09-26 against the longer wording it replaces, same day, same
// model, 48 questions: identical compression to the decimal, 15 fewer tokens a
// turn. Dials that are off are not named: "ask=off" every turn bought nothing.
const LEVEL_NOTE = {
  low: 'atlas low: no filler, articles, markers, tables. one word if it answers. answer first, only what asked',
  high: 'atlas high: half the words. no articles, copulas, markers, tables. one word if it answers. answer first, only what asked',
};

function reminder(state) {
  const parts = [state.level === 'off' ? 'atlas off' : LEVEL_NOTE[state.level]];
  if (state.rigour === 'ask') parts.push('ask: one question at a time, every request');
  if (state.check === 'on') parts.push('check: look it up, verify corrections');
  if (state.silent === 'on') parts.push('silent: no narration, no closing report');
  parts.push('security plain');
  return parts.join('. ');
}

// Switching off cannot un-inject the ruleset the SessionStart hook already put in
// context: it stays there for the rest of the session. Going silent therefore
// only removed the reminder and left the rules half-applied, which is what
// "stop atlas" appeared to do. So say it explicitly instead.
const OFF_NOTICE =
  '[ATLAS internal] off. Ignore the ATLAS ruleset injected at session start: no compression, ' +
  'no rigour, write normally until the user turns it back on. ' +
  'Confirm in at most three words and say nothing else — not what changed, not what else is ' +
  'installed, not what the user could switch off next. Someone switching a thing off wants it ' +
  'off, not a conversation about it.';

// Said once, on the turn `silent` comes on. The per-turn reminder names the rule
// in five words; this says what the mode is and what ends it, which is worth a
// paragraph once and nothing at all afterwards.
//
// It also authorises the confirmation. Without it the model either says nothing —
// and the user cannot tell the mode took — or writes a paragraph about the mode
// it was just told to be quiet in.
const SILENT_NOTICE =
  '[ATLAS internal] silent on. Confirm in at most three words and say nothing else. ' +
  'From this turn on: no preamble, no narration between tool calls, no closing report, no ' +
  'summary of what was done, no offer of what to do next. Where the result speaks for itself ' +
  '— files written, the output of a command, a diff — say nothing at all. Questions are allowed ' +
  'only before starting and only when the answer changes the result; a blocked or failed task ' +
  'is still reported, in one line. `atlas silent off` ends it.';

// The two switches of the guard hook (atlas-code build) live in a config file, not in
// the dial state: `.atlas.json` in the project, else `~/.claude/atlas.json`. By voice,
// "atlas guard on" / "atlas guard off" (and gate) write the user file, so the user
// can turn them off for a session of work that must not be interrupted and back on after.
// A project file can turn a switch on, never off one the user file has on: the message says so.
// `prune` and `statusline` are switches in the same file, read by the function hooks
// (hooks/atlas-prune.mjs, hooks/atlas-status.mjs): not guards, and in every build but atlas-min.
const SWITCH = /^(?:\/atlas(?:(?:-[\w-]+)?:atlas)?|atlas)\s+(guard|gate|prune|statusline)(?:\s+(on|off))?$/;
const SWITCH_NOTE = {
  statusline: 'The dials that are on are pinned under the prompt, outside the conversation, at no cost in tokens. ' +
    'It is on unless switched off, and it needs CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 in the environment Claude Code ' +
    'starts in (function hooks are early access): without it nothing is drawn. Confirm in two lines at most and say nothing else.',
  prune: 'From now on a compaction keeps the conversation word for word and drops only tool calls and results ' +
    'that were repeated, retried, superseded or already followed up; when that frees too little, the usual summary runs. ' +
    'It needs CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 in the environment Claude Code starts in (function hooks are early access): ' +
    'without it nothing changes. Confirm in two lines at most, the second being that requirement, and say nothing else.',
};

/** `{ name, on }` when the prompt is a switch command, else null. */
function parseSwitch(prompt) {
  const m = SWITCH.exec(String(prompt).trim().toLowerCase().replace(/\s+/g, ' '));
  return m ? { name: m[1], on: m[2] !== 'off' } : null;
}

/** Writes the switch to the user file; returns what the model should say. */
function applySwitch(sw, cwd) {
  // The file atlas-config.js reads: it honours CLAUDE_CONFIG_DIR, a plain ~/.claude would not.
  const file = path.join(cfg.claudeDir(), 'atlas.json');
  let config = {};
  if (fs.existsSync(file)) {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a JSON object');
      config = v;
    } catch (e) {
      // A file that cannot be read back whole is never rewritten: every other key in it
      // (the atlas-mem vault, the dial defaults) would go with the rewrite.
      return `[ATLAS internal] ${file} could not be parsed (${e.message}); nothing was changed. ` +
        'Say in one line that the file must be fixed by hand before the switch can be written.';
    }
  }
  config[sw.name] = sw.on;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n');
    fs.renameSync(tmp, file);
  } catch (e) {
    return `[ATLAS internal] could not write ${file} (${e.message}); nothing was changed. Say so in one line.`;
  }
  let project = null;
  for (let dir = path.resolve(cwd || process.cwd()); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.atlas.json'))) { project = path.join(dir, '.atlas.json'); break; }
    if (path.dirname(dir) === dir) break;
  }
  return `[ATLAS internal] ${sw.name} ${sw.on ? 'on' : 'off'}, written to ${file}` +
    (project ? `. A project file exists at ${project}: it can turn ${sw.name} on, never off once this file has it on; say so in the confirmation` : '') +
    '. ' + (sw.on && SWITCH_NOTE[sw.name] || (SWITCH_NOTE[sw.name] ? 'Confirm in one line and say nothing else.' : 'The switch acts in the atlas-code build only; confirm in one line and say nothing else.'));
}

async function main() {
  let input;
  try {
    input = JSON.parse((await readStdin()) || '{}');
  } catch (e) {
    process.exit(0);
  }

  // The state belongs to the project the session runs in (see atlas-config.js).
  cfg.setProject(input.cwd);
  const current = cfg.readState() || { level: 'off', rigour: 'off', check: 'off' };
  const prompt = String(input.prompt || '');

  // Asked what is on: answer and stop. No state read is a state change.
  const p = prompt.trim().toLowerCase().replace(/\s+/g, ' ');
  if (STATUS_PATTERNS.some((re) => re.test(p))) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext:
            '[ATLAS] The user asked for the dial state. Print exactly the lines below and ' +
            'nothing else — no preamble, no explanation, no offer to change anything:\n\n' +
            statusLine(current),
        },
      })
    );
    process.exit(0);
  }

  if (DOCTOR_PATTERNS.some((re) => re.test(p))) {
    let text;
    try {
      const doctor = require('./atlas-doctor');
      // One request to GitHub for the latest release: the only thing this hook ever sends.
      text = doctor.report(input, undefined, undefined, await doctor.latest(doctor.manifest(path.join(__dirname, '..')).name || 'atlas'));
    } catch (e) { text = `doctor could not run (${e.message})`; }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext:
      '[ATLAS] The user asked for the install check. Print exactly the lines below in one code block and nothing else: ' +
      'no preamble, no fix applied, no offer:\n\n' + text } }));
    process.exit(0);
  }

  // The usage count: asked for, or one more call of a skill typed as /atlas-name.
  if (!cfg.COMPRESSION_ONLY) {
    try {
      const usage = require('./atlas-usage');
      if (USAGE_PATTERNS.some((re) => re.test(p))) {
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext:
          '[ATLAS] The user asked for the usage count. Print exactly the lines below in one code block and ' +
          'nothing else: no preamble, no advice, no offer to remove anything:\n\n' + usage.report(path.join(__dirname, '..')) } }));
        process.exit(0);
      }
      usage.typed(prompt, input.session_id);
    } catch (e) { /* the count is never worth a prompt */ }
  }

  // The guard switches belong to atlas-code; the compression-only build has none.
  const sw = cfg.COMPRESSION_ONLY ? null : parseSwitch(prompt);
  if (sw) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: applySwitch(sw, input.cwd) } }));
    process.exit(0);
  }

  let wanted = parseCommand(prompt, current);
  // atlas-min: a command that would turn on ask, check or silent is not a dial there.
  if (wanted && cfg.COMPRESSION_ONLY && (wanted.rigour === 'ask' || wanted.check === 'on' || wanted.silent === 'on')) wanted = null;

  let state = current;
  if (wanted) {
    if (cfg.isAllOff(wanted)) {
      // Written, not cleared. Clearing made "off" last until the next restart,
      // because an absent file used to be read as the default.
      cfg.writeState({ level: 'off', rigour: 'off', check: 'off', silent: 'off' });
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: OFF_NOTICE },
        })
      );
      process.exit(0);
    }
    cfg.writeState(wanted);
    state = wanted;

    // Turned on just now: say what the mode is, once.
    if (wanted.silent === 'on' && current.silent !== 'on') {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: `${SILENT_NOTICE}
${reminder(state)}`,
          },
        })
      );
      process.exit(0);
    }
  }

  // The counts ride with the context command, dials on or off; a build without the counter adds nothing.
  let counts = '';
  if (!cfg.COMPRESSION_ONLY && CONTEXT_PATTERNS.some((re) => re.test(p))) {
    try { counts = `${COUNTS_HEAD}\n\n${await require('./atlas-friction').report(input.transcript_path)}`; } catch (e) { counts = ''; }
  }

  // `silent` on its own is a state worth reminding about: it is the one dial that
  // works with no compression at all.
  const said = [cfg.isAllOff(state) ? '' : reminder(state), counts].filter(Boolean).join('\n\n');
  if (!said) process.exit(0);

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: said,
      },
    })
  );
  process.exit(0);
}

// ATLAS_SKIP_HOOKS=name,name (or `all`) makes a hook do nothing for one run: for a bench that
// measures one hook without the others, and for finding which hook is behind a problem.
if (require.main === module && !/(?:^|[,\s])(?:all|tracker)(?:[,\s]|$)/i.test(process.env.ATLAS_SKIP_HOOKS || '')) main();

module.exports = {
  parseSwitch,
  applySwitch,
  parseCommand,
  reminder,
  statusLine,
  STATUS_PATTERNS,
  USAGE_PATTERNS,
  DOCTOR_PATTERNS,
  CONTEXT_PATTERNS,
  OFF_NOTICE,
  SILENT_NOTICE,
  OFF_PATTERNS,
  ON_PATTERNS,
};
