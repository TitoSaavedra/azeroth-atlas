/**
 * Ambient types for WGSL shader files imported with Vite's `?raw` query. Each import yields the file's text as a string.
 */
declare module '*.wgsl?raw' {
  /** The shader source text. */
  const source: string;
  export default source;
}
