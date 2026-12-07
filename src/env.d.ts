/// <reference types="vite/client" />

declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  interface LibheifImageHandle {
    get_width(): number;
    get_height(): number;
    display(
      imageData: { data: Uint8ClampedArray; width: number; height: number },
      callback: (result: { data: Uint8ClampedArray; width: number; height: number } | null) => void,
    ): void;
    free?: () => void;
  }

  interface LibheifModule {
    HeifDecoder: new () => { decode(data: Uint8Array): LibheifImageHandle[] };
  }

  export default function initLibheif(): LibheifModule;
}
