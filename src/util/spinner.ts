// A tiny, dependency-free status spinner for the CLI. It animates a single
// line on STDERR (so it never pollutes the answer, which goes to STDOUT and can
// be piped/redirected cleanly). On a non-TTY stderr (piped/CI) it degrades to
// plain one-off lines instead of animating.

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const FRAME_MS = 80;

class Ui {
  private timer: ReturnType<typeof setInterval> | null = null;
  private frame = 0;
  private text = "";
  private readonly tty = Boolean(process.stderr.isTTY);

  /** Start (or replace the text of) the animated status line. */
  start(text: string): void {
    this.text = text;
    if (!this.tty) {
      process.stderr.write(text + "\n");
      return;
    }
    this.render();
    if (!this.timer) {
      this.timer = setInterval(() => this.render(), FRAME_MS);
      // Don't let the spinner's interval keep the process alive on its own.
      this.timer.unref?.();
    }
  }

  /** Change the message shown on the current status line. */
  update(text: string): void {
    this.start(text);
  }

  private render(): void {
    this.frame = (this.frame + 1) % FRAMES.length;
    this.clearLine();
    process.stderr.write(`${FRAMES[this.frame]} ${this.text}`);
  }

  private clearLine(): void {
    // Carriage-return to column 0, then clear to end of line.
    process.stderr.write("\r\x1b[K");
  }

  /**
   * Stop the spinner. With `finalLine`, leave that message behind as a
   * permanent line; without it, clear the status line entirely.
   */
  stop(finalLine?: string): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.tty) {
      if (finalLine) process.stderr.write(finalLine + "\n");
      return;
    }
    this.clearLine();
    if (finalLine) process.stderr.write(finalLine + "\n");
  }
}

/** Shared spinner instance used across the indexing + answer pipeline. */
export const ui = new Ui();
