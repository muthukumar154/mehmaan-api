/** Console prompts for admin scripts. Secrets go through promptHidden, never argv. */

export function prompt(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      stdin.pause();
      stdin.off('data', onData);
      resolve(
        chunk
          .toString()
          .replace(/[\r\n]+$/, '')
          .trim(),
      );
    };
    stdin.on('data', onData);
  });
}

export function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const finish = () => {
      stdin.setRawMode?.(wasRaw ?? false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      resolve(value.trim());
    };

    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\u0003') {
          stdin.setRawMode?.(wasRaw ?? false);
          stdin.pause();
          process.stdout.write('\nAborted.\n');
          process.exit(1);
        }
        if (char === '\r' || char === '\n' || char === '\u0004') {
          finish();
          return;
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };

    stdin.on('data', onData);
  });
}
