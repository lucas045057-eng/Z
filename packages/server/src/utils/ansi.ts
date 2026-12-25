// Provider probes return complete output. Drop OSC titles, hyperlinks and other control strings.
const controlStrings = /(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g;
const escapes = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g;

export function stripAnsi(text: string): string {
  // Treat erase-line and bare carriage returns as progress updates, keeping the final text.
  const visible = text.replace(controlStrings, '').replace(/\r(?=\n|$)/g, '')
    .replace(escapes, code => code.endsWith('2K') ? '\r' : '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
  if (!visible.includes('\r')) return visible;
  return visible.split('\n').map(line => line.slice(line.lastIndexOf('\r') + 1)).join('\n');
}
