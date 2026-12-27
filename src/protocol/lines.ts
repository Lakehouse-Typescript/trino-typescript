/** Decode NDJSON one chunk at a time, scanning only newly received text. */
export class ProtocolLines {
  private readonly decoder = new TextDecoder();
  private readonly fragments: string[] = [];

  /** Call without a chunk at EOF to emit a final record without a newline. */
  *decode(chunk?: Uint8Array): Generator<string> {
    const text = this.decoder.decode(chunk, { stream: chunk !== undefined });
    let start = 0;
    for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', start)) {
      const tail = text.slice(start, end);
      const line = (this.fragments.length ? this.fragments.join('') + tail : tail).trim();
      this.fragments.length = 0;
      start = end + 1;
      if (line) yield line;
    }
    if (start < text.length) this.fragments.push(text.slice(start));
    if (chunk === undefined && this.fragments.length) {
      const line = this.fragments.join('').trim();
      this.fragments.length = 0;
      if (line) yield line;
    }
  }
}
