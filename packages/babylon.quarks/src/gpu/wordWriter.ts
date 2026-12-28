/**
 * One growing block of 32-bit words, floats and integers mixed, as a kernel reads it: the shader
 * binds it as `array<u32>` and reads a float with `bitcast`, since a small integer loaded as a
 * float may be flushed to zero. Writing past the end grows it, so a frame allocates nothing once
 * the block has reached its working size.
 * @internal
 */
export class WordWriter {
    /** The words as floats. Replaced when the block grows. */
    f32: Float32Array;
    /** The same words as integers. Replaced when the block grows. */
    u32: Uint32Array;
    /** Words in use. */
    length = 0;

    constructor(capacity = 256) {
        const buffer = new ArrayBuffer(capacity * 4);
        this.f32 = new Float32Array(buffer);
        this.u32 = new Uint32Array(buffer);
    }

    /** Appends `words` words, whose values are left to the caller, and returns where they start. */
    append(words: number): number {
        const at = this.length;
        this.length += words;
        if (this.length > this.u32.length) {
            let capacity = this.u32.length;
            while (capacity < this.length) {
                capacity *= 2;
            }
            const grown = new Uint32Array(capacity);
            grown.set(this.u32);
            this.u32 = grown;
            this.f32 = new Float32Array(grown.buffer);
        }
        return at;
    }

    /** Appends the words another block has in use. */
    appendAll(other: WordWriter): number {
        const at = this.append(other.length);
        const source = other.u32;
        const target = this.u32;
        for (let i = 0; i < other.length; i++) {
            target[at + i] = source[i];
        }
        return at;
    }

    /** Forgets the words in use, keeping the memory. */
    clear(): void {
        this.length = 0;
    }
}
