/**
 * Off-React-state holder for full-resolution BrushRefineModal RGBA buffers.
 * Keeps large pixel ArrayBuffers strictly outside React state (AGENTS.md Guardrail #3)
 * and releases them immediately once painted onto the modal's initial canvases.
 */
export interface InitialBrushBuffers {
  width: number;
  height: number;
  origRgbaBuffer: ArrayBuffer;
  workRgbaBuffer: ArrayBuffer;
}

export type BrushInitialBuffers = InitialBrushBuffers;

class BrushBufferStore {
  private nextToken = 1;
  private activeToken: number | null = null;
  private buffers: InitialBrushBuffers | null = null;

  storeInitialBuffers(data: InitialBrushBuffers): number {
    this.clear();
    const token = this.nextToken;
    this.nextToken += 1;
    this.activeToken = token;
    this.buffers = data;
    return token;
  }

  /**
   * Non-destructive read for React 19 StrictMode-safe canvas initialization:
   * buffers stay available across double-invoked mount effects and are freed on `clear()`.
   */
  peekInitialBuffers(token: number): InitialBrushBuffers | null {
    if (this.activeToken !== token || !this.buffers) {
      return null;
    }
    return this.buffers;
  }

  takeInitialBuffers(token: number): InitialBrushBuffers | null {
    if (this.activeToken !== token || !this.buffers) {
      return null;
    }
    const taken = this.buffers;
    this.buffers = null;
    return taken;
  }

  clear(): void {
    this.activeToken = null;
    this.buffers = null;
  }
}

export const brushBufferStore = new BrushBufferStore();
