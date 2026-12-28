// prompt.mjs — zero-dependency TTY/readline prompts shared by the installer and setup commands.
// Node built-ins only (Node 18+). Supports scripted ask injection for tests.
import fs from 'node:fs';
import { sleepMs } from './common.mjs';

export const CANCEL = Symbol('cancel');
export const isCancel = (value) => value === CANCEL;

let pending = '';
/** Wait for more input from stdin; false at EOF. Lines and keys share `pending`, so switching between them loses nothing. */
function fill() {
  const buf = Buffer.alloc(256);
  for (;;) {
    let n = 0;
    try { n = fs.readSync(0, buf, 0, buf.length, null); } catch (e) { if (e.code === 'EAGAIN') { sleepMs(20); continue; } }
    pending += buf.toString('utf8', 0, n);
    return n > 0;
  }
}
/** Read one line from stdin synchronously; returns null at EOF. */
export function readLine() {
  while (!pending.includes('\n')) {
    if (!fill()) { const rest = pending; pending = ''; return rest || null; }
  }
  const i = pending.indexOf('\n');
  const line = pending.slice(0, i);
  pending = pending.slice(i + 1);
  return line.replace(/\r$/, '');
}

const ARROWS = { A: 'up', B: 'down', C: 'right', D: 'left' };
// An arrow, another ESC O or ESC [ sequence, an ESC that starts neither, or a character. Only an unfinished sequence at
// the end of the input matches nothing, so no input can hold back the keys after it.
const KEY = /^(?:\x1b[[O]([A-D])|\x1bO[\x20-\x7e]|\x1b\[[\x20-\x3f]*[\x40-\x7e]|\x1b(?!$|O$|\[[\x20-\x3f]*$)|[^\x1b])/u;
/**
 * Read one key press synchronously, in raw mode: an arrow name, `enter`, `cancel` for Ctrl-C and EOF, or the character.
 * Other escape sequences are skipped. A lone Escape is too: it looks like the start of an arrow key until the next key.
 */
export function readKey() {
  for (;;) {
    const [key, arrow] = pending.match(KEY) ?? [];
    if (!key) { if (fill()) continue; pending = ''; return 'cancel'; }
    pending = pending.slice(key.length);
    if (arrow) return ARROWS[arrow];
    if (key === '\r' || key === '\n') return 'enter';
    if (key === '\x03') return 'cancel';
    if (!key.startsWith('\x1b')) return key;
  }
}
/** Whether this terminal can hand over single keys. If not, people type a line instead, which also suits screen readers. */
export const canReadKeys = (stdin = process.stdin, env = process.env) => typeof stdin.setRawMode === 'function' && env.TERM !== 'dumb';
/** Run `fn` with keys delivered one by one and not echoed. `fn` gets a function that lifts this while a line is typed. */
export function withRawMode(fn, stdin = process.stdin) {
  const within = (raw, run) => {
    stdin.setRawMode(raw);
    try { return run(); } finally { stdin.setRawMode(!raw); }
  };
  return within(true, () => fn(run => within(false, run)));
}

/** Run async `fn` while keys are neither shown nor kept for the next question. Ctrl-C still stops the program. */
export async function ignoringKeys(fn, stdin = process.stdin) {
  const onKeys = (keys) => { if (keys.includes('\x03')) { stdin.setRawMode(false); process.kill(process.pid, 'SIGINT'); } };
  stdin.setRawMode(true);
  // After an earlier pause, a listener alone does not start the stream again.
  stdin.on('data', onKeys).resume();
  try { return await fn(); } finally { stdin.off('data', onKeys); stdin.pause(); stdin.setRawMode(false); }
}

/** Print a question with optional numbered choices and default, then read one line. */
export function terminalAsk(question, { choices = [], def = '' } = {}) {
  const list = choices.map((c, i) => `  ${i + 1}) ${c}\n`).join('');
  process.stdout.write(`${question}\n${list}${def ? `[${def}] ` : ''}> `);
  return readLine();
}

export function confirmSync(ask, question, def = false) {
  const raw = ask(`${question} [${def ? 'Y/n' : 'y/N'}]`);
  if (raw === null || raw === undefined) return CANCEL;
  return raw.trim() ? /^y(es)?$/i.test(raw.trim()) : def;
}

const bold = (s, tty) => (tty ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (s, tty) => (tty ? `\x1b[2m${s}\x1b[0m` : s);

/**
 * Create a lightweight async prompt UI compatible with the installer's interactive contract.
 * Pass `read` / `write` overrides in tests to script interactive sessions deterministically.
 */
export function createPrompt({ read = readLine, write = (s) => process.stdout.write(s), tty = Boolean(process.stdout.isTTY),
  press = read === readLine && canReadKeys() ? () => withRawMode(readKey) : null } = {}) {
  const log = {
    info: (msg) => write(`  ${msg}\n`),
    warn: (msg) => write(`  ! ${msg}\n`),
  };

  return {
    isCancel,
    readsKeys: Boolean(press),
    log,
    intro: (title) => write(`\n${bold(title, tty)}\n`),
    outro: (msg) => write(`\n${bold(msg, tty)}\n`),
    cancel: (msg) => write(`\n${msg}\n`),
    note: (text, title = '') => {
      write('\n');
      if (title) write(`${bold(title, tty)}\n`);
      for (const line of String(text).split('\n')) write(`  ${line}\n`);
    },

    async select({ message, options = [], initialValue } = {}) {
      const defIdx = Math.max(0, options.findIndex(o => o.value === initialValue));
      for (;;) {
        write(`\n${bold(message, tty)}\n`);
        options.forEach((opt, i) => {
          const hint = opt.hint ? ` ${dim(`(${opt.hint})`, tty)}` : '';
          const mark = i === defIdx ? '*' : ' ';
          write(`  ${mark} ${i + 1}) ${opt.label}${hint}\n`);
        });
        write(`Choose [1-${options.length}, default ${defIdx + 1}, q to cancel]: `);
        const raw = await read();
        if (raw === null || raw === undefined) return CANCEL;
        const trimmed = String(raw).trim();
        if (/^(q|quit|cancel)$/i.test(trimmed)) return CANCEL;
        if (!trimmed) return options[defIdx]?.value;
        if (/^\d+$/.test(trimmed)) {
          const idx = Number(trimmed) - 1;
          if (idx >= 0 && idx < options.length) return options[idx].value;
        }
        const byValue = options.find(o => o.value === trimmed || o.label === trimmed);
        if (byValue) return byValue.value;
        write(`  Enter a number between 1 and ${options.length}.\n`);
      }
    },

    async multiselect({ message, options = [], initialValues = [], required = false } = {}) {
      const defaults = options.map((o, i) => (initialValues.includes(o.value) ? i + 1 : null)).filter(Boolean);
      for (;;) {
        write(`\n${bold(message, tty)}\n`);
        options.forEach((opt, i) => {
          const checked = initialValues.includes(opt.value) ? 'x' : ' ';
          const hint = opt.hint ? ` ${dim(`(${opt.hint})`, tty)}` : '';
          write(`  [${checked}] ${i + 1}) ${opt.label}${hint}\n`);
        });
        const defHint = defaults.length ? `default: ${defaults.join(',')}` : 'comma-separated numbers';
        write(`Select (${defHint}, "all", or q to cancel): `);
        const raw = await read();
        if (raw === null || raw === undefined) return CANCEL;
        const trimmed = String(raw).trim();
        if (/^(q|quit|cancel)$/i.test(trimmed)) return CANCEL;
        let selected;
        if (!trimmed) {
          selected = options.filter(o => initialValues.includes(o.value)).map(o => o.value);
        } else if (/^all$/i.test(trimmed)) {
          selected = options.map(o => o.value);
        } else {
          const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
          const values = [];
          let bad = null;
          for (const tok of tokens) {
            if (/^\d+$/.test(tok) && Number(tok) >= 1 && Number(tok) <= options.length) {
              values.push(options[Number(tok) - 1].value);
            } else {
              const match = options.find(o => o.value === tok);
              if (match) values.push(match.value);
              else { bad = tok; break; }
            }
          }
          if (bad) { write(`  Unknown choice "${bad}". Enter numbers 1-${options.length}.\n`); continue; }
          selected = [...new Set(values)];
        }
        if (required && !selected.length) {
          write('  Select at least one option.\n');
          continue;
        }
        return selected;
      }
    },

    async text({ message, defaultValue = '', validate } = {}) {
      for (;;) {
        const defLabel = defaultValue ? ` [${defaultValue}]` : '';
        write(`\n${bold(message, tty)}${defLabel}: `);
        const raw = await read();
        if (raw === null || raw === undefined) return CANCEL;
        const value = String(raw).trim() || defaultValue;
        const error = validate ? validate(value) : undefined;
        if (!error) return value;
        write(`  ${error}\n`);
      }
    },

    /**
     * One of `keys` (`enter` or a letter), or q or no to cancel. A letter answers at once; without single keys, it needs Enter.
     * Any other character starts a word, which is shown and lasts until Enter. Only y, yes, n and no are answers then, so
     * that no letter inside "why" and no Enter after "exit" installs anything, and no "o" is left over for the shell.
     */
    async key({ message, keys }) {
      const answer = text => {
        if (/^(n|no|q|quit|cancel)$/.test(text)) return CANCEL;
        if (/^(y|yes)?$/.test(text)) return keys.includes('enter') ? 'enter' : null;
        return text !== 'enter' && keys.includes(text) ? text : null;
      };
      write(`\n${bold(message, tty)} `);
      for (let word = ''; ;) {
        const raw = press ? press() : await read();
        if (raw === null || raw === undefined) return CANCEL;
        let text = press ? raw.toLowerCase() : raw.trim().toLowerCase();
        if (press && raw === 'enter') text = word;
        else if (press && raw !== 'cancel') {
          if ([...raw].length > 1) continue; // an arrow
          if (word || text === 'y' || text === 'n' || !answer(text)) { word += text; write(raw); continue; }
        }
        const result = answer(text);
        if (press) write('\n');
        if (result) return result;
        word = '';
        write(`  ${press ? 'Press one of the keys above' : 'Type one of the letters above and press Enter'}: `);
      }
    },

    async confirm({ message, initialValue = true } = {}) {
      const hint = initialValue ? 'Y/n' : 'y/N';
      for (;;) {
        write(`\n${bold(message, tty)} [${hint}]: `);
        const raw = await read();
        if (raw === null || raw === undefined) return CANCEL;
        const trimmed = String(raw).trim();
        if (!trimmed) return initialValue;
        if (/^y(es)?$/i.test(trimmed)) return true;
        if (/^n(o)?$/i.test(trimmed)) return false;
        write('  Answer y or n.\n');
      }
    },
  };
}
