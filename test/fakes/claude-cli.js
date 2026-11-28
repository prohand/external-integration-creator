// Fake `claude setup-token`: same kind of terminal output as the real one
// (colors, cursor moves, a hyperlink), then waits for the code.
// Runs only with the argument "setup-token" (node --test also loads this file).
import { createInterface } from 'node:readline';

if (process.argv[2] === 'setup-token') fakeSetupToken();

function fakeSetupToken() {

const ESC = '\x1b';
const url = 'https://claude.ai/oauth/authorize?FakeShortId123';
const out = (s) => process.stdout.write(s);
out(`${ESC}[1mWelcome to Claude Code${ESC}[22m\r\n`);
out(`Browser didn't open? Use the URL below to sign in (c to copy)\r\n\r\n`);
out(`${ESC}]8;id=x1;${url}\x07${ESC}[2m${url}${ESC}[22m${ESC}]8;;\x07\r\n\r\n`);
out(`${ESC}[2GPaste${ESC}[8Gcode${ESC}[13Ghere${ESC}[18Gif${ESC}[21Gprompted\r\n`);

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const code = line.trim();
  if (code === 'good-code#123') {
    setTimeout(() => {
      out(`${ESC}[32m✓ Long-lived authentication token created successfully!${ESC}[39m\r\n`);
      out(`Your OAuth token (valid for 1 year):\r\n${ESC}[1msk-ant-oat01-FAKE_token-0123456789abcdefABCDEF${ESC}[22m\r\n`);
      setTimeout(() => process.exit(0), 50);
    }, 50);
  } else {
    out(`${ESC}[31mOAuth error: Invalid code${ESC}[39m\r\n`);
    process.exit(1);
  }
});
setTimeout(() => process.exit(2), 20_000);
}
