// Fake `claude setup-token`: same kind of terminal output as the real one
// (colors, cursor moves, a hyperlink), then waits for the code.
// Runs only with the argument "setup-token" (node --test also loads this file).
// With "-p": fake `claude -p … --output-format json`, the token in CLAUDE_CODE_OAUTH_TOKEN.

if (process.argv[2] === 'setup-token') fakeSetupToken();
if (process.argv[2] === '-p') fakePrint();

function fakePrint() {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? '';
  const ok = token === 'sk-ant-oat01-GOOD_token-0123456789abcdef';
  const leaked = ['GITHUB_TOKEN', 'APP_PASSWORD'].some((name) => process.env[name]);
  process.stderr.write('some noise on stderr\n');
  process.stdout.write(
    `${JSON.stringify({
      type: 'result',
      subtype: ok ? 'success' : 'error_during_execution',
      is_error: !ok || leaked,
      result: leaked ? 'environment leaked' : ok ? 'OK' : 'Invalid API key · Please run /login',
    })}\n`,
  );
  process.exit(ok ? 0 : 1);
}

function fakeSetupToken() {

const ESC = '\x1b';
const url = 'https://claude.ai/oauth/authorize?FakeShortId123';
const out = (s) => process.stdout.write(s);
out(`${ESC}[1mWelcome to Claude Code${ESC}[22m\r\n`);
out(`Browser didn't open? Use the URL below to sign in (c to copy)\r\n\r\n`);
out(`${ESC}]8;id=x1;${url}\x07${ESC}[2m${url}${ESC}[22m${ESC}]8;;\x07\r\n\r\n`);
out(`${ESC}[2GPaste${ESC}[8Gcode${ESC}[13Ghere${ESC}[18Gif${ESC}[21Gprompted\r\n`);

// Like the real one (Ink, raw mode): Enter counts only when it arrives on its
// own; sent in the same chunk as the code, it is taken as pasted text.
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let typed = '';
process.stdin.on('data', (chunk) => {
  const text = chunk.toString('utf8');
  if (text !== '\r') {
    typed += text.replace(/[\r\n]/g, '');
    out(`\r${'*'.repeat(Math.max(0, typed.length - 6))}${typed.slice(-6)}`);
    return;
  }
  const code = typed.trim();
  out(`\r\n${ESC}[2m✢ Finishing sign-in…${ESC}[22m\r\n`);
  if (code === 'good-code#123') {
    setTimeout(() => {
      out(`${ESC}[32m✓ Long-lived authentication token created successfully!${ESC}[39m\r\n`);
      out(`Your OAuth token (valid for 1 year):\r\n${ESC}[1msk-ant-oat01-FAKE_token-0123456789abcdefABCDEF${ESC}[22m\r\n`);
      setTimeout(() => process.exit(0), 50);
    }, 50);
  } else {
    // The real CLI does not exit: it waits for Enter to retry.
    out(`${ESC}[31m✘ OAuth error: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.${ESC}[39m\r\n`);
    out(`${ESC}[2mPress Enter to retry${ESC}[22m\r\n`);
  }
});
setTimeout(() => process.exit(2), 20_000);
}
