import readline from 'node:readline';

// 整个命令只用一个读取器：手动输入和"把答案一次性传进来"两种情况都能正常工作
let rl: readline.Interface | null = null;
let muted = false;
let closed = false;
const lines: string[] = [];
const waiters: Array<(s: string) => void> = [];

function reader(): readline.Interface {
  if (rl) return rl;
  const isTTY = Boolean(process.stdin.isTTY);
  rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: isTTY });
  rl.setPrompt('');
  const r = rl as unknown as { _writeToOutput: (s: string) => void };
  const write = r._writeToOutput.bind(rl);
  // 输密码时不把敲的字显示出来
  r._writeToOutput = (s: string) => {
    if (!muted) write(s);
  };
  rl.on('line', (line) => {
    const w = waiters.shift();
    if (w) w(line.trim());
    else lines.push(line.trim());
  });
  rl.on('close', () => {
    closed = true;
    if (waiters.length) {
      console.log('\n输入已结束，命令退出。');
      process.exit(1);
    }
  });
  return rl;
}

/** 在命令行里提问。hidden=true 时输入的内容不显示（用于密码）。 */
export function ask(question: string, opts: { hidden?: boolean } = {}): Promise<string> {
  reader();
  process.stdout.write(question);
  const hide = Boolean(opts.hidden && process.stdin.isTTY);
  muted = hide;
  return new Promise((resolve) => {
    const done = (s: string) => {
      muted = false;
      if (hide) process.stdout.write('\n');
      resolve(s);
    };
    if (lines.length) done(lines.shift()!);
    else if (closed) {
      console.log('\n输入已结束，命令退出。');
      process.exit(1);
    } else waiters.push(done);
  });
}

/** 问完了，释放键盘输入，命令才能正常结束。 */
export function closePrompt(): void {
  rl?.close();
  rl = null;
}
