import readline from 'node:readline';

/** 在命令行里提问。hidden=true 时输入的内容不显示（用于密码）。 */
export function ask(question: string, opts: { hidden?: boolean } = {}): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    let muted = false;
    const r = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WritableStream };
    if (opts.hidden && process.stdin.isTTY) {
      r._writeToOutput = (s: string) => {
        if (!muted) r.output.write(s);
      };
    }
    rl.question(question, (answer) => {
      rl.close();
      if (opts.hidden && process.stdin.isTTY) process.stdout.write('\n');
      resolve(answer.trim());
    });
    muted = true;
  });
}
