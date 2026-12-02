declare module '*.css';

/// <reference types="vite/client" />
declare module "*.wasm?url" { const url: string; export default url; }

declare const __WPR_VERSION__: string;
