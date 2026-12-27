// Shared wire types. This file is imported by the supervisor, so it must stay free of non-Node imports.
// (Tool parameter schemas use TypeBox and live beside the tools in extensions/.)
export const PROTOCOL = 1;
export const VERSION = "0.8.0-beta.1";
export class WireError extends Error {
    code;
    data;
    constructor(code, message, data) {
        super(message);
        this.code = code;
        this.data = data;
        this.name = "WireError";
    }
}
/** Splits a byte stream into JSON records on LF only (U+2028/2029 are valid inside JSON strings). */
export class LineDecoder {
    onLine;
    chunks = [];
    constructor(onLine) {
        this.onLine = onLine;
    }
    push(chunk) {
        let start = 0;
        for (;;) {
            const end = chunk.indexOf(10, start);
            if (end < 0)
                break;
            this.chunks.push(chunk.subarray(start, end));
            const line = Buffer.concat(this.chunks).toString("utf8").replace(/\r$/, "");
            this.chunks = [];
            start = end + 1;
            if (line)
                this.onLine(line);
        }
        if (start < chunk.length)
            this.chunks.push(Buffer.from(chunk.subarray(start)));
    }
}
